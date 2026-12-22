import type { RuntimeReadiness } from '../commands/native-runtime.ts';
import { compareVersions } from '../../bin/route.mjs';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { inspectProcessIdentity } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { getProject, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { apkSimDirectory, apkSimSocket, assertOwnedApkSim } from './state.ts';

export const apkSimRemedy = 'Set android.runtime to emulator in the project settings to use the Android emulator.';

export function apkSimPreflight(): string | null {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return 'APKSim requires Apple Silicon macOS.';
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

export async function launchApkSim({
  root,
  name,
  appId,
  apk,
  port,
  scheme,
  operation,
  wait,
  verify,
  retry,
  out,
}: {
  root: string;
  name: string;
  appId: string;
  apk: string;
  port: number | null;
  scheme?: string | null;
  operation: StimContext;
  wait: DeviceSlotWaitPolicy;
  verify: () => Promise<RuntimeReadiness>;
  retry: (signal: number) => void;
  out: (line: string) => void;
}): Promise<RuntimeReadiness> {
  if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(appId)) throw new Error('Invalid APKSim package name.');
  return withDeviceBootAdmission(
    { platform: 'android', key: 'apksim:' + name, root },
    async () => {
      const instance = await prepareInstance(root, name, appId, out);
      const exec = getExecutor();
      const android = (args: string[]) =>
        exec.runFileAsync('android', ['--no-metrics', 'apksim', '--', ...args], {
          env: { ANDROID_CLI_APKSIM: '1' },
          timeoutMs: 120000,
          declareFor: operation,
          signal: wait.signal,
        });
      await android(['install', '--instance', name, apk]);
      assertOwnedApkSim(instance);
      const data = join(instance.directory, 'data');
      const apps = join(data, 'app');
      const installed = readdirSync(apps).filter((entry) => entry.startsWith(appId + '-'));
      const [entry] = installed;
      if (!entry || installed.length !== 1) throw new Error('Cannot identify the installed APKSim package.');
      const base = join(apps, entry);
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
      if (port !== null) configureMetro(data, appId, port);
      const viewer = await configuredAndroidEmulatorApp(process.platform, operation.env);
      const log = join(workspaceLogsDir(root), 'apksim.log');
      const declare = [...operationState(operation).declaring];
      const start = async () => {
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

        instance.supervisor = { pid: supervisor.pid, processToken: supervisor.processToken };
        await withConfigLockAsync(() => upsertProject(root, { apksim: instance }));
        for (const claim of declare) clearClaimChild(claim);
        const deadline = Date.now() + 60000;
        for (;;) {
          const current = getProject(root)?.apksim;
          if (
            current?.supervisor?.pid !== supervisor.pid ||
            current.exit ||
            inspectProcessIdentity(supervisor) !== 'same'
          )
            throw new Error('APKSim exited during launch. Run stim logs --source device for its output.');
          if (
            (current.resumed || (scheme && port !== null)) &&
            current.engine &&
            inspectProcessIdentity(current.engine) === 'same' &&
            existsSync(apkSimSocket(name))
          )
            break;
          if (Date.now() >= deadline)
            throw new Error('APKSim did not start within 60 seconds. Run stim logs --source device.');
          await cancellableSleep(100, { signal: wait.signal });
        }
        if (scheme && port !== null) {
          const url = devClientUrl(scheme, port, '127.0.0.1');
          const result = await android([
            'am',
            '--instance',
            name,
            'start',
            '-W',
            '-a',
            'android.intent.action.VIEW',
            '-d',
            url,
            '-p',
            appId,
          ]);
          if (!result.includes('Status: ok')) throw new Error('APKSim could not open the Expo development client URL.');
        }
      };
      return await runApkSimStartup({
        start,
        verify,
        retry,
        signal: wait.signal,
        exit: () => {
          const current = getProject(root)?.apksim;
          return current?.supervisor?.pid === instance.supervisor?.pid ? current?.exit : undefined;
        },
        stop: () => teardownApkSim(root, false),
      });
    },
    { ...wait, root, out },
  );
}

export async function runApkSimStartup({
  start,
  verify,
  retry,
  signal,
  exit,
  stop,
}: {
  start: () => Promise<void>;
  verify: () => Promise<RuntimeReadiness>;
  retry: (signal: number) => void;
  signal?: AbortSignal;
  exit: () => ApkSimRecord['exit'];
  stop: () => Promise<boolean>;
}): Promise<RuntimeReadiness> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let result: RuntimeReadiness | undefined;
    let failure: unknown;
    try {
      await start();
      result = await verify();
      if (result.state === true) return result;
    } catch (error) {
      failure = error;
    }
    const death = exit();
    const native = death?.engineSignal;
    if (
      !signal?.aborted &&
      attempt === 0 &&
      native &&
      [4, 5, 6, 7, 8, 10, 11].includes(native) &&
      death.code === 1 &&
      !death.signal
    ) {
      await stop();
      signal?.throwIfAborted();
      retry(native);
      continue;
    }
    if (result) return result;
    if (!death) await stop();
    throw failure;
  }
}
