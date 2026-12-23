import { installedApk, recordedApkSim } from '../apksim/control.ts';
import { apkSimState } from '../apksim/state.ts';
import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import type { StimContext } from '@stim-cli/core';
import {
  hostedNativeRecords,
  readIdleStop,
  readServiceRecords,
  type PlatformRecords,
  type WorkspaceState,
} from '@stim-cli/core/state';
import { runProcessOperation, verifiedProjectPwd } from '../cli-operation.ts';
import { claimFailure } from '../ownership-claim.ts';
import { formatLongDuration, phaseLine, refuseNoProject } from '../command-output.ts';
import { deviceSlotPlatforms, parseDeviceSlotKey, projectDeviceSlots } from '../devices/device-slots.ts';
import { resolveOwnedAvdSerialAsync, type ResolvedAvdSerial } from '../devices/android.ts';
import { listAllIosSimsAsync, resolveOwnedIosSim, type ResolvedIosSim } from '../devices/ios.ts';
import { androidAppProcess, iosAppProcess } from '../engine/app-install.ts';
import { nativeRunCommand } from '../engine/slot-launch.ts';
import type { RecordedBuild } from '../engine/recorded-build.ts';
import { resolveBuild } from '../cache/build-cache.ts';
import { describeMetroLastStop, metroLastStop } from '../stimd/metro/stop-cause.ts';
import { launchWithoutMetro, readWorkspaceLaunches, type WorkspaceLaunchRecord } from '../stimd/metro/state.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { getProject, type ProjectRecord } from '../workspace/config.ts';
import { findCommandWorkspaceAsync } from '../workspace/project.ts';
import { resolveProjectSettingsAsync, SETTING_SHAPE_REMEDY, settingShapeErrors } from '../workspace/settings.ts';
import { readWorkspaceState, recordWorkspaceUseAsync } from '../workspace/workspace-state.ts';
import { resumeServices, type ServiceOutcome } from '../services.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import { liveSupervisor, startDevServer } from './start.ts';
import { runIosOperation } from './ios.ts';
import { runAndroidOperation } from './android.ts';
import type { InstalledLaunch } from './native-runtime.ts';

type Platform = 'ios' | 'android';

export interface ReviveFailure {
  code: string;
  message: string;
  remedy: string | null;
}

export interface RevivedDevice {
  platform: Platform;
  slot: string;
  deviceId: string | null;
  deviceName: string | null;
  rebooted: boolean;
  app: { bundleId: string; relaunched: boolean; launched: boolean | 'bundling' | 'unverified' | null };
}

export interface ReviveFacts {
  revived: {
    metro: { port: number | null; stoppedAt: string | null; reason: string | null; restarted: boolean };
    devices: RevivedDevice[];
    /** The services the idle pass had stopped that revive started again. */
    services: string[];
  };
}

type ReviveResult = { ok: true; facts: ReviveFacts } | { ok: false; error: ReviveFailure };

interface RunOutcome {
  ok: boolean;
  error?: { code?: string; message?: string | null; remedy?: string | null };
  deviceId?: string | null;
  deviceName?: string | null;
  launched?: boolean | 'bundling' | 'unverified';
}

interface RunRequest {
  slot: string;
  configuration: string | null;
  recordedBuild: RecordedBuild | null;
  installedApp: InstalledLaunch | null;
  expectedDevice: string;
}

export interface ReviveDeps {
  findWorkspace: (cwd: string) => Promise<string | null>;
  getProject: typeof getProject;
  readState: (root: string) => WorkspaceState | null;
  readLaunches: typeof readWorkspaceLaunches;
  liveSupervisor: typeof liveSupervisor;
  resolveIos: (udid: string) => Promise<ResolvedIosSim>;
  resolveAndroid: (avdName: string) => Promise<ResolvedAvdSerial>;
  appRunning: (platform: Platform, deviceId: string, appId: string) => Promise<boolean>;
  resolveCachedApp: (platform: Platform, cacheKey: string) => string | null;
  startMetro: (
    root: string,
    note: (line: string) => void,
  ) => Promise<{ ok: true; port: number } | { ok: false; error: ReviveFailure }>;
  run: (platform: Platform, root: string, request: RunRequest) => Promise<RunOutcome>;
  detectProject: (root: string) => Promise<{ platforms: readonly string[]; devServer: boolean }>;
  /** Starts again the services the idle pass stopped, from their records. */
  resumeServices: (root: string) => Promise<ServiceOutcome[]>;
}

interface Target {
  platform: Platform;
  slot: string;
  record: WorkspaceLaunchRecord;
  deviceId: string;
  deviceName: string | null;
  expectedDevice: string;
  booted: boolean;
  build: RecordedBuild | null;
  configuration: string | null;
}

function failure(code: string, message: string, remedy: string | null): { ok: false; error: ReviveFailure } {
  return { ok: false, error: { code, message, remedy } };
}

function launchDeviceNames(record: WorkspaceLaunchRecord): string[] {
  return [record.deviceId, ...(record.avdName ? [record.avdName] : [])];
}

interface RecordedLaunch {
  platform: Platform;
  slot: string;
  record: WorkspaceLaunchRecord;
}

function ownedDeviceName(platforms: PlatformRecords | undefined, platform: Platform): string | undefined {
  if (platform === 'ios') return platforms?.ios?.owned ? platforms.ios.deviceUdid : undefined;
  return platforms?.android?.owned ? platforms.android.avdName : undefined;
}

function unrecordedOwnedDevice(
  project: ProjectRecord,
  requestedDevice: string,
): { ok: false; error: ReviveFailure } | null {
  for (const { slot, platforms } of projectDeviceSlots(project)) {
    for (const platform of ['ios', 'android'] as const) {
      if (ownedDeviceName(platforms, platform) !== requestedDevice) continue;
      return failure(
        'STIM_NO_RECORDED_BUILD',
        `${platform === 'ios' ? 'Simulator' : 'Emulator'} ${requestedDevice} belongs to this workspace, but no launch is recorded on it.`,
        `Run \`${nativeRunCommand(platform, slot)}\` to boot it, install the app and launch it.`,
      );
    }
  }
  return null;
}

function unrevivableLaunch(
  project: ProjectRecord,
  launches: RecordedLaunch[],
  requestedDevice: string,
): { ok: false; error: ReviveFailure } | null {
  const own = launches.find(
    ({ platform, slot, record }) =>
      ownedDeviceName(deviceSlotPlatforms(project, slot), platform) === requestedDevice ||
      (launchWithoutMetro(record) !== null && launchDeviceNames(record).includes(requestedDevice)),
  );
  if (!own) return unrecordedOwnedDevice(project, requestedDevice);
  const why = launchWithoutMetro(own.record) ?? 'its record does not name this device';
  return failure(
    'STIM_NO_RECORDED_BUILD',
    `${own.platform === 'ios' ? 'Simulator' : 'Emulator'} ${requestedDevice} belongs to this workspace, but revive does not relaunch the last launch on it (${why}).`,
    `Run \`${nativeRunCommand(own.platform, own.slot)}\` to boot it, install the app and launch it.`,
  );
}

function runCommandList(platforms: readonly string[]): string {
  const native = platforms.filter((platform) => platform === 'ios' || platform === 'android');
  return (native.length ? native : ['ios', 'android']).map((platform) => `\`stim ${platform}\``).join(' or ');
}

async function noMetroRefusal(
  root: string,
  state: WorkspaceState | null,
  idle: ReturnType<typeof readIdleStop>,
  recorded: RecordedLaunch[],
  d: ReviveDeps,
): Promise<{ ok: false; error: ReviveFailure }> {
  if (recorded.length === 0) {
    const detected = await d.detectProject(root);
    if (!detected.devServer) {
      return failure(
        'STIM_NO_METRO',
        'This workspace runs its app without Metro, and no launch of it is recorded since it was stopped, so there is nothing to resume.',
        `Run ${runCommandList(detected.platforms)} to build and launch the app.`,
      );
    }
  }
  const stop = metroLastStop(state, null);
  return failure(
    'STIM_NO_METRO',
    idle
      ? "This workspace was stopped after Metro's idle stop and its Metro port was released, so there is nothing to resume."
      : stop
        ? `This workspace's Metro was not stopped for being idle (${describeMetroLastStop(stop)}), so there is nothing to resume.`
        : "This workspace's Metro was never started, so there is nothing to resume.",
    'Run `stim start`, then `stim ios` or `stim android`.',
  );
}

function launchedCacheEntry(record: WorkspaceLaunchRecord) {
  const artifact = record.artifact;
  if (!artifact || typeof artifact.fingerprint !== 'string' || typeof artifact.cacheKey !== 'string') return null;
  return {
    fingerprint: artifact.fingerprint,
    key: artifact.cacheKey,
    hit: artifact.cacheHit === 'remote' ? ('remote' as const) : ('local' as const),
    configuration: typeof artifact.configuration === 'string' ? artifact.configuration : null,
  };
}

async function inspectTarget(
  project: ProjectRecord,
  platform: Platform,
  slot: string,
  record: WorkspaceLaunchRecord,
  d: ReviveDeps,
): Promise<Target | { ok: false; error: ReviveFailure }> {
  const run = nativeRunCommand(platform, slot);
  const slotDevices = deviceSlotPlatforms(project, slot);
  const lost = (why: string) =>
    failure(
      'STIM_DEVICE_LOST',
      `${why}, so revive cannot bring back the ${platform === 'ios' ? 'simulator' : 'emulator'} the app last ran on.`,
      `Run \`${run}\`; it boots or creates this workspace's owned device and launches the app.`,
    );
  const entry = launchedCacheEntry(record);
  const installed = launchWithoutMetro(record) !== null;
  if (platform === 'android' && record.deviceId.startsWith('apksim:')) {
    const instance = project.apksim;
    if (slot !== 'default' || !recordedApkSim(instance, record)) return lost('APKSim ownership changed');
    try {
      const appPath = installedApk(instance);
      return {
        platform,
        slot,
        record,
        deviceId: record.deviceId,
        deviceName: instance.name,
        expectedDevice: record.deviceId,
        booted: apkSimState(instance) === 'running' && !!instance.resumed,
        configuration: record.artifact?.configuration ?? null,
        build: installed ? null : { appPath, bundleId: record.appId, builtAt: '' },
      };
    } catch {
      return lost('Cannot verify the installed APKSim app');
    }
  }
  if (!entry && !installed) {
    return failure(
      'STIM_NO_RECORDED_BUILD',
      `The ${platform} launch of ${record.appId} names no build cache entry, so revive cannot restore the exact app it installed.`,
      `Run \`${run}\` to build or restore it from the cache and launch it.`,
    );
  }
  let expectedDevice: string;
  let deviceId: string;
  let deviceName: string;
  let booted: boolean;
  if (platform === 'ios') {
    const owned = slotDevices?.ios;
    if (!owned?.owned || owned.adoptionPending || owned.deviceUdid !== record.deviceId) {
      return lost(`Simulator ${record.deviceId} is no longer this workspace's owned simulator`);
    }
    const resolved = await d.resolveIos(record.deviceId);
    if (!resolved.sim) return lost(`Simulator ${record.deviceId} no longer exists as a Stim-owned simulator`);
    expectedDevice = resolved.sim.udid;
    deviceId = resolved.sim.udid;
    deviceName = resolved.sim.name;
    booted = resolved.sim.state === 'Booted';
  } else {
    const owned = slotDevices?.android;
    if (!record.avdName || !owned?.owned || owned.adoptionPending || owned.avdName !== record.avdName) {
      return lost(`Emulator ${record.avdName ?? record.deviceId} is no longer this workspace's owned emulator`);
    }
    const resolved = await d.resolveAndroid(record.avdName);
    if (resolved.missing || resolved.notOwned) {
      return lost(`Emulator ${record.avdName} no longer exists as a Stim-owned emulator`);
    }
    expectedDevice = record.avdName;
    deviceId = resolved.serial ?? record.avdName;
    deviceName = record.avdName;
    booted = Boolean(resolved.serial);
  }
  const located = { platform, slot, record, deviceId, deviceName, expectedDevice, booted };
  if (installed || !entry) {
    const configuration = record.artifact?.configuration;
    return { ...located, configuration: typeof configuration === 'string' ? configuration : null, build: null };
  }
  const appPath = d.resolveCachedApp(platform, entry.key);
  if (!appPath) {
    return failure(
      'STIM_NO_RECORDED_BUILD',
      `The build cache entry ${entry.key} that held the app the last ${platform} launch installed is gone.`,
      `Run \`${run}\` to build or restore it from the cache and launch it.`,
    );
  }
  return {
    ...located,
    configuration: entry.configuration,
    build: {
      appPath,
      bundleId: record.appId,
      builtAt: '',
      cache: { fingerprint: entry.fingerprint, key: entry.key, hit: entry.hit },
    },
  };
}

export async function runRevive({
  root,
  note,
  requestedDevice = null,
  deps,
}: {
  root: string;
  note: (line: string) => void;
  requestedDevice?: string | null;
  deps: ReviveDeps;
}): Promise<ReviveResult> {
  const d = deps;
  const project = d.getProject(root);
  if (!project) {
    const detected = await d.detectProject(root);
    return failure(
      'STIM_NO_PROJECT',
      `No Stim environment is registered for ${root}.`,
      detected.devServer ? 'Run `stim start` first.' : `Run ${runCommandList(detected.platforms)} first.`,
    );
  }
  const state = d.readState(root);
  const port = typeof project.metroPort === 'number' ? project.metroPort : null;
  const live = port === null ? null : d.liveSupervisor({ state, project, port });
  const idle = readIdleStop(state);
  const resumesMetro = Boolean(live) || (idle !== null && port !== null);

  const recorded = Object.entries(d.readLaunches(root)).flatMap(([key, record]): RecordedLaunch[] => {
    const parsed = parseDeviceSlotKey(key);
    if (!parsed || hostedNativeRecords(state, parsed.platform)[parsed.slot]) return [];
    return [{ ...parsed, record }];
  });
  const launches = resumesMetro ? recorded : recorded.filter(({ record }) => launchWithoutMetro(record) !== null);
  // @ref LLP 0027#revive-resumes-what-the-idle-pass-stopped -- never a service Stim did not stop
  const idleStopped = Object.values(readServiceRecords(state)).some((record) => record.stoppedBy === 'idle');
  if (!resumesMetro && launches.length === 0 && !idleStopped) return noMetroRefusal(root, state, idle, recorded, d);
  const selected = requestedDevice
    ? launches.filter((launch) => launchDeviceNames(launch.record).includes(requestedDevice))
    : launches;
  if (requestedDevice && selected.length === 0) {
    const unrevivable = unrevivableLaunch(project, recorded, requestedDevice);
    if (unrevivable) return unrevivable;
    return failure(
      'STIM_DEVICE_LOST',
      `Device ${requestedDevice} is not a simulator or emulator this workspace last launched its app on, so revive started nothing for it.`,
      `Revive relaunches only owned simulators and emulators; for a physical device, run \`${nativeRunCommand('ios', 'default', { physical: true, deviceId: requestedDevice })}\` or \`${nativeRunCommand('android', 'default', { physical: true, deviceId: requestedDevice })}\` again.`,
    );
  }
  const targets: Target[] = [];
  for (const { platform, slot, record } of selected) {
    const target = await inspectTarget(project, platform, slot, record, d);
    if ('ok' in target) return target;
    targets.push(target);
  }

  let services: string[] = [];
  if (idleStopped) {
    const outcomes = await d.resumeServices(root);
    const failed = outcomes.find((outcome) => outcome.outcome === 'failed');
    if (failed)
      return failure(
        'STIM_SERVICE_FAILED',
        `Service ${failed.name}, which the idle pass stopped, did not start again: ${failed.detail}`,
        `Fix the cause, then run \`stim revive\` again or \`stim services start ${failed.name}\`.`,
      );
    services = outcomes.filter((outcome) => outcome.outcome === 'started').map((outcome) => outcome.name);
  }

  let metroPort = live ? port : null;
  let restarted = false;
  if (resumesMetro && !live && (targets.length === 0 || targets.some((target) => target.build !== null))) {
    const started = await d.startMetro(root, note);
    if (!started.ok) return started;
    metroPort = started.port;
    restarted = true;
  }

  const devices: RevivedDevice[] = [];
  for (const target of targets) {
    if (
      (!restarted || target.build === null) &&
      target.booted &&
      (target.deviceId.startsWith('apksim:') ||
        (await d.appRunning(target.platform, target.deviceId, target.record.appId)))
    ) {
      devices.push({
        platform: target.platform,
        slot: target.slot,
        deviceId: target.deviceId,
        deviceName: target.deviceName,
        rebooted: false,
        app: { bundleId: target.record.appId, relaunched: false, launched: null },
      });
      continue;
    }
    const outcome = await d.run(target.platform, root, {
      slot: target.slot,
      configuration: target.configuration,
      recordedBuild: target.build,
      installedApp: target.build
        ? null
        : {
            appId: target.record.appId,
            kind: target.record.runtime === 'process' ? 'process' : 'embedded-js',
            // @ref LLP 0023#project-plugin-launch-data -- revive relaunches with the launch data the record holds
            ...(target.record.launchArguments ? { launchArguments: target.record.launchArguments } : {}),
            ...(target.record.launchExtras ? { launchExtras: target.record.launchExtras } : {}),
            // @ref LLP 0023#project-plugin-dev-server -- revive verifies the relaunch against the dev server the record names
            ...(target.record.devServer ? { devServer: target.record.devServer } : {}),
          },
      expectedDevice: target.expectedDevice,
    });
    if (!outcome.ok) {
      return failure(
        outcome.error?.code ?? 'STIM_RUN_FAILED',
        outcome.error?.message ?? `The ${target.platform} relaunch failed.`,
        outcome.error?.remedy ?? null,
      );
    }
    devices.push({
      platform: target.platform,
      slot: target.slot,
      deviceId: outcome.deviceId ?? target.deviceId,
      deviceName: outcome.deviceName ?? target.deviceName,
      rebooted: !target.booted,
      app: { bundleId: target.record.appId, relaunched: true, launched: outcome.launched ?? null },
    });
  }
  return {
    ok: true,
    facts: {
      revived: {
        metro: {
          port: metroPort,
          stoppedAt: restarted ? (idle?.at ?? null) : null,
          reason: restarted ? 'idle' : null,
          restarted,
        },
        devices,
        services,
      },
    },
  };
}

export function reviveLines(facts: ReviveFacts, now: number): string[] {
  const { metro, devices, services } = facts.revived;
  const lines: string[] = services.map((name) => `Service ${name} started again.`);
  if (metro.restarted) {
    const ago = metro.stoppedAt ? ` ${formatLongDuration(now - Date.parse(metro.stoppedAt))} ago` : '';
    lines.push(`Metro stopped idle${ago}, restarted on port ${metro.port}.`);
  } else if (metro.port !== null) {
    lines.push(`Metro is running on port ${metro.port}.`);
  }
  for (const device of devices) {
    const kind =
      device.platform === 'ios' ? 'Simulator' : device.deviceId?.startsWith('apksim:') ? 'APKSim' : 'Emulator';
    const name = `${kind} ${device.deviceName ?? device.deviceId}`;
    if (device.rebooted) lines.push(`${name} rebooted.`);
    if (device.app.relaunched) {
      lines.push(`${device.app.bundleId} relaunched from cold on ${name}; in-app state is gone.`);
    } else {
      lines.push(`${device.app.bundleId} is running on ${name}; left as is.`);
    }
  }
  if (!metro.restarted && !services.length && devices.every((device) => !device.app.relaunched)) {
    lines.push('Nothing to revive.');
  }
  return lines;
}

function writeNote(line: string): void {
  console.error(line);
}

export const reviveOutput: StimContext['output'] = (stream, text) => {
  if (stream === 'stderr') process.stderr.write(text);
};

function findWorkspace(cwd: string): Promise<string | null> {
  return findCommandWorkspaceAsync(cwd, repoRootAsync, writeNote);
}

export function reviveDeps(context: StimContext, lexicalStart?: string): ReviveDeps {
  return {
    findWorkspace,
    getProject,
    readState: readWorkspaceState,
    readLaunches: readWorkspaceLaunches,
    liveSupervisor,
    resolveIos: async (udid) =>
      resolveOwnedIosSim(udid, await listAllIosSimsAsync({ operation: context, signal: context.signal })),
    resolveAndroid: (avdName) => resolveOwnedAvdSerialAsync(avdName, { operation: context, signal: context.signal }),
    appRunning: async (platform, deviceId, appId) =>
      (platform === 'ios' ? await iosAppProcess(deviceId, appId) : await androidAppProcess(deviceId, appId)).state ===
      'running',
    resolveCachedApp: (platform, cacheKey) => resolveBuild(platform, cacheKey),
    detectProject: async (root) => {
      try {
        return projectRegistry.detectProject(root, await resolveProjectSettingsAsync(root));
      } catch {
        return { platforms: [], devServer: true };
      }
    },
    resumeServices: (root) => resumeServices(root, { operation: context, signal: context.signal }),
    startMetro: async (root, note) => {
      const { context: settingsContext, settings } = await resolveProjectSettingsAsync(root);
      const [shapeError] = settingShapeErrors(settings);
      if (shapeError) return failure('STIM_BAD_ARG', shapeError, SETTING_SHAPE_REMEDY);
      const started = await startDevServer({ root, settings, settingsContext, out: note, note });
      return started.ok ? { ok: true, port: started.facts.port } : { ok: false, error: started.error };
    },
    run: async (platform, root, { slot, configuration, recordedBuild, installedApp, expectedDevice }) => {
      if (platform === 'ios') {
        let error: RunOutcome['error'];
        const result = await runIosOperation(
          context,
          root,
          {
            slot,
            ...(recordedBuild ? { recordedBuild } : {}),
            ...(installedApp ? { installedApp } : {}),
            expectedDevice,
            remote: 'local',
            ...(configuration ? { configuration } : {}),
          },
          {},
          (failed) => {
            error = failed;
          },
          lexicalStart,
        );
        return result
          ? {
              ok: true,
              deviceId: result.facts.udid,
              deviceName: result.facts.deviceName,
              launched: result.facts.launched,
            }
          : { ok: false, error };
      }
      const result = await runAndroidOperation(
        context,
        root,
        {
          slot,
          ...(recordedBuild ? { recordedBuild } : {}),
          ...(installedApp ? { installedApp } : {}),
          expectedDevice,
          remote: 'local',
          ...(expectedDevice.startsWith('apksim:') ? { remoteBuild: 'local' } : {}),
          ...(configuration ? { variant: configuration } : {}),
        },
        lexicalStart,
      );
      return result.ok && result.facts
        ? {
            ok: true,
            deviceId: result.facts.serial,
            deviceName: result.facts.deviceName,
            launched: result.facts.launched,
          }
        : { ok: false, error: result.error };
    },
  };
}

export async function reviveInProcess(
  root: string,
  {
    note,
    requestedDevice,
    overrides = {},
    lexicalStart,
    env,
  }: {
    note: (line: string) => void;
    requestedDevice: string | null;
    overrides?: Partial<ReviveDeps>;
    lexicalStart?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ result: ReviveResult; interrupted: number | null }> {
  const { value: result, interrupted } = await runProcessOperation(
    root,
    (context) =>
      runRevive({
        root,
        note,
        requestedDevice,
        deps: { ...reviveDeps(context, lexicalStart), ...overrides },
      }).catch((error: unknown) => {
        if (!context.signal.aborted) throw error;
        const claim = claimFailure(error, 'stim revive');
        return claim
          ? failure(claim.code, claim.message, claim.remedy)
          : failure('STIM_CANCELLED', 'The revive was cancelled.', null);
      }),
    { output: reviveOutput, ...(env ? { env } : {}) },
  );
  return { result, interrupted };
}

export function reviveOp(overrides: Partial<ReviveDeps> = {}): Op {
  return defineOp({
    name: 'revive',
    description:
      'Resume an idle-stopped workspace or relaunch an installed Release React Native or native app. Revive uses the recorded owned device and never builds.',
    options: {
      json: {
        flags: '--json',
        description: 'Emit the revived facts as one JSON line; every other line goes to stderr',
      },
    },
    run: async ({ options: opts }) => {
      const json = Boolean(opts.json);
      const cwd = process.cwd();
      const root = await (overrides.findWorkspace ?? findWorkspace)(cwd);
      if (!root) {
        refuseNoProject({ json });
        return;
      }
      await recordWorkspaceUseAsync(root);
      const { result, interrupted } = await reviveInProcess(root, {
        note: writeNote,
        requestedDevice: process.env.AGENT_DEVICE_BOOT_HOOK_DEVICE_ID || null,
        overrides,
        lexicalStart: verifiedProjectPwd(cwd),
      });
      if (!result.ok) {
        if (json) console.log(JSON.stringify(result.error));
        console.error(chalk.red(phaseLine('error', `${result.error.code}: ${result.error.message}`)));
        if (result.error.remedy) console.error(phaseLine('remedy', result.error.remedy));
        process.exitCode = interrupted ?? 1;
        return;
      }
      for (const line of reviveLines(result.facts, Date.now())) console.error(line);
      if (json) console.log(JSON.stringify(result.facts));
      if (interrupted !== null) process.exitCode = interrupted;
    },
  });
}

const revive: Op = reviveOp();

export default revive;
