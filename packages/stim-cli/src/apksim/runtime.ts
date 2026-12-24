import { clearDeviceIdleShutdown } from '../devices/idle-shutdown.ts';
import { apkSimControl, installedApk } from './control.ts';
import { compareVersions } from '../../bin/route.mjs';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { configuredAndroidEmulatorApp } from '../devices/android-emulator-viewer.ts';
import { cancellableSleep } from '../cancellation.ts';
import type { StimContext } from '@stim-cli/core';
import type { ApkSimRecord } from '@stim-cli/core/state';
import { recordCreatedDeviceAsync } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { devClientUrl } from '../engine/app-install.ts';
import { withDeviceBootAdmission, type DeviceSlotWaitPolicy } from '../engine/device-capacity.ts';
import { operationState } from '../engine/operation-state.ts';
import { spawnOwned } from '../engine/spawn-owned.ts';
import { getExecutor } from '../exec.ts';
import { clearClaimChild } from '../ownership-claim.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { getProject, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { apkSimDirectory, apkSimSocket, apkSimHomeProblem, assertOwnedApkSim } from './state.ts';

export const apkSimRemedy = 'Set android.runtime to emulator in the project settings to use the Android emulator.';

export function apkSimPreflight(): string | null {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return 'APKSim requires Apple Silicon macOS.';
  const problem = apkSimHomeProblem();
  if (problem) return problem;
  const name = 'stim-000000000000';
  if (Buffer.byteLength(apkSimSocket(name)) > 103)
    return 'The APKSim Unix socket path exceeds 103 bytes. Use a shorter home directory.';
  const version = getExecutor().runFileQuiet('android', ['--no-metrics', '--version'], { timeoutMs: 10000 });
  if ((compareVersions(version?.trim() ?? '', '1.1.17205650') ?? -1) < 0)
    return 'Install Android CLI 1.1.17205650 or newer on PATH and initialize APKSim yourself.';
  return null;
}

export function apkSimName(root: string): string {
  return getProject(root)?.apksim?.name ?? 'stim-' + randomBytes(6).toString('hex');
}

async function prepareInstance(root: string, name: string, appId: string, out: (line: string) => void) {
  const problem = apkSimHomeProblem();
  if (problem) throw new Error(problem);
  const existing = getProject(root)?.apksim;
  if (existing) {
    if (existing.name !== name) throw new Error('APKSim workspace record changed. Retry stim android.');
    const changed = existing.appId !== appId;
    await teardownApkSim(root, changed);
    if (changed) out('APKSim package changed. Cleared the previous app data.');
  }
  if (!getProject(root)?.apksim) {
    const directory = apkSimDirectory(name);
    mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
    const record: ApkSimRecord = { owned: true, name, directory, inode: lstatSync(directory).ino, appId };
    if (!(await recordCreatedDeviceAsync('apksim', directory))) throw new Error('APKSim directory already recorded.');
    await withConfigLockAsync(() => upsertProject(root, { apksim: record }));
  }
  const instance = getProject(root)?.apksim;
  if (!instance || instance.name !== name) throw new Error('APKSim workspace record changed. Retry stim android.');
  assertOwnedApkSim(instance);
  return instance;
}

function configureMetro(data: string, appId: string, port: number) {
  const dir = join(data, 'user', '0', appId, 'shared_prefs');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, appId + '_preferences.xml');
  const xml = existsSync(path) ? readFileSync(path, 'utf8') : '<map></map>';
  const pref = '<string name="debug_http_host">localhost:' + port + '</string>';
  const updated = xml
    .replace(/<map\s*\/>/, '<map></map>')
    .replace(/<string name="debug_http_host">[^<]*<\/string>/g, '');
  if (!updated.includes('</map>')) throw new Error('Cannot set debug_http_host in APKSim app preferences.');
  writeFileSync(path, updated.replace('</map>', pref + '</map>'));
}

async function preparePhoneProfile(root: string) {
  const profile = join(workspaceDir(root), 'apksim-phone.json');
  const temp = profile + '.tmp';
  try {
    const phone = await getExecutor().runFileAsync('android', ['--no-metrics', 'apksim', '--', 'profiles', 'phone'], {
      env: { ANDROID_CLI_APKSIM: '1' },
      timeoutMs: 10000,
    });
    const defaults = JSON.parse(phone.slice(phone.indexOf('{')));
    writeFileSync(temp, JSON.stringify({ ...defaults, width: 720, height: 1600, densityDpi: 280 }));
    renameSync(temp, profile);
  } catch (cause) {
    rmSync(temp, { force: true });
    throw new Error('Could not prepare the APKSim phone profile. Check android apksim -- profiles phone.', { cause });
  }
}

export async function launchApkSim({
  root,
  name,
  appId,
  apk,
  port,
  scheme,
  operation,
  wait,
  retry,
  verify,
  out,
}: {
  root: string;
  name: string;
  appId: string;
  apk: string | null;
  port: number | null;
  scheme?: string | null;
  operation: StimContext;
  wait: DeviceSlotWaitPolicy;
  verify?: (checkCrash: () => void) => Promise<void>;
  retry: (attempt: number, limit: number) => void;
  out: (line: string) => void;
}): Promise<void> {
  if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(appId)) throw new Error('Invalid APKSim package name.');
  const viewer = await configuredAndroidEmulatorApp(process.platform, operation.env);
  let active: ApkSimRecord['supervisor'];
  const prepare = async () => {
    if (!apk) {
      const existing = getProject(root)?.apksim;
      if (!existing || existing.name !== name || existing.appId !== appId)
        throw new Error('APKSim app changed. Run stim android.');
      installedApk(existing);
    }
    const instance = await prepareInstance(root, name, appId, out);
    const exec = getExecutor();
    if (apk)
      await exec.runFileAsync('android', ['--no-metrics', 'apksim', '--', 'install', '--instance', name, apk], {
        env: { ANDROID_CLI_APKSIM: '1' },
        timeoutMs: 120000,
        declareFor: operation,
        signal: wait.signal,
      });
    const data = join(instance.directory, 'data');
    const base = dirname(installedApk(instance));
    const lib = join(base, 'lib', 'arm64');
    if (!existsSync(lib) || !readdirSync(lib).some((file) => file.endsWith('.so'))) {
      const contents = await exec.runFileAsync('/usr/bin/unzip', ['-Z1', join(base, 'base.apk')], {
        timeoutMs: 15000,
      });
      if (/^lib\/arm64-v8a\/[^/]+\.so$/m.test(contents)) {
        mkdirSync(lib, { recursive: true });
        await exec.runFileAsync('/usr/bin/unzip', ['-joq', join(base, 'base.apk'), 'lib/arm64-v8a/*.so', '-d', lib], {
          timeoutMs: 30000,
          declareFor: operation,
        });
      }
    }
    // Android's Runtime.load throws for apps targeting SDK 37 when File.canWrite() is true for the library.
    if (existsSync(lib))
      for (const file of readdirSync(lib, { withFileTypes: true }))
        if (file.isFile()) chmodSync(join(lib, file.name), 0o555);
    if (port !== null) configureMetro(data, appId, port);
    if (viewer === 'stim-desktop') await preparePhoneProfile(root);
    const log = join(workspaceLogsDir(root), 'apksim.log');
    const declare = [...operationState(operation).declaring];
    return async () => {
      const supervisor = await spawnOwned({
        file: process.execPath,
        args: [
          spawnEntry('apksim-run'),
          root,
          name,
          viewer === 'stim-desktop' ? '--headless' : '--window',
          ...(scheme && port !== null ? ['--no-activity'] : []),
        ],
        cwd: instance.directory,
        env: { ...operation.env, ANDROID_CLI_APKSIM: '1' },
        stdout: log,
        stderr: log,
        claim: { root: join(workspaceDir(root), 'apksim.lock'), label: 'APKSim' },
        declare,
      });

      active = { pid: supervisor.pid, processToken: supervisor.processToken };
      instance.supervisor = active;
      await withConfigLockAsync(() => upsertProject(root, { apksim: instance }));
      for (const claim of declare) clearClaimChild(claim);
      let linkSent = false;
      const deadline = Date.now() + 60000;
      for (;;) {
        const current = getProject(root)?.apksim;
        if (
          current?.supervisor?.pid !== supervisor.pid ||
          current.exit ||
          inspectProcessIdentity(supervisor) !== 'same'
        )
          throw new Error('APKSim exited during launch. Run stim logs --source device for its output.');
        if (current.engine && inspectProcessIdentity(current.engine) === 'same' && existsSync(apkSimSocket(name))) {
          if (current.resumed) return;
          if (scheme && port !== null && !linkSent) {
            const url = devClientUrl(scheme, port, '127.0.0.1');
            if (!/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(scheme)) throw new Error('Invalid Expo URI scheme.');
            const result = await apkSimControl(
              root,
              current,
              `am start -W -a android.intent.action.VIEW -d ${url} -p ${appId}`,
              60000,
            );
            if (!result.includes('Status: ok'))
              throw new Error('APKSim could not open the Expo development client URL.');
            linkSent = true;
          }
        }
        if (Date.now() >= deadline)
          throw new Error('APKSim did not start within 60 seconds. Run stim logs --source device.');
        await cancellableSleep(100, { signal: wait.signal });
      }
    };
  };
  let start: (() => Promise<void>) | undefined;
  await runApkSimStartup({
    start: async () => {
      active = undefined;
      await withDeviceBootAdmission(
        { platform: 'android', key: 'apksim:' + name, root },
        async () => {
          start ??= await prepare();
          await start();
          await clearDeviceIdleShutdown(root, 'android');
        },
        { ...wait, root, out },
      );
    },
    verify,
    retry,
    signal: wait.signal,
    windowed: viewer !== 'stim-desktop',
    read: () => {
      const current = getProject(root)?.apksim;
      return active &&
        current?.supervisor?.pid === active.pid &&
        current.supervisor.processToken === active.processToken
        ? current
        : undefined;
    },
    stop: () => teardownApkSim(root, false),
  });
}

export class ApkSimJnaError extends Error {
  constructor() {
    super('Apps using JNA, including apps with UniFFI Kotlin bindings, cannot run on APKSim.');
  }
  readonly remedy = 'Run `stim settings set android.runtime emulator --scope workspace`, then retry `stim android`.';
}

export class ApkSimStartupCrash extends Error {
  readonly windowed: boolean;
  readonly relaunchesExhausted: boolean;
  constructor(windowed: boolean, exit: NonNullable<ApkSimRecord['exit']>, relaunchesExhausted: boolean) {
    const cause = exit.engineSignal ? 'signal ' + exit.engineSignal : (exit.signal ?? 'exit code ' + exit.code);
    super('APKSim crashed during startup (' + cause + '). Run stim logs --source device for its output.');
    this.windowed = windowed;
    this.relaunchesExhausted = relaunchesExhausted;
  }
}

class PendingLaunchCrash extends Error {}

function retryableCrash({ resumed, exit }: Pick<ApkSimRecord, 'resumed' | 'exit'>) {
  return !resumed && exit?.engineSignal === 11 && exit.code === 1 && !exit.signal && !exit.missingJna;
}

export async function runApkSimStartup({
  start,
  verify,
  retry,
  signal,
  read,
  stop,
  windowed,
}: {
  start: () => Promise<void>;
  verify?: (checkCrash: () => void) => Promise<void>;
  retry: (attempt: number, limit: number) => void;
  signal?: AbortSignal;
  read: () => Pick<ApkSimRecord, 'exit' | 'resumed' | 'supervisor'> | undefined;
  stop: () => Promise<boolean>;
  windowed: boolean;
}): Promise<void> {
  const limit = windowed ? 2 : 4;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let verifying = false;
    try {
      await start();
      verifying = true;
      await verify?.(() => {
        const current = read();
        if (current && retryableCrash(current)) throw new PendingLaunchCrash();
      });
      return;
    } catch (error) {
      if (verifying && !(error instanceof PendingLaunchCrash)) throw error;
      // Android CLI 1.1.17205650 can fail am start -W before the run process closes its output.
      let current = read();
      if (current?.supervisor && !current.exit && !signal?.aborted) {
        await waitForProcessExit(current.supervisor, 5000, signal).catch(() => {});
        current = read();
      }
      if (!current) throw error;
      const death = current.exit;
      if (!death) {
        await stop();
        throw error;
      }
      if (signal?.aborted || death.code === 0) throw error;
      if (death.missingJna) throw new ApkSimJnaError();
      const retryable = retryableCrash(current);
      if (!retryable || attempt >= limit) throw new ApkSimStartupCrash(windowed, death, retryable);
      await stop();
      await cancellableSleep(500, { signal });
      retry(attempt + 1, limit);
    }
  }
}
