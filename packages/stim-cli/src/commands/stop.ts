import { endWorkspaceShares } from '../local-server.ts';
import type { StimContext } from '@stim-cli/core';
import { debugLog } from '../debug-log.ts';
import {
  isJsonObject,
  hostedIosRecords,
  hostedAndroidRecords,
  hostedNativeRecords,
  parseHostedNativePlacement,
  hostedAndroidDeviceName,
  reversePorts,
} from '@stim-cli/core/state';
import { stopMacosApp } from '../macos/stop.ts';
import { macosAppPresent } from '../macos/state.ts';
import { stopWindowsApp } from '../windows/stop.ts';
import { windowsAppPresent } from '../windows/state.ts';
import { stopLinuxApp } from '../linux/stop.ts';
import { linuxAppPresent } from '../linux/state.ts';
import { WorkspaceProcessCleanupError, withWorkspaceProcessLock } from '../engine/workspace-process-lock.ts';
import {
  NATIVE_RUN_LOCK,
  NATIVE_RUN_WAIT_MS,
  clearNativeRunCancel,
  decideStopAction,
  describeNativeRunHolder,
  nativeRunHolder,
  nativeRunWaitNotice,
  requestNativeRunCancel,
  type StopHolderAction,
} from '../engine/native-run.ts';
import { claimChildLiveness, isClaimRefusal, type ClaimHolder } from '../ownership-claim.ts';
import { workspaceDir } from '../workspace/paths.ts';
import {
  deviceSlotPlatforms,
  parseDeviceSlotKey,
  parseDeviceSlotOption,
  projectDeviceSlots,
  validateDeviceSlot,
  WEB_SLOT,
} from '../devices/device-slots.ts';
import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import { clockTime, phaseLine, plural, refuseNoProject, releasedLeaseFact } from '../command-output.ts';
import { clearSupervisor, getProject, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import type { ProjectRecord } from '../workspace/config.ts';
import { findCommandWorkspace } from '../workspace/project.ts';
import {
  pidExists,
  killMetroTreeAsync,
  listeningPidsAsync,
  processCwds,
  resolveProjectMetro,
  signalProcessTreeAsync,
  type killMetroTree,
  type MetroResolution,
} from '../metro.ts';
import { devServerAnswers } from '../ports.ts';
import {
  logVanishedSupervisor,
  requestDevServerStop,
  withdrawDevServerStopRequest,
  type StopRequester,
} from '../stimd/metro/stop-cause.ts';
import {
  MODE_COMMAND,
  clearRemoteSession,
  readMetroTunnel,
  type ManagedTunnelRecord,
  readRemoteSession,
  clearWorkspaceLaunches,
  clearWorkspaceSupervisor,
  recordedDevServerProbe,
} from '../stimd/metro/state.ts';
import {
  clearWorkspaceStateKeys,
  readWorkspaceState,
  withWorkspaceStateLock,
  withWorkspaceStateLockAsync,
  writeWorkspaceState,
  updateWorkspaceStateAsync,
} from '../workspace/workspace-state.ts';
import { verifyCollectorOwnership } from '../stimd/logs/ownership.ts';
import { sameCollectorRecord } from '../stimd/logs/state.ts';
import { teardownApkSim, teardownOwnedBrowser, teardownOwnedIosSim, teardownOwnedAvd } from '../devices/teardown.ts';
import { readBootedParkDeadline } from '../devices/booted-park.ts';
import { clearDeferredShutdown } from '../devices/deferred-shutdown.ts';
import {
  ensurePersistentStimd,
  stopDeviceLogStream,
  stopMetroTree,
  stopTunnelThroughStimd,
  workspaceManagedTunnel,
  type MetroTreeStop,
  type TunnelStop,
} from '../daemon/client.ts';
import { removeOwnedEmulatorMetroReverses } from '../devices/android.ts';
import { removePhoneReverses } from '../devices/phone-reverses.ts';
import { endRecordedSession } from '../engine/device-remote.ts';
import { fileLeaseIo, releaseWorkspaceLeasesAsync, type ReleasedLease } from '../engine/device-lease.ts';
import { inspectProcessIdentity, type ProcessRecord } from '../process-identity.ts';
import { waitForTreeExit } from '../process-group-exit.ts';
import {
  resolveSupervisorTarget,
  type SupervisorTarget,
  type SupervisorStateRecord,
} from '../stimd/metro/ownership.ts';
export { resolveSupervisorTarget } from '../stimd/metro/ownership.ts';

const DEFAULT_WAIT_MS = 10_000;

interface CollectorStateRecord {
  pid?: number | string;
  [key: string]: unknown;
}

type CollectorStateMap = Record<string, CollectorStateRecord | undefined>;

interface TeardownResult {
  status: string;
  kind?: string;
  reason?: string;
  label?: string;
  serial?: string | null;
  holders?: string[];
  deferredUntil?: string;
}

interface IosTeardownOptions {
  del?: boolean;
  label?: string;
  workspace?: string;
  deferShutdown?: { until: string; slot: string; appId?: string | null };
}

export function readSupervisorState(root: string): SupervisorStateRecord | null {
  const sup = readWorkspaceState(root)?.supervisor;
  return sup && typeof sup === 'object' ? (sup as SupervisorStateRecord) : null;
}

export function readCollectorState(root: string): CollectorStateMap {
  const collectors = readWorkspaceState(root)?.collectors;
  return collectors && typeof collectors === 'object' ? (collectors as CollectorStateMap) : {};
}

interface RemoteDeviceRecord {
  platform?: string | null;
  sessionId?: string;
}
export function clearSupervisorState(root: string, expected?: ProcessRecord | null): boolean {
  return withWorkspaceStateLock(root, () => {
    if (!clearWorkspaceSupervisor(root, expected)) return false;
    clearWorkspaceStateKeys(root, ['launches']);
    return true;
  });
}

export function clearCollectorState(root: string, expected?: CollectorStateMap | null): boolean {
  return withWorkspaceStateLock(root, () => {
    const state = readWorkspaceState(root);
    const current = { ...state?.collectors };
    if (expected === undefined) {
      clearWorkspaceStateKeys(root, ['collectors']);
      return true;
    }
    for (const [platform, record] of Object.entries(expected ?? {})) {
      if (sameCollectorRecord(current[platform], record)) delete current[platform];
    }
    if (Object.keys(current).length) writeWorkspaceState(root, { collectors: current });
    else clearWorkspaceStateKeys(root, ['collectors']);
    return Object.keys(current).length === 0;
  });
}

function numberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
}

interface CollectorTarget {
  platform: string;
  pid: number | null;
  status: string;
  reason?: string;
  streamId?: string;
}

export function resolveCollectorTargets({
  root,
  collectors,
  isAlive = pidExists,
  selfPid = process.pid,
  verify = verifyCollectorOwnership,
}: {
  root: string;
  collectors?: CollectorStateMap | null;
  isAlive?: (pid: number) => boolean;
  selfPid?: number;
  verify?: typeof verifyCollectorOwnership;
}): CollectorTarget[] {
  const targets: CollectorTarget[] = [];
  for (const [platform, record] of Object.entries(collectors || {})) {
    if (record?.kind === 'stream') {
      if (typeof record.streamId === 'string' && parseDeviceSlotKey(platform))
        targets.push({
          platform,
          pid: null,
          status: 'stream',
          streamId: record.streamId,
        });
      else
        targets.push({
          platform,
          pid: null,
          status: 'unverified',
          reason: 'the stream identity is invalid',
        });
      continue;
    }
    const pid = numberOrNull(Number(record?.pid));
    if (!pid || pid === selfPid) {
      targets.push({ platform, pid: pid ?? null, status: 'invalid' });
      continue;
    }
    if (!isAlive(pid)) {
      targets.push({ platform, pid, status: 'stale' });
      continue;
    }
    const ownership = verify({
      pid,
      platform,
      root,
      isAlive,
      expected: record,
    });
    if (ownership.status === 'gone') {
      targets.push({ platform, pid, status: 'stale' });
      continue;
    }
    if (ownership.status === 'unverified') {
      targets.push({
        platform,
        pid,
        status: 'unverified',
        reason: ownership.reason,
      });
      continue;
    }
    targets.push({ platform, pid, status: 'running' });
  }
  return targets;
}

interface SupervisorOutcome {
  status: string;
  pid?: number;
  reason?: string;
  port?: number | null;
  mode?: string | null;
}

interface CollectorEntry {
  platform: string;
  pid: number | null;
  status: string;
  reason?: string;
  code?: string;
  remedy?: string;
}

interface CollectorsOutcome {
  status: string;
  entries: CollectorEntry[];
}

interface MetroOutcome {
  status: string;
  port?: number | null;
  pid?: number | null;
  reason?: string;
}

interface DeviceOutcomeEntry {
  status: string;
  label?: string;
  reason?: string;
  kind?: string | null;
  remedy?: string;
  until?: string;
}

interface DeviceOutcome {
  [key: string]: DeviceOutcomeEntry | null | undefined;
  ios: DeviceOutcomeEntry | null;
  android: DeviceOutcomeEntry | null;
  remote?: DeviceOutcomeEntry | null;
  web?: DeviceOutcomeEntry | null;
}

interface PortOutcome {
  status: string;
  port?: number | null;
  reason?: string;
}

interface StopOutcomes {
  supervisor: SupervisorOutcome;
  collectors: CollectorsOutcome;
  metro: MetroOutcome;
  device: DeviceOutcome;
  macos?: { status: string; reason?: string };
  windows?: { status: string; reason?: string };
  linux?: { status: string; reason?: string };
  port: PortOutcome;
  metroTunnel: TunnelOutcome;
  releasedLeases: ReleasedLease[];
}

export interface StopResult {
  ok: boolean;
  outcomes: StopOutcomes;
  summary: string;
}

type RegistrationCleanup = boolean | void | { error: string };

interface TunnelOutcome {
  status: string;
  provider?: string;
  reason?: string;
}

async function defaultTeardownRemoteSession(
  root: string,
  sessionId: string,
  operation?: StimContext,
): Promise<{ status: 'torn-down' | 'failed'; reason?: string }> {
  const { resolveEasCliBin } = await import('../engine/remote-cache.ts');
  return endRecordedSession({
    root,
    sessionId,
    easBin: resolveEasCliBin(root)?.file ?? null,
    operation,
  });
}

async function endRemoteSession(
  root: string,
  sessionId: string,
  {
    teardownRemoteSession,
    report,
  }: {
    teardownRemoteSession: (
      root: string,
      sessionId: string,
    ) =>
      | { status: 'torn-down' | 'failed'; reason?: string }
      | Promise<{ status: 'torn-down' | 'failed'; reason?: string }>;
    report: (line: string) => void;
  },
): Promise<DeviceOutcomeEntry> {
  const result = await teardownRemoteSession(root, sessionId);
  if (result.status === 'failed') {
    report(chalk.red(phaseLine('device', result.reason ?? `could not stop remote session ${sessionId}`)));
  } else {
    report(chalk.dim(phaseLine('device', `stopped remote session ${sessionId}`)));
    if (result.reason) report(chalk.yellow(phaseLine('device', result.reason)));
    else await withWorkspaceStateLockAsync(root, () => clearRemoteSession(root, sessionId));
  }
  return { status: result.status, label: sessionId, reason: result.reason };
}

function remoteEnded(entry: DeviceOutcomeEntry): boolean {
  return entry.status !== 'failed' && !entry.reason;
}

type StopArgs = Parameters<typeof stopWorkspace>[0];

export async function runStop(options: StopArgs & { slot?: string }): Promise<StopResult> {
  if (options.slot === undefined) {
    await endWorkspaceShares(options.root);
    return stopWorkspace(options);
  }
  if (options.slot === WEB_SLOT) return stopBrowserOnly(options);
  const slot = validateDeviceSlot(options.slot);
  await endWorkspaceShares(options.root, slot);
  const root = options.root;
  const project = options.project === undefined ? getProject(root) : options.project;
  const records = options.collectors === undefined ? readCollectorState(root) : options.collectors;
  const collectors = Object.fromEntries(
    Object.entries(records ?? {}).filter(([key]) => parseDeviceSlotKey(key)?.slot === slot),
  );
  const result = await stopWorkspace({
    ...options,
    deferIosShutdown: undefined,
    project: project
      ? {
          ...project,
          platforms: deviceSlotPlatforms(project, slot),
          deviceSlots: undefined,
          supervisor: undefined,
          metroPort: null,
        }
      : null,
    state: null,
    collectors,
    remoteDevice: null,
    metroTunnel: null,
    clearCollectors: (projectRoot, expected) =>
      withWorkspaceStateLockAsync(projectRoot, () => {
        clearCollectorState(projectRoot, expected);
        return !Object.keys(readCollectorState(projectRoot)).some((key) => parseDeviceSlotKey(key)?.slot === slot);
      }),
    clearState: (projectRoot) =>
      withWorkspaceStateLockAsync(projectRoot, () => {
        clearWorkspaceLaunches(projectRoot, slot);
        return true;
      }),
    clearRegistration: async () => true,
    teardownBrowser: null,
    stopMacos: false,
    hostedSlot: slot,
    releaseLeases: (projectRoot) => releaseWorkspaceLeasesAsync(projectRoot, { slot }),
  });
  result.outcomes.port = {
    status: 'kept',
    port: project?.metroPort ?? null,
    reason: 'The workspace server is shared by all slots.',
  };
  result.outcomes.metro = {
    status: 'skipped',
    reason: 'The workspace server is shared by all slots.',
  };
  result.summary = summarize(root, result.outcomes, result.ok);
  return result;
}

/**
 * The daemon's idle stop: stops the dev server, its collectors and the owned devices as `stim stop` does, but keeps
 * the Metro port reservation, the launch records and every lease, and has the supervisor record an idle stop, so
 * `stim revive` resumes the workspace. It leaves an owned Chrome and a macOS app alone.
 */
export function runIdleStop({
  root,
  idleMinutes,
  report,
  ...processes
}: {
  root: string;
  idleMinutes: number;
  report: (line: string) => void;
} & Pick<
  StopArgs,
  'state' | 'isAlive' | 'inspectIdentity' | 'killGroup' | 'waitForDeath' | 'resolveMetro' | 'teardownIos' | 'operation'
>): Promise<StopResult> {
  return stopWorkspace({
    ...processes,
    root,
    report,
    requester: { by: 'stim daemon', idleMinutes },
    freePort: () => 'stim revive restarts the dev server on it',
    clearState: (projectRoot, expected) =>
      withWorkspaceStateLockAsync(projectRoot, () => clearWorkspaceSupervisor(projectRoot, expected)),
    releaseLeases: () => [],
    teardownBrowser: null,
    stopMacos: false,
  });
}

async function stopBrowserOnly({
  root,
  project = undefined,
  teardownBrowser = (projectRoot: string) => teardownOwnedBrowser(projectRoot),
  report = (line: string) => console.error(line),
}: Pick<StopArgs, 'root' | 'project' | 'teardownBrowser' | 'report'>): Promise<StopResult> {
  const kept = 'Only the owned Chrome stops; the workspace server and devices keep running.';
  const port = (project === undefined ? getProject(root) : project)?.metroPort ?? null;
  const outcomes: StopOutcomes = {
    supervisor: { status: 'skipped', reason: kept },
    collectors: { status: 'skipped', entries: [] },
    metro: { status: 'skipped', reason: kept },
    device: { ios: null, android: null },
    port: port === null ? { status: 'none', port } : { status: 'kept', port, reason: kept },
    metroTunnel: { status: 'none' },
    releasedLeases: [],
  };
  outcomes.device.web = await closeBrowser(root, teardownBrowser, report);
  if (!outcomes.device.web)
    return {
      ok: true,
      outcomes,
      summary: `Stopped: no owned Chrome was running (${root})`,
    };
  const ok = outcomes.device.web.status === 'shut-down';
  return { ok, outcomes, summary: summarize(root, outcomes, ok) };
}

async function stopWorkspaceHostedNative(
  root: string,
  slot: string | undefined,
  report: (line: string) => void,
  failed: () => void,
  operation: StimContext | undefined,
): Promise<{ devices: Record<string, DeviceOutcomeEntry>; failed: boolean }> {
  const signal = operation?.signal;
  const devices: Record<string, DeviceOutcomeEntry> = {};
  let anyFailed = false;
  for (const platform of ['ios', 'android'] as const) {
    for (const [name, record] of Object.entries(hostedNativeRecords(readWorkspaceState(root), platform))) {
      if (slot !== undefined && name !== slot) continue;
      const placement = parseHostedNativePlacement(record, platform);
      const label = placement
        ? `${placement.device ? ('udid' in placement.device ? placement.device.name : hostedAndroidDeviceName(placement.device)) : `${platform} device`} on ${placement.machine}`
        : `hosted ${platform === 'ios' ? 'iOS simulator' : 'Android emulator'} for slot ${name}`;
      try {
        await (
          platform === 'ios'
            ? (await import('../device-host/hosted-ios.ts')).stopHostedIos
            : (await import('../device-host/hosted-android.ts')).stopHostedAndroid
        )(root, name, signal);
        devices[`${platform}:host:${name}`] = { status: 'shut-down', label };
        report(chalk.dim(phaseLine('device', `stopped ${label}`)));
      } catch (error) {
        signal?.throwIfAborted();
        const reason = (error as Error).message;
        devices[`${platform}:host:${name}`] = {
          status: 'failed',
          label,
          reason,
        };
        report(chalk.red(phaseLine('device', reason)));
        failed();
        anyFailed = true;
      }
    }
  }
  return { devices, failed: anyFailed };
}

async function stopWorkspaceMacos(
  root: string,
  failed: (reason: string) => void,
  enabled: boolean | undefined,
): Promise<StopOutcomes['macos']> {
  if (enabled === false || !macosAppPresent(root)) return undefined;
  try {
    return (await stopMacosApp(root)) ? { status: 'stopped' } : undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failed(reason);
    return { status: 'failed', reason };
  }
}

async function stopWorkspaceWindows(
  root: string,
  failed: (reason: string) => void,
  enabled: boolean | undefined,
): Promise<StopOutcomes['windows']> {
  if (enabled === false || !windowsAppPresent(root)) return undefined;
  try {
    return (await stopWindowsApp(root)) ? { status: 'stopped' } : undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failed(reason);
    return { status: 'failed', reason };
  }
}

async function stopWorkspaceLinux(
  root: string,
  failed: (reason: string) => void,
  enabled: boolean | undefined,
): Promise<StopOutcomes['linux']> {
  if (enabled === false || !linuxAppPresent(root)) return undefined;
  try {
    return (await stopLinuxApp(root)) ? { status: 'stopped' } : undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failed(reason);
    return { status: 'failed', reason };
  }
}

async function stopWorkspaceApkSim(
  root: string,
  proj: ProjectRecord | null | undefined,
  hostedSlot: string | undefined,
  report: (line: string) => void,
  operation?: StimContext,
) {
  if (proj?.apksim && (!hostedSlot || hostedSlot === 'default')) {
    try {
      if (!(await teardownApkSim(root, false, operation))) return undefined;
      report(phaseLine('device', 'APKSim stopped'));
      return { status: 'shut-down', label: 'APKSim ' + proj.apksim.name };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      report(phaseLine('device', reason));
      return { status: 'failed', reason };
    }
  }
  return undefined;
}

async function stopWorkspace({
  root,
  operation,
  project = undefined,
  state = undefined,
  collectors = undefined,
  signalCollector = (pid: number) => signalProcessTreeAsync(pid),
  verifyCollector = verifyCollectorOwnership,
  stopStream,
  clearCollectors = (projectRoot, expected) =>
    withWorkspaceStateLockAsync(projectRoot, () => clearCollectorState(projectRoot, expected)),
  isAlive = pidExists,
  killGroup = killMetroTreeAsync,
  signalServer = (pid: number, group: boolean) => signalProcessTreeAsync(pid, 'SIGTERM', { group }),
  inspectIdentity = inspectProcessIdentity,
  waitForDeath = undefined,
  waitMs = DEFAULT_WAIT_MS,
  resolveMetro = (port: number, projectRoot: string) =>
    resolveProjectMetro(port, projectRoot, {
      probe: (candidatePort) => devServerAnswers(candidatePort, recordedDevServerProbe(projectRoot), operation?.signal),
      pidsOf: listeningPidsAsync,
      cwdOf: async (pid) => (await processCwds([pid])).get(pid) ?? null,
    }),
  teardownIos = teardownOwnedIosSim,
  deferIosShutdown,
  teardownAvd = teardownOwnedAvd,
  teardownBrowser = (projectRoot: string) => teardownOwnedBrowser(projectRoot),
  stopMacos,
  hostedSlot,
  remoteDevice = undefined,
  teardownRemoteSession = (projectRoot: string, id: string) => defaultTeardownRemoteSession(projectRoot, id, operation),
  metroTunnel = undefined,
  stopMetroTunnel = (projectRoot, record, signal) => stopTunnelThroughStimd(projectRoot, record, signal),
  releaseLeases = releaseWorkspaceLeasesAsync,
  freePort = defaultFreePort,
  clearRegistration = (projectRoot, expected) => defaultClearRegistration(projectRoot, expected, report),
  clearState = (projectRoot, expected) =>
    withWorkspaceStateLockAsync(projectRoot, () => clearSupervisorState(projectRoot, expected)),
  report = (line: string) => console.error(line),
  requester,
}: {
  root: string;
  operation?: StimContext;
  project?: ProjectRecord | null;
  state?: SupervisorStateRecord | null;
  collectors?: CollectorStateMap | null;
  signalCollector?: (pid: number) => unknown;
  verifyCollector?: typeof verifyCollectorOwnership;
  stopStream?: typeof stopDeviceLogStream;
  clearCollectors?: (root: string, expected?: CollectorStateMap | null) => boolean | void | Promise<boolean | void>;
  isAlive?: (pid: number) => boolean;
  killGroup?: typeof killMetroTree | typeof killMetroTreeAsync;
  signalServer?: (pid: number, group: boolean) => boolean | Promise<boolean>;
  inspectIdentity?: typeof inspectProcessIdentity;
  waitForDeath?: ((pid: number) => Promise<boolean>) | undefined;
  waitMs?: number;
  resolveMetro?: (port: number, root: string) => Promise<MetroResolution>;
  teardownIos?: (udid: string, opts: IosTeardownOptions) => Promise<TeardownResult>;
  /** When the owned simulator may stay booted until, or null to shut it down now; absent shuts it down. */
  deferIosShutdown?: () => Promise<string | null>;
  teardownAvd?: (avdName: string, opts: { del?: boolean; workspace?: string }) => Promise<TeardownResult>;
  stopMacos?: boolean;
  hostedSlot?: string;
  teardownBrowser?: ((root: string) => Promise<TeardownResult>) | null;
  remoteDevice?: RemoteDeviceRecord | null;
  metroTunnel?: ReturnType<typeof readMetroTunnel> | undefined;
  stopMetroTunnel?: (root: string, record: ManagedTunnelRecord | null, signal?: AbortSignal) => Promise<TunnelStop>;
  releaseLeases?: (root: string) => ReleasedLease[] | Promise<ReleasedLease[]>;
  teardownRemoteSession?: (
    root: string,
    sessionId: string,
  ) =>
    | { status: 'torn-down' | 'failed'; reason?: string }
    | Promise<{ status: 'torn-down' | 'failed'; reason?: string }>;
  /** Frees the port reservation; false when it changed, or the reason it stays reserved. */
  freePort?: (root: string, port: number) => boolean | string | void | Promise<boolean | string | void>;
  clearRegistration?: (root: string, expected?: ProcessRecord | null) => Promise<RegistrationCleanup>;
  clearState?: (root: string, expected?: ProcessRecord | null) => boolean | void | Promise<boolean | void>;
  report?: (line: string) => void;
  requester?: StopRequester;
}): Promise<StopResult> {
  const proj = project === undefined ? getProject(root) : project;
  const sup = state === undefined ? readSupervisorState(root) : state;
  const collectorRecords = collectors === undefined ? readCollectorState(root) : collectors;
  const reservedPort = typeof proj?.metroPort === 'number' ? proj.metroPort : null;
  const waiter =
    waitForDeath ?? ((pid: number, processToken?: string) => waitForTreeExit({ pid, processToken }, waitMs));

  const outcomes: StopOutcomes = {
    supervisor: { status: 'none' },
    collectors: { status: 'none', entries: [] },
    metro: { status: 'none' },
    device: { ios: null, android: null },
    port: { status: 'none', port: reservedPort },
    metroTunnel: { status: 'none' },
    releasedLeases: [],
  };
  let ok = true;
  let stillHolding: string | null | undefined = null;
  let keepPort: string | null = null;

  debugLog.log('stop.phase.start', { phase: 'supervisor' });
  const target = resolveSupervisorTarget({
    state: sup,
    record: proj?.supervisor ?? null,
    reservedPort,
    isAlive,
    inspectIdentity,
  });
  let phoneReversesRemoved = false;
  const releasePhoneReverses = async () => {
    if (phoneReversesRemoved) return;
    phoneReversesRemoved = true;
    try {
      await removePhoneReverses(root, { slot: hostedSlot, operation });
    } catch (error) {
      operation?.signal.throwIfAborted();
      report(
        chalk.yellow(
          phaseLine(
            'device',
            `could not remove the adb reverse from the phone: ${error instanceof Error ? error.message : error}`,
          ),
        ),
      );
    }
  };
  const releaseReverses = async () => {
    await removeOwnedEmulatorReverses(
      proj,
      [reservedPort ?? [], reversePorts(readWorkspaceState(root))].flat(),
      operation,
    );
    await releasePhoneReverses();
  };
  if (target.status === 'none') {
    report(chalk.dim(phaseLine('stop', 'no supervisor recorded')));
  } else if (target.status === 'stale') {
    logVanishedSupervisor(root, sup);
    outcomes.supervisor = {
      status: 'already-stopped',
      pid: target.pid,
      reason: `recorded pid ${target.pid} is not running`,
    };
    report(chalk.dim(phaseLine('stop', `supervisor pid ${target.pid} is already gone (stale record)`)));
  } else if (target.status === 'unverified') {
    outcomes.supervisor = {
      status: 'unverified',
      pid: target.pid,
      reason: target.reason,
    };
    report(chalk.yellow(phaseLine('stop', `refusing to signal supervisor pid ${target.pid}: ${target.reason}`)));
    ok = false;
    stillHolding = `supervisor pid ${target.pid} could not be verified`;
  } else {
    outcomes.supervisor = await stopSupervisor(target, {
      root,
      killGroup,
      waiter,
      report,
      releaseReverses,
      requester,
      operation,
    });
    if (outcomes.supervisor.status !== 'stopped') {
      ok = false;
      stillHolding = outcomes.supervisor.reason;
    }
  }

  debugLog.log('stop.phase.end', {
    phase: 'supervisor',
    status: outcomes.supervisor.status,
  });
  debugLog.log('stop.phase.start', { phase: 'collectors' });
  outcomes.collectors = await reapCollectors(root, collectorRecords, {
    isAlive,
    signal: signalCollector,
    report,
    verify: verifyCollector,
    stopStream,
    operation,
    waiter,
  });
  const unverifiedCollectors = outcomes.collectors.entries.filter((e) => e.status === 'unverified');
  if (unverifiedCollectors.length) {
    report(
      chalk.dim(
        phaseLine(
          'stop',
          `keeping the collector records; ${plural(unverifiedCollectors.length, 'identity')} could not be verified`,
        ),
      ),
    );
    ok = false;
    stillHolding ??= 'collector process identity could not be verified';
  } else if (outcomes.collectors.entries.some((entry) => entry.status === 'failed')) {
    ok = false;
    stillHolding ??= 'a collector could not be stopped';
  } else if (outcomes.collectors.entries.length) {
    debugLog.log('stop.phase.start', { phase: 'clear-collectors' });
    const cleared = await clearCollectors(root, collectorRecords);
    debugLog.log('stop.phase.end', { phase: 'clear-collectors', cleared });
    if (cleared === false) {
      ok = false;
      stillHolding ??= 'a replacement collector appeared during cleanup';
    }
  }
  debugLog.log('stop.phase.end', {
    phase: 'collectors',
    status: outcomes.collectors.status,
  });

  const supervisorHandled =
    outcomes.supervisor.status === 'stopped' ||
    outcomes.supervisor.status === 'timeout' ||
    outcomes.supervisor.status === 'unverified' ||
    outcomes.supervisor.status === 'failed';
  if (supervisorHandled) {
    outcomes.metro = {
      status: 'skipped',
      reason: 'the supervisor owns the dev server on this port',
    };
  } else if (reservedPort === null) {
    report(chalk.dim(phaseLine('metro', 'no port reserved')));
    await releaseReverses();
  } else {
    const metro = await stopMetro(reservedPort, root, {
      server: sup,
      supervisorGone: target.status === 'stale',
      signalServer,
      inspectIdentity,
      waiter,
      resolveMetro,
      report,
      releaseReverses,
    });
    outcomes.metro = metro.outcome;
    keepPort = metro.keepPort;
    if (outcomes.metro.status === 'refused' || outcomes.metro.status === 'failed') {
      ok = false;
      stillHolding = outcomes.metro.reason;
    }
  }

  const releaseStoppedSupervisor = async () => {
    const stateCleared = await clearState(root, sup);
    const registrationCleared = await clearRegistration(root, proj?.supervisor ?? null);
    if (typeof registrationCleared === 'object') {
      ok = false;
      outcomes.port = {
        status: 'kept',
        port: reservedPort,
        reason: registrationCleared.error,
      };
      return;
    }
    if (stateCleared === false || registrationCleared === false) {
      ok = false;
      outcomes.port = {
        status: 'kept',
        port: reservedPort,
        reason: 'a replacement supervisor appeared during cleanup',
      };
      return;
    }
    if (reservedPort !== null) {
      if (keepPort) {
        outcomes.port = {
          status: 'kept',
          port: reservedPort,
          reason: keepPort,
        };
        report(chalk.dim(phaseLine('port', `keeping reservation ${reservedPort} -- ${keepPort}`)));
        return;
      }
      const freed = await freePort(root, reservedPort);
      if (typeof freed === 'string') {
        outcomes.port = { status: 'kept', port: reservedPort, reason: freed };
        report(chalk.dim(phaseLine('port', `keeping reservation ${reservedPort} -- ${freed}`)));
        return;
      }
      if (freed === false) {
        ok = false;
        outcomes.port = {
          status: 'kept',
          port: reservedPort,
          reason: 'the port reservation changed during cleanup',
        };
        return;
      }
      outcomes.port = { status: 'freed', port: reservedPort };
      report(chalk.dim(phaseLine('port', `released ${reservedPort}`)));
    }
  };

  if (stillHolding) {
    report(chalk.dim(phaseLine('device', 'left alone (something is still running)')));
  } else {
    outcomes.device = await shutDownDevices(proj, root, {
      teardownIos,
      deferIosShutdown,
      teardownAvd,
      report,
    });
    if (Object.values(outcomes.device).some((device) => device?.status === 'failed')) ok = false;
  }

  outcomes.device.web = await closeBrowser(root, teardownBrowser, report);
  if (outcomes.device.web && outcomes.device.web.status !== 'shut-down') ok = false;
  outcomes.device.apksim = await stopWorkspaceApkSim(root, proj, hostedSlot, report, operation);
  if (outcomes.device.apksim?.status === 'failed') ok = false;
  outcomes.macos = await stopWorkspaceMacos(
    root,
    (reason) => {
      ok = false;
      report(reason);
    },
    stopMacos,
  );
  outcomes.windows = await stopWorkspaceWindows(
    root,
    (reason) => {
      ok = false;
      report(reason);
    },
    stopMacos,
  );
  outcomes.linux = await stopWorkspaceLinux(
    root,
    (reason) => {
      ok = false;
      report(reason);
    },
    stopMacos,
  );

  const hosted = await stopWorkspaceHostedNative(
    root,
    hostedSlot,
    report,
    () => {
      ok = false;
    },
    operation,
  );
  Object.assign(outcomes.device, hosted.devices);
  await updateWorkspaceStateAsync(root, (workspace) => {
    const slots = isJsonObject(workspace.deviceSlots) ? workspace.deviceSlots : {};
    for (const name of ['default', ...Object.keys(slots)]) {
      if (hostedSlot !== undefined && name !== hostedSlot) continue;
      const records = name === 'default' ? workspace : slots[name];
      if (!isJsonObject(records)) continue;
      for (const platform of ['ios', 'android'] as const) {
        const hostOutcome = outcomes.device[`${platform}:host:${name}`];
        if (hostOutcome?.status === 'failed' || (stillHolding && hostOutcome?.status !== 'shut-down')) continue;
        if (
          outcomes.device[name === 'default' || hostedSlot !== undefined ? platform : `${platform}:${name}`]?.status ===
          'failed'
        )
          continue;
        if (isJsonObject(records[platform])) delete records[platform].devicePlacement;
      }
    }
    return workspace;
  });
  const remote = remoteDevice === undefined ? readRemoteSession(root) : remoteDevice;
  const sessionId = typeof remote?.sessionId === 'string' ? remote.sessionId : null;
  if (sessionId) {
    outcomes.device.remote = await endRemoteSession(root, sessionId, {
      teardownRemoteSession,
      report,
    });
    if (!remoteEnded(outcomes.device.remote)) ok = false;
  }

  const tunnel = metroTunnel === undefined ? readMetroTunnel(root) : metroTunnel;
  let tunnelHolding: string | null = null;
  const heldTunnel = heldManagedTunnel(root, tunnel);
  if (heldTunnel) {
    const result = await stopMetroTunnel(root, heldTunnel.record, operation?.signal);
    const reason = tunnelStopReason(result);
    outcomes.metroTunnel = {
      status: result.status,
      provider: heldTunnel.provider,
      reason,
    };
    if (result.status === 'failed') {
      ok = false;
      tunnelHolding = reason ?? `could not stop the ${heldTunnel.provider} tunnel`;
      if (!stillHolding) stillHolding = tunnelHolding;
      report(chalk.red(phaseLine('lan', tunnelHolding)));
    } else {
      report(chalk.dim(phaseLine('lan', tunnelStoppedLine(result, heldTunnel.provider))));
    }
  } else if (tunnel?.kind === 'expo') {
    outcomes.metroTunnel = { status: 'not-managed' };
  }

  outcomes.releasedLeases = await releaseLeases(root);
  for (const lease of outcomes.releasedLeases) {
    report(chalk.dim(phaseLine('lease', releasedLeaseFact(lease))));
  }

  if (stillHolding) {
    outcomes.port = {
      status: 'kept',
      port: reservedPort,
      reason: stillHolding,
    };
    report(chalk.yellow(phaseLine('port', `keeping reservation ${reservedPort ?? '(none)'} -- ${stillHolding}`)));
    const serverIsDown =
      ['none', 'already-stopped', 'stopped'].includes(outcomes.supervisor.status) &&
      !['refused', 'failed'].includes(outcomes.metro.status);
    if (tunnelHolding && serverIsDown) {
      await clearState(root, sup);
      await clearRegistration(root, proj?.supervisor ?? null);
    }
  } else {
    await releaseStoppedSupervisor();
  }

  return { ok, outcomes, summary: summarize(root, outcomes, ok) };
}

function heldManagedTunnel(root: string, tunnel: ReturnType<typeof readMetroTunnel> | undefined) {
  return tunnel?.kind === 'managed' ? { provider: tunnel.provider, record: tunnel } : workspaceManagedTunnel(root);
}

function tunnelStopReason(result: TunnelStop): string | undefined {
  return result.status === 'failed' ? result.reason : undefined;
}

function tunnelStoppedLine(result: TunnelStop, provider: string): string {
  return result.status === 'missing' ? 'tunnel already gone' : `stopped the ${provider} tunnel`;
}

async function reapCollectors(
  root: string,
  collectors: CollectorStateMap | null | undefined,
  {
    isAlive,
    signal,
    report,
    verify = verifyCollectorOwnership,
    stopStream = stopDeviceLogStream,
    operation,
    waiter,
  }: {
    isAlive: (pid: number) => boolean;
    signal: (pid: number) => unknown;
    report: (line: string) => void;
    verify?: typeof verifyCollectorOwnership;
    stopStream?: typeof stopDeviceLogStream;
    operation?: StimContext;
    waiter: (pid: number, processToken?: string) => Promise<boolean>;
  },
): Promise<CollectorsOutcome> {
  const targets = resolveCollectorTargets({
    root,
    collectors,
    isAlive,
    verify,
  });
  const entries: CollectorEntry[] = [];
  for (const target of targets) {
    if (target.status === 'stream') {
      const parsed = parseDeviceSlotKey(target.platform);
      if (!parsed || !target.streamId) {
        entries.push({
          platform: target.platform,
          pid: null,
          status: 'unverified',
          reason: 'the stream identity is invalid',
        });
        continue;
      }
      const result = await stopStream(root, parsed.platform, parsed.slot, target.streamId, operation);
      if ('error' in result) {
        entries.push({
          platform: target.platform,
          pid: null,
          status: 'failed',
          reason: result.error,
          ...(result.code ? { code: result.code } : {}),
          ...(result.remedy ? { remedy: result.remedy } : {}),
        });
        report(
          chalk.yellow(
            phaseLine(
              'stop',
              `could not stop the ${target.platform} log stream: ${result.code ? `${result.code}: ` : ''}${result.error}`,
            ),
          ),
        );
        if (result.remedy) report(chalk.dim(phaseLine('remedy', result.remedy)));
      } else {
        entries.push({
          platform: target.platform,
          pid: null,
          status: result.stopped ? 'stopped' : 'already-stopped',
        });
      }
      continue;
    }
    if (target.status === 'invalid') {
      entries.push({
        platform: target.platform,
        pid: target.pid,
        status: 'invalid',
      });
      report(chalk.dim(phaseLine('stop', `ignoring an unusable ${target.platform} collector record`)));
      continue;
    }
    if (target.status === 'stale') {
      entries.push({
        platform: target.platform,
        pid: target.pid,
        status: 'already-stopped',
      });
      report(chalk.dim(phaseLine('stop', `collector ${target.platform} pid ${target.pid} is already gone`)));
      continue;
    }
    if (target.status === 'unverified') {
      entries.push({
        platform: target.platform,
        pid: target.pid,
        status: 'unverified',
        reason: target.reason,
      });
      report(
        chalk.yellow(
          phaseLine('stop', `refusing to signal collector ${target.platform} pid ${target.pid}: ${target.reason}`),
        ),
      );
      continue;
    }
    try {
      const ownership = verify({
        pid: target.pid as number,
        platform: target.platform,
        root,
        isAlive,
        expected: collectors?.[target.platform],
      });
      if (ownership.status !== 'ours') {
        entries.push({
          platform: target.platform,
          pid: target.pid,
          status: ownership.status === 'gone' ? 'already-stopped' : 'unverified',
          ...(ownership.status === 'unverified' ? { reason: ownership.reason } : {}),
        });
        continue;
      }
      await signal(target.pid as number);
      if (!(await waiter(target.pid as number, collectors?.[target.platform]?.processToken as string | undefined))) {
        entries.push({
          platform: target.platform,
          pid: target.pid,
          status: 'failed',
          reason: 'collector exit could not be confirmed',
        });
        continue;
      }
      entries.push({
        platform: target.platform,
        pid: target.pid,
        status: 'stopped',
      });
      report(chalk.green(phaseLine('stop', `collector ${target.platform} pid ${target.pid}`)));
    } catch (error) {
      const gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
      entries.push({
        platform: target.platform,
        pid: target.pid,
        status: gone ? 'already-stopped' : 'failed',
      });
      report(
        chalk.dim(
          phaseLine(
            'stop',
            gone
              ? `collector ${target.platform} pid ${target.pid} exited before it could be signalled`
              : `could not signal collector ${target.platform} pid ${target.pid}`,
          ),
        ),
      );
    }
  }
  if (entries.length === 0) {
    report(chalk.dim(phaseLine('stop', 'no collectors recorded')));
    return { status: 'none', entries };
  }
  return { status: 'stopped', entries };
}

async function stopSupervisor(
  target: SupervisorTarget,
  {
    root,
    killGroup,
    waiter,
    report,
    releaseReverses,
    requester,
    operation,
  }: {
    root: string;
    killGroup: typeof killMetroTree | typeof killMetroTreeAsync;
    waiter: (pid: number, processToken?: string) => Promise<boolean>;
    report: (line: string) => void;
    releaseReverses: () => Promise<void>;
    requester: StopRequester | undefined;
    operation?: StimContext;
  },
): Promise<SupervisorOutcome> {
  await releaseReverses();
  report(chalk.dim(phaseLine('stop', `stopping dev server pid ${target.pid} and its process group`)));
  try {
    await withWorkspaceStateLockAsync(root, () =>
      requestDevServerStop(root, target.processToken, requester ?? { by: 'stim stop' }),
    );
  } catch {}
  let stopped: MetroTreeStop;
  try {
    stopped = await stopMetroTree(
      root,
      target.pid,
      target.processToken,
      () => killGroup(target.pid, target.processToken),
      operation?.signal,
    );
  } catch (e) {
    stopped = {
      stopped: false,
      reason: `could not signal dev server pid ${target.pid}: ${String((e as Error)?.message || e)}`,
      remedy: `Inspect it with \`ps -p ${target.pid}\`.`,
    };
  }
  if (!stopped.stopped) {
    try {
      await withWorkspaceStateLockAsync(root, () => withdrawDevServerStopRequest(root, target.processToken));
    } catch {}
    report(chalk.red(phaseLine('stop', stopped.reason)));
    report(chalk.dim(phaseLine('', stopped.remedy)));
    return {
      status: 'failed',
      pid: target.pid,
      port: target.port ?? null,
      reason: stopped.reason,
    };
  }
  const died = await waiter(target.pid as number, target.processToken);
  if (died) {
    report(chalk.green(phaseLine('stop', `supervisor pid ${target.pid}`)));
    return {
      status: 'stopped',
      pid: target.pid,
      port: target.port ?? null,
      mode: target.mode ?? null,
    };
  }
  const reason = `dev server pid ${target.pid} or a process in its group did not exit within ${Math.round(DEFAULT_WAIT_MS / 1000)}s of SIGTERM`;
  report(chalk.red(phaseLine('stop', reason)));
  report(
    chalk.dim(
      phaseLine(
        '',
        `inspect it with \`pgrep -g ${target.pid}\`, or signal it yourself: kill -9 -${target.pid}; then run stim stop again`,
      ),
    ),
  );
  return {
    status: 'timeout',
    pid: target.pid,
    port: target.port ?? null,
    reason,
  };
}

async function stopMetro(
  port: number,
  root: string,
  {
    server,
    supervisorGone,
    signalServer,
    inspectIdentity,
    waiter,
    resolveMetro,
    report,
    releaseReverses,
  }: {
    server: SupervisorStateRecord | null;
    supervisorGone: boolean;
    signalServer: (pid: number, group: boolean) => boolean | Promise<boolean>;
    inspectIdentity: typeof inspectProcessIdentity;
    waiter: (pid: number, processToken?: string) => Promise<boolean>;
    resolveMetro: (port: number, root: string) => Promise<MetroResolution>;
    report: (line: string) => void;
    releaseReverses: () => Promise<void>;
  },
): Promise<{ outcome: MetroOutcome; keepPort: string | null }> {
  const serverPid = numberOrNull(server?.serverPid);
  const serverProcessToken = server?.serverProcessToken;
  const serverRecord = { pid: serverPid, processToken: serverProcessToken };
  const identity =
    supervisorGone && serverPid && typeof serverProcessToken === 'string' ? inspectIdentity(serverRecord) : null;
  if (identity === 'unknown') {
    const reason = `the identity of dev server pid ${serverPid} left by the supervisor could not be verified`;
    report(chalk.yellow(phaseLine('metro', `refusing to signal it: ${reason}`)));
    return {
      outcome: { status: 'refused', port, pid: serverPid, reason },
      keepPort: null,
    };
  }
  if (identity === 'same') {
    report(chalk.dim(phaseLine('metro', `sending SIGTERM to dev server pid ${serverPid} left by the supervisor`)));
    await releaseReverses();
    let signalled = false;
    try {
      signalled = await signalServer(serverPid as number, server?.mode === MODE_COMMAND);
    } catch {}
    const exited = signalled
      ? await waiter(serverPid as number, serverProcessToken as string)
      : ['gone', 'different'].includes(inspectIdentity(serverRecord));
    if (exited) {
      report(chalk.green(phaseLine('metro', `dev server pid ${serverPid}`)));
      return {
        outcome: { status: 'stopped', port, pid: serverPid },
        keepPort: null,
      };
    }
    const reason = `dev server pid ${serverPid} left by the supervisor did not exit`;
    report(chalk.red(phaseLine('metro', reason)));
    return {
      outcome: { status: 'failed', port, pid: serverPid, reason },
      keepPort: null,
    };
  }
  const resolution = await resolveMetro(port, root);
  if (resolution.missing) {
    await releaseReverses();
    report(chalk.dim(phaseLine('metro', `nothing listening on port ${port}`)));
    return { outcome: { status: 'missing', port }, keepPort: null };
  }
  const reason =
    resolution.notOurs || 'no recorded Stim supervisor owns this server; stop it with the tool that started it';
  report(chalk.yellow(phaseLine('metro', `leaving port ${port} alone: ${reason}`)));
  return {
    outcome: { status: 'not-managed', port, reason },
    keepPort: resolution.metro ? `a dev server from this project still answers on port ${port}` : null,
  };
}

const OCCUPANCY_HINT = 'often a UI-test runner or device tool still attached';

function occupiedSkipReason(reason: string, holders: string[] | null | undefined): string {
  const named = (holders || []).filter(Boolean);
  return named.length ? `${reason} -- held by UI-test runner ${named.join(', ')}` : `${reason} -- ${OCCUPANCY_HINT}`;
}

async function removeOwnedEmulatorReverses(
  project: ProjectRecord | null | undefined,
  hostPorts: readonly number[],
  operation: StimContext | undefined,
): Promise<void> {
  if (hostPorts.length === 0) return;
  for (const { platforms } of projectDeviceSlots(project)) {
    const android = platforms.android;
    if (android?.owned && android.avdName && android.consolePort) {
      await removeOwnedEmulatorMetroReverses(android.avdName, `emulator-${android.consolePort}`, hostPorts, operation);
    }
  }
}

async function shutDownDevices(
  project: ProjectRecord | null | undefined,
  workspace: string,
  {
    teardownIos,
    deferIosShutdown,
    teardownAvd,
    report,
  }: {
    teardownIos: (udid: string, opts: IosTeardownOptions) => Promise<TeardownResult>;
    deferIosShutdown?: () => Promise<string | null>;
    teardownAvd: (avdName: string, opts: { del?: boolean; workspace?: string }) => Promise<TeardownResult>;
    report: (line: string) => void;
  },
): Promise<DeviceOutcome> {
  const device: DeviceOutcome = { ios: null, android: null };
  let deferral: Promise<string | null> | undefined;
  const entries: Array<{
    key: string;
    kind: 'ios' | 'android';
    label: string;
    result: Promise<TeardownResult> | null;
  }> = [];

  for (const { slot, platforms } of projectDeviceSlots(project)) {
    const iosKey = slot === 'default' ? 'ios' : `ios:${slot}`;
    const androidKey = slot === 'default' ? 'android' : `android:${slot}`;
    const ios = platforms.ios;
    const iosUdid = ios?.deviceUdid as string | undefined;
    const iosName = ios?.deviceName as string | undefined;
    if (iosUdid) {
      let result: Promise<TeardownResult> | null = null;
      if (ios?.owned) {
        debugLog.log('stop.device.start', {
          platform: 'ios',
          slot,
          deviceId: iosUdid,
        });
        const appId = typeof project?.bundleId === 'string' ? project.bundleId : null;
        const shutDown = (until: string | null) =>
          teardownIos(iosUdid, {
            del: false,
            label: iosName,
            workspace,
            ...(until ? { deferShutdown: { until, slot, appId } } : {}),
          });
        result = (deferIosShutdown ? (deferral ??= deferIosShutdown()).then(shutDown) : shutDown(null)).then(
          async (outcome) => {
            if ((outcome.status === 'torn-down' || outcome.status === 'missing') && !outcome.deferredUntil)
              await clearDeferredShutdown(workspace, slot).catch(() => {});
            debugLog.log('stop.device.end', {
              platform: 'ios',
              slot,
              deviceId: iosUdid,
              status: outcome.status,
              ...(outcome.deferredUntil ? { deferredUntil: outcome.deferredUntil } : {}),
            });
            return outcome;
          },
        );
      }
      entries.push({ key: iosKey, kind: 'ios', label: iosUdid, result });
    }

    const android = platforms.android;
    if (android?.avdName) {
      const avdName = android.avdName;
      let result: Promise<TeardownResult> | null = null;
      if (android.owned) {
        debugLog.log('stop.device.start', {
          platform: 'android',
          slot,
          deviceId: avdName,
        });
        result = teardownAvd(avdName, { del: false, workspace }).then((outcome) => {
          debugLog.log('stop.device.end', {
            platform: 'android',
            slot,
            deviceId: avdName,
            status: outcome.status,
          });
          return outcome;
        });
      }
      entries.push({
        key: androidKey,
        kind: 'android',
        label: avdName,
        result,
      });
    }
  }

  const settled = await Promise.allSettled(entries.map((entry) => entry.result));
  entries.forEach(({ key, kind, label }, index) => {
    const outcome = settled[index];
    if (outcome?.status === 'rejected') return;
    if (!outcome?.value) {
      device[key] = {
        status: 'skipped',
        kind: 'not-owned',
        label,
        reason: 'Stim does not own this device',
      };
      report(chalk.dim(phaseLine('device', `${label} is not Stim-owned, leaving it running`)));
      return;
    }
    device[key] = reportDevice(label, outcome.value, report, kind);
  });
  const rejected = settled.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
  const cleanup = rejected.filter((reason) => reason instanceof WorkspaceProcessCleanupError);
  if (cleanup.length > 1) {
    throw Object.assign(
      new WorkspaceProcessCleanupError(
        [...new Set(cleanup.flatMap((error) => error.claims))],
        cleanup.map((error) => error.message).join(' '),
        'Verify the device operations and their descendants have stopped.',
      ),
      { reportCleanup: true },
    );
  }
  if (rejected.length > 0) throw cleanup[0] ?? rejected[0];
  return device;
}

function deviceShutdownRemedy(kind: 'ios' | 'android', label: string): string {
  return kind === 'ios'
    ? `check it with \`xcrun simctl list devices\`, then \`xcrun simctl shutdown ${label}\` yourself -- if it will not respond, \`stim gc\` reclaims it`
    : `check it with \`adb devices\`, then \`adb -s <serial> emu kill\` yourself -- if it will not respond, \`stim gc\` reclaims it`;
}

function reportDevice(
  label: string,
  r: TeardownResult,
  report: (line: string) => void,
  kind: 'ios' | 'android',
): DeviceOutcomeEntry {
  if (r.status === 'torn-down' && r.deferredUntil) {
    const minutes = Math.max(1, Math.ceil((Date.parse(r.deferredUntil) - Date.now()) / 60_000));
    report(
      chalk.green(
        phaseLine(
          'device',
          `${r.label ?? label} stays booted for ${plural(minutes, 'minute')} so the next run skips its boot; the stim-daemon shuts it down then, or sooner under memory pressure`,
        ),
      ),
    );
    report(chalk.dim(phaseLine('', 'to shut it down now, run `STIM_POOL_BOOTED_GRACE_MINUTES=0 stim stop`')));
    return {
      status: 'kept-booted',
      label: r.label ?? label,
      until: r.deferredUntil,
    };
  }
  if (r.status === 'torn-down') {
    report(chalk.green(phaseLine('device', `shut down ${r.label ?? label}`)));
    return { status: 'shut-down', label: r.label ?? label };
  }
  if (r.status === 'missing') {
    report(chalk.dim(phaseLine('device', `${label} is already gone`)));
    return { status: 'missing', label };
  }
  if (r.status === 'skipped') {
    const reason = r.kind === 'occupied' ? occupiedSkipReason(r.reason as string, r.holders) : r.reason;
    report(chalk.yellow(phaseLine('device', `skipped ${label}: ${reason}`)));
    return { status: 'skipped', kind: r.kind ?? null, label, reason };
  }
  const remedy = deviceShutdownRemedy(kind, r.label ?? label);
  report(chalk.red(phaseLine('device', `failed to shut down ${r.label ?? label}: ${r.reason}`)));
  report(chalk.dim(phaseLine('', remedy)));
  return {
    status: 'failed',
    label: r.label ?? label,
    reason: r.reason,
    remedy,
  };
}

async function closeBrowser(
  root: string,
  teardownBrowser: ((root: string) => Promise<TeardownResult>) | null,
  report: (line: string) => void,
): Promise<DeviceOutcomeEntry | null> {
  if (!teardownBrowser) return null;
  const r = await teardownBrowser(root);
  if (r.status === 'missing') return null;
  if (r.status === 'torn-down') {
    report(chalk.green(phaseLine('device', `closed ${r.label}; its profile is kept`)));
    return { status: 'shut-down', label: 'Chrome' };
  }
  const remedy = 'run `stim status`, then `stim guide errors teardown`';
  report(chalk.red(phaseLine('device', `did not close the owned Chrome: ${r.reason}`)));
  report(chalk.dim(phaseLine('', remedy)));
  return {
    status: r.status,
    kind: r.kind ?? null,
    label: 'Chrome',
    reason: r.reason,
    remedy,
  };
}

function summarize(root: string, outcomes: StopOutcomes, ok: boolean): string {
  const parts: string[] = [];
  if (outcomes.macos?.status === 'stopped') parts.push('macOS app stopped');
  if (outcomes.macos?.status === 'failed') parts.push('macOS app could not be stopped');
  if (outcomes.windows?.status === 'stopped') parts.push('Windows app stopped');
  if (outcomes.windows?.status === 'failed') parts.push('Windows app could not be stopped');
  if (outcomes.linux?.status === 'stopped') parts.push('Linux app stopped');
  if (outcomes.linux?.status === 'failed') parts.push('Linux app could not be stopped');
  if (outcomes.supervisor.status === 'stopped') parts.push(`supervisor pid ${outcomes.supervisor.pid} stopped`);
  if (outcomes.supervisor.status === 'already-stopped') parts.push('supervisor already stopped');
  if (outcomes.supervisor.status === 'timeout') parts.push(`supervisor pid ${outcomes.supervisor.pid} still running`);
  if (outcomes.supervisor.status === 'unverified') parts.push(`supervisor pid ${outcomes.supervisor.pid} unverified`);
  if (outcomes.supervisor.status === 'failed')
    parts.push(`supervisor pid ${outcomes.supervisor.pid} could not be signalled`);
  const reaped = outcomes.collectors.entries.filter((e) => e.status === 'stopped').length;
  if (reaped) parts.push(`${reaped} collector${reaped === 1 ? '' : 's'} stopped`);
  const unverified = outcomes.collectors.entries.filter((e) => e.status === 'unverified').length;
  if (unverified) parts.push(`${unverified} collector${unverified === 1 ? '' : 's'} left unsignalled`);
  if (outcomes.metro.status === 'stopped') parts.push(`metro on port ${outcomes.metro.port} stopped`);
  if (outcomes.metro.status === 'not-managed') parts.push(`external server on port ${outcomes.metro.port} left alone`);
  if (outcomes.metro.status === 'refused') parts.push(`port ${outcomes.metro.port} refused`);
  if (outcomes.metro.status === 'failed') parts.push(`port ${outcomes.metro.port} could not be freed`);
  const devicesByPlatform = Object.entries(outcomes.device).filter(([key]) => key !== 'remote');
  for (const [platform, o] of devicesByPlatform) {
    if (!o) continue;
    if (o.status === 'shut-down') parts.push(`${platform} ${o.label} shut down`);
    if (o.status === 'kept-booted') parts.push(`${platform} ${o.label} kept booted until ${clockTime(o.until ?? '')}`);
    if (o.status === 'skipped') parts.push(`${platform} ${o.label} skipped`);
    if (o.status === 'failed') parts.push(`${platform} ${o.label} failed`);
  }
  if (outcomes.port.status === 'freed') parts.push(`port ${outcomes.port.port} freed`);
  if (outcomes.port.status === 'kept') parts.push(`port ${outcomes.port.port} kept`);
  if (outcomes.metroTunnel.status === 'stopped') parts.push(`${outcomes.metroTunnel.provider} tunnel stopped`);
  if (outcomes.metroTunnel.status === 'failed')
    parts.push(`${outcomes.metroTunnel.provider} tunnel could not be stopped`);
  for (const lease of outcomes.releasedLeases) parts.push(`${lease.platform} lease on ${lease.id} released`);
  const what = parts.length ? parts.join(', ') : 'nothing was running';
  return `${ok ? 'Stopped' : 'Stopped with problems'}: ${what} (${root})`;
}

function defaultFreePort(root: string, port: number): Promise<boolean> {
  return withConfigLockAsync(() => {
    const current = getProject(root);
    if (!current) return true;
    if (current.supervisor || current.metroPort !== port) return false;
    upsertProject(root, { metroPort: null });
    return true;
  });
}

async function defaultClearRegistration(
  root: string,
  expected: ProcessRecord | null | undefined,
  report: (line: string) => void,
): Promise<RegistrationCleanup> {
  try {
    return await withConfigLockAsync(() => clearSupervisor(root, expected));
  } catch (error) {
    const message = `Could not clear workspace registration: ${error instanceof Error ? error.message : String(error)}`;
    report(chalk.red(phaseLine('stop', message)));
    return { error: message };
  }
}

const INTERRUPT_WAIT_MS = 60_000;

interface StopRefusal {
  code: string;
  message: string;
  remedy: string;
}

class StopBlocked extends Error {
  readonly refusal: StopRefusal;

  constructor(refusal: StopRefusal) {
    super(refusal.message);
    this.refusal = refusal;
  }
}

class LeaveBuildRunning extends Error {}

function ownerGoneRefusal(holder: ClaimHolder, at: number): StopBlocked {
  let work = holder.child ? `build tool (pid ${holder.child.pid})` : 'build tool';
  if (holder.childGroups) {
    const groups = holder.childGroups.filter((child) => claimChildLiveness(child) === 'live').map(({ pid }) => pid);
    work = groups.length
      ? `fingerprint process ${groups.length === 1 ? 'group' : 'groups'} ${groups.join(', ')}`
      : 'recorded fingerprint process groups';
  }
  return new StopBlocked({
    code: 'STIM_STOP_BLOCKED',
    message: `${describeNativeRunHolder(holder, at)} took this workspace's native-run claim at ${holder.path}, but pid ${holder.owner.pid} is no longer that run; the claim is still held by the ${work}. Stim signals only a claim owner whose identity it can prove.`,
    remedy: `Wait for the ${work} to exit, or stop the work yourself, then run \`stim stop\` again.`,
  });
}

function recordedDeviceSlots(root: string): string[] {
  const slots = new Set(projectDeviceSlots(getProject(root)).map(({ slot }) => slot));
  for (const key of Object.keys({
    ...readCollectorState(root),
    ...fileLeaseIo.readHolder(root),
  })) {
    const parsed = parseDeviceSlotKey(key);
    if (parsed) slots.add(parsed.slot);
  }
  for (const slot of Object.keys({
    ...hostedIosRecords(readWorkspaceState(root)),
    ...hostedAndroidRecords(readWorkspaceState(root)),
  }))
    slots.add(slot);
  return [...slots].toSorted();
}

function workspaceDeviceSlots(root: string): string[] {
  const slots = projectDeviceSlots(getProject(root))
    .filter(({ platforms }) => Object.values(platforms).some(Boolean))
    .map(({ slot }) => slot);
  for (const slot of Object.keys({
    ...hostedIosRecords(readWorkspaceState(root)),
    ...hostedAndroidRecords(readWorkspaceState(root)),
  }))
    if (!slots.includes(slot)) slots.push(slot);
  if (typeof readRemoteSession(root)?.sessionId === 'string' && !slots.includes('default')) slots.push('default');
  return slots;
}

async function readRemoteSessionEntry(
  root: string,
  report: (line: string) => void,
  operation?: StimContext,
): Promise<DeviceOutcomeEntry | null> {
  const sessionId = readRemoteSession(root)?.sessionId;
  if (typeof sessionId !== 'string') return null;
  report(chalk.dim(phaseLine('device', `ending remote session ${sessionId} without waiting on the build lock`)));
  return endRemoteSession(root, sessionId, {
    teardownRemoteSession: (projectRoot, id) => defaultTeardownRemoteSession(projectRoot, id, operation),
    report,
  });
}

function signalledHolder(holder: ClaimHolder): boolean {
  return nativeRunHolder(holder).takesSignals && holder.owner.pid !== process.pid;
}

/**
 * When `stop` may leave the owned simulator booted until: the booted-park gates hold and a daemon runs to end the
 * grace period. Null shuts it down now; a reading that fails does too.
 */
async function iosShutdownDeadline(operation: StimContext | undefined): Promise<string | null> {
  try {
    const until = await readBootedParkDeadline('ios', operation);
    return until && (await ensurePersistentStimd(operation?.env)) ? until : null;
  } catch {
    operation?.signal.throwIfAborted();
    return null;
  }
}

/**
 * `stop` under the workspace's native-run lock. A billable remote session is ended as soon as the lock is
 * seen held; a live `ios` or `android` run that the stop leaves nothing to deploy to is asked to cancel through
 * its workspace state, sent SIGINT when its holder is a CLI process, and given INTERRUPT_WAIT_MS to exit; a build
 * for another slot that stays is left running while
 * the slot stops without the lock; any other holder is waited on with a visible notice.
 */
export async function stopWorkspaceNow({
  root,
  operation,
  slot,
  report = (line: string) => console.error(line),
  now = Date.now,
  sleep,
  waitMs = NATIVE_RUN_WAIT_MS,
  interruptWaitMs = INTERRUPT_WAIT_MS,
  inspectIdentity = inspectProcessIdentity,
  interrupt = (pid: number) => process.kill(pid, 'SIGINT'),
  endRemote = (projectRoot: string) => readRemoteSessionEntry(projectRoot, report, operation),
  deviceSlots = workspaceDeviceSlots,
  recordedSlots = recordedDeviceSlots,
  stop = (options: { root: string; slot?: string }) =>
    runStop({
      ...options,
      operation,
      report,
      deferIosShutdown: () => iosShutdownDeadline(operation),
    }),
}: {
  root: string;
  operation?: StimContext;
  slot?: string;
  report?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  interruptWaitMs?: number;
  inspectIdentity?: typeof inspectProcessIdentity;
  interrupt?: (pid: number) => void;
  endRemote?: (root: string) => DeviceOutcomeEntry | null | Promise<DeviceOutcomeEntry | null>;
  deviceSlots?: (root: string) => string[];
  recordedSlots?: (root: string) => string[];
  stop?: (options: { root: string; slot?: string }) => ReturnType<typeof runStop>;
}): Promise<Awaited<ReturnType<typeof runStop>> | { refusal: StopRefusal; remote: DeviceOutcomeEntry | null }> {
  if (slot === WEB_SLOT) return stop({ root, slot });
  let unknownSlot = slot !== undefined && !recordedSlots(root).includes(slot);
  const stillUnknown = () => {
    const known = recordedSlots(root);
    if (known.includes(slot!)) return null;
    return new StopBlocked({
      code: 'STIM_BAD_ARG',
      message: `This workspace has no device slot named ${slot}. Its slots are ${known.join(', ')}.`,
      remedy: `Run \`stim stop --slot <name>\` with one of those slots, \`stim stop --slot ${WEB_SLOT}\` to close only the owned Chrome, or \`stim stop\` for the whole workspace.`,
    });
  };
  let remote: DeviceOutcomeEntry | null = null;
  let remoteHandled = slot !== undefined;
  const endRemoteNow = async () => {
    if (remoteHandled) return;
    remoteHandled = true;
    remote = await endRemote(root);
  };
  const notice = nativeRunWaitNotice({
    write: (line) => report(chalk.dim(phaseLine('lock', line))),
    now,
  });
  let seen: {
    claimId: string;
    action: StopHolderAction['action'];
    deadline: number;
  } | null = null;
  const interrupted: string[] = [];

  const onHeld = async (holder: ClaimHolder): Promise<void> => {
    const at = now();
    if (seen?.claimId === holder.claimId) {
      if (seen.action === 'interrupt' && at >= seen.deadline) {
        if (inspectIdentity(holder.owner) !== 'same') throw ownerGoneRefusal(holder, at);
        const signalled = signalledHolder(holder);
        throw new StopBlocked({
          code: 'STIM_STOP_BLOCKED',
          message: `${describeNativeRunHolder(holder, at)} did not exit within ${Math.round(interruptWaitMs / 1000)}s of ${signalled ? 'SIGINT' : 'the stop request'}; it still holds this workspace's native-run claim at ${holder.path}.`,
          remedy: signalled
            ? `Wait for it to finish, or end it with \`kill ${holder.owner.pid}\`, then run \`stim stop\` again.`
            : `It runs inside process ${holder.owner.pid}, which embeds Stim (such as stim-server) and runs other work too. Wait for the run to finish, or cancel it from the client that started it, then run \`stim stop\` again.`,
        });
      }
      notice(holder);
      return;
    }
    try {
      const target = nativeRunHolder(holder);
      if (unknownSlot) {
        const refusal = target.slot === slot ? null : stillUnknown();
        if (refusal) throw refusal;
        unknownSlot = false;
      }
      const { action } = decideStopAction({
        stopSlot: slot,
        holder: target,
        ownerIdentity: inspectIdentity(holder.owner),
        deviceSlots: deviceSlots(root),
      });
      seen = {
        claimId: holder.claimId,
        action,
        deadline: Number.POSITIVE_INFINITY,
      };
      const who = describeNativeRunHolder(holder, at);
      if (action === 'proceed') {
        notice(
          holder,
          `leaving ${who} running: slot ${target.slot} stays, so slot ${slot} stops without the build lock`,
        );
        throw new LeaveBuildRunning();
      }
      if (action === 'refuse') throw ownerGoneRefusal(holder, at);
      if (action === 'interrupt') {
        await withWorkspaceStateLockAsync(root, () => requestNativeRunCancel(root, holder.claimId));
        interrupted.push(holder.claimId);
        seen = {
          claimId: holder.claimId,
          action,
          deadline: now() + interruptWaitMs,
        };
        if (inspectIdentity(holder.owner) !== 'same') return;
        const wait = `waiting up to ${Math.round(interruptWaitMs / 1000)}s for it to exit`;
        if (!signalledHolder(holder)) {
          notice(holder, `interrupting ${who}: asked it to stop, ${wait}`);
          return;
        }
        try {
          interrupt(holder.owner.pid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') throw error;
        }
        notice(holder, `interrupting ${who}: sent SIGINT, ${wait}`);
        return;
      }
      notice(holder);
    } finally {
      await endRemoteNow();
    }
  };

  const withRemote = (result: Awaited<ReturnType<typeof runStop>>): Awaited<ReturnType<typeof runStop>> => {
    if (!remote || result.outcomes.device.remote) return result;
    result.outcomes.device.remote = remote;
    if (!remoteEnded(remote)) result.ok = false;
    return result;
  };

  try {
    return withRemote(
      await withWorkspaceProcessLock(
        workspaceDir(root),
        NATIVE_RUN_LOCK,
        () => {
          const refusal = unknownSlot ? stillUnknown() : null;
          if (refusal) throw refusal;
          return stop({ root, slot });
        },
        {
          external: true,
          signal: operation?.signal,
          waitMs,
          now,
          ...(sleep ? { sleep } : {}),
          declareSpawnsFor: operation,
          details: { command: 'stop', ...(slot === undefined ? {} : { slot }) },
          onHeld,
        },
      ),
    );
  } catch (error) {
    if (error instanceof LeaveBuildRunning) return withRemote(await stop({ root, slot }));
    if (error instanceof StopBlocked) return { refusal: error.refusal, remote };
    if (isClaimRefusal(error)) await endRemoteNow();
    throw error;
  } finally {
    for (const claimId of interrupted) {
      try {
        await withWorkspaceStateLockAsync(root, () => clearNativeRunCancel(root, claimId));
      } catch {}
    }
  }
}

const stop: Op = defineOp({
  name: 'stop',
  description:
    "The inverse of `start`: halt this workspace's supervisor, shut the owned device down (never deleted), and free the reserved port. Non-destructive -- the device stays assigned, so coming back costs a boot, except that an owned iOS simulator stays booted for pool.bootedGraceMinutes when memory permits. Acts on the current workspace.",
  options: {
    slot: {
      flags: '--slot <name>',
      description:
        "Stop only this device slot, keeping the shared server running. Use 'default' for the workspace's default device, or 'web' to close only the owned Chrome.",
      parse: (slot: string) => (slot === WEB_SLOT ? slot : parseDeviceSlotOption(slot)),
    },
    json: {
      flags: '--json',
      description: 'print the per-step outcomes as JSON',
    },
  },
  run: async ({ options: opts }) => {
    const root = findCommandWorkspace(process.cwd());
    if (!root) {
      refuseNoProject({ json: Boolean(opts.json) });
      return;
    }

    const stopped = await stopWorkspaceNow({ root, slot: opts.slot });
    if ('refusal' in stopped) {
      const { code, message, remedy } = stopped.refusal;
      console.error(chalk.red(phaseLine('error', `${code}: ${message}`)));
      console.error(phaseLine('remedy', remedy));
      if (opts.json) {
        const remote = stopped.remote ? { device: { remote: stopped.remote } } : {};
        console.log(JSON.stringify({ root, ok: false, code, message, remedy, ...remote }));
      }
      process.exit(1);
    }
    const { ok, outcomes, summary } = stopped;

    if (opts.json) {
      console.log(JSON.stringify({ root, ok, ...outcomes }));
    } else {
      console.log(ok ? chalk.green(summary) : chalk.yellow(summary));
    }
    if (!ok) process.exit(1);
  },
});

export default stop;
