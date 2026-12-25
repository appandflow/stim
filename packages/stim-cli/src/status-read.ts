import { recordedApkSim } from './apksim/control.ts';
import { apkSimState } from './apksim/state.ts';
import { readAppleServicesStatus } from './apple-services.ts';
import type { readHostedAndroidStatus } from './device-host/hosted-android-status.ts';
import { pendingItemTrash } from './workspace/item-trash.ts';
import type { readHostedIosStatus } from './device-host/hosted-ios-status.ts';
import { machineNumber } from './machine-number.ts';
import type { readHostedMacosStatus } from './device-host/hosted-macos-status.ts';
import { inspectProcessIdentity } from './process-identity.ts';
import { deviceSlotKey, projectDeviceSlots } from './devices/device-slots.ts';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { isAbsentPath, isOnMountedVolume, listMountedVolumes } from './fs-util.ts';
import { basename, dirname, join } from 'path';
import { admissionLimits, getPlatformDeviceLimits, loadConfig } from './workspace/config.ts';
import { buildSlotUsage } from './engine/build-slots.ts';
import { testSlotUsage } from './engine/test-slots.ts';
import { workspaceTestEntries } from './engine/test-history.ts';
import { deviceSlotUsages, readFreshDeviceListing } from './engine/device-capacity.ts';
import type { ProjectRecord, SupervisorRecord } from './workspace/config.ts';
import { getExecutor } from './exec.ts';
import { devServerAnswers, type DevServerProbe } from './ports.ts';
import {
  listeningPids,
  listeningPidsByPort,
  pidExists,
  processCwd,
  processCwds,
  resolveProjectMetro,
} from './metro.ts';
import { resolveSupervisorTarget } from './stimd/metro/ownership.ts';
import { metroLastStop } from './stimd/metro/stop-cause.ts';
import type { MetroResolution } from './metro.ts';
import { countErrorsSinceMarker } from './diagnostics/error-index.ts';
import { workspaceLogErrorIndex, workspaceLogsDir } from './workspace/paths.ts';
import { readSupervisorState } from './commands/stop.ts';
import { projectRegistry } from './integrations/projects.ts';
import { repositoryDoctorRuns } from './workspace/repository-doctor-runs.ts';
import { detectTutorial, findServerWorkspace, readAppJson } from './workspace/project.ts';
import { listAllIosSimsAsync, parseSimctlList } from './devices/ios.ts';
import {
  listAdbDevices,
  listAdbDevicesAsync,
  ownedAvdDeviceProfile,
  ownedAvdSerialResolver,
  type AdbDevices,
  type ResolvedAvdSerial,
} from './devices/android.ts';
import type { IosSimRecord } from './devices/ios.ts';
import {
  gitCommonDirOnDisk,
  gitLocationOnDisk,
  linkedWorktreesOnDisk,
  mainCheckoutCounterpart,
  nativeCanonicalPath,
  sourceCheckoutOnDisk,
} from './workspace/worktree.ts';
import { inPrivacyProtectedFolder, readWorktreeGit } from './workspace/git-summary.ts';
import { readWorkspaceState, type WorkspaceState } from './workspace/workspace-state.ts';
import { verifiedCheckoutRoots } from './checkout-roots.ts';
import { readStats, statsProjectKey, type RunHistory } from './engine/stats.ts';
import {
  ACTIVE_BUILD_KEY,
  activeBuildState,
  buildReport,
  bundlingActivity,
  parseActiveBuild,
  type BuildReport,
} from './engine/build-progress.ts';
import { workspacePhase } from './engine/warm-progress.ts';
import { workspaceRecordingEnabled } from './workspace/recordings.ts';
import { resolveSettings, settingValueAt, workspaceHiddenSetting } from './workspace/settings.ts';
import { listLeaseFiles, parseWorkspaceLeases } from './engine/device-lease.ts';
import { readIosDevices, type IosDeviceEntry } from './engine/ios-device.ts';
import { readEasSessionLedger } from './engine/eas-session-ledger.ts';
import { readMetroTunnel, readRemoteSession, readWorkspaceLaunches, devServerProbeAt } from './stimd/metro/state.ts';
import {
  hostedIosPlacements,
  hostedAndroidRecords,
  hostedAndroidPlacements,
  parseHostedAndroidPlacement,
  unreadableHostedAndroid,
  hostedIosRecords,
  parseHostedIosPlacement,
  unreadableHostedIos,
  macosAppState,
  readMacosRecord,
  windowsAppState,
  readWindowsRecord,
  linuxAppState,
  readLinuxRecord,
  readBuildDetail,
  readDeviceIdleShutdowns,
  currentSourceDependencies,
  currentStage,
  readDormantStage,
  readIdleStage,
  readIdleStop,
  reversePorts,
  readBuildHistory,
  readLastBuilds,
  readDevicePlacement,
  withStateReadCache,
  type DaemonStatus,
  type MachineUsageState,
  type StatusCapacity,
  archivedUsage,
  linkReplacedArchives,
  readArchives,
  type ArchivedWorkspace,
  type ArchivedUsage,
  type HostedAndroidPlacement,
  type HostedIosPlacement,
} from '@stim-cli/core/state';
import {
  createActivityReader,
  readWebActivity,
  tailLines,
  createDeviceProcessTables,
  type ActivityTarget,
  type DeviceProcessTables,
} from './devices/activity.ts';
import { createAppProcessReader } from './devices/app-process.ts';
import { hasMetroReverse } from './engine/app-install.ts';
import {
  addReverseMissingIssue,
  addReversePortMissingIssue,
  agentDriverState,
  reversePortTargets,
  applyMachineMemory,
  deviceLeaseStates,
  environmentState,
  metroReverseTargets,
  remoteDeviceState,
  statusActivity,
  unprovisionedWorktrees,
  withWebFacts,
} from './status.ts';
import { readWebPage, readWebRecord, webFacts, type WebFacts } from './web/state.ts';
import { applyServiceStatuses, declaredServicesFrom, ServiceError } from './services.ts';
import { attributeMachineUsage, type WorkspaceProcessRoots } from './machine-usage.ts';
import { metroBundleState } from './metro-bundle.ts';
import { applyStatusMeasures } from './status-measures.ts';
import { readFootprints } from './footprint.ts';
import type { AndroidRuntimeFacts, EnvironmentState, WorktreeFacts } from './status.ts';
import {
  androidPhysicalReading,
  iosPhysicalReading,
  physicalDeviceStates,
  type PhysicalDeviceReading,
} from './physical-devices.ts';
import { ownBuildLines } from './stimd/metro/injected.ts';

type SupervisorRecordExt = SupervisorRecord & { mode?: string | null };

export function iosStatusName(ios: NonNullable<EnvironmentState['ios']>): string {
  const host = ios.host;
  return host && !ios.udid
    ? `${host.device?.name ?? 'iOS simulator'} (${host.device ? `iOS ${host.device.runtime.replace(/^iOS /, '')}` : 'runtime pending'}) on ${host.machine}${host.selected === 'auto' && host.reason ? ` (auto: ${host.reason})` : ''}`
    : (ios.name ?? ios.udid);
}

function applyHostedAndroidStates(
  state: EnvironmentState,
  saved: ReturnType<typeof readWorkspaceState>,
  factsBySlot: Awaited<ReturnType<typeof readHostedAndroidStatus>>,
): void {
  for (const [slot, record] of Object.entries(hostedAndroidRecords(saved))) {
    if (!parseHostedAndroidPlacement(record)) state.warnings.push(unreadableHostedAndroid(slot));
  }
  for (const [slot, facts] of Object.entries(factsBySlot)) {
    const local = slot === 'default' ? state.android : state.slots?.find((entry) => entry.slot === slot)?.android;
    const conflict = local && (local.state === 'detected' || local.state === 'unknown');
    const android = conflict ? { ...local, host: facts.android.host } : facts.android;
    if (conflict)
      state.warnings.push(
        `Slot ${slot} records both a local and hosted Android emulator (${facts.android.name} on ${facts.android.host?.machine}); run stim stop to reconcile them.`,
      );
    if (slot === 'default') state.android = android;
    else {
      state.slots ??= [];
      const savedSlot = state.slots.find((entry) => entry.slot === slot);
      if (savedSlot) savedSlot.android = android;
      else state.slots.push({ slot, ios: null, android });
    }
    if (facts.warning) state.warnings.push(facts.warning);
    state.live ||= facts.android.state === 'ready';
  }
}

function doctorRunTimes(
  projects: Record<string, ProjectRecord>,
  path: string,
  mainCheckouts: Map<string, string>,
): EnvironmentState['doctorRuns'] {
  const recorded = repositoryDoctorRuns(projects, path, mainCheckouts.get(path) ?? null);
  const runs: NonNullable<EnvironmentState['doctorRuns']> = {};
  for (const platform of ['ios', 'android'] as const) {
    const at = recorded[platform]?.at;
    if (typeof at === 'string') runs[platform] = { at };
  }
  return Object.keys(runs).length ? runs : undefined;
}

export interface StatusSnapshot {
  appleServices?: import('@stim-cli/core/state').AppleServicesStatus;
  pendingDelete?: { count: number; bytes: number };
  archived: ArchivedWorkspace[];
  archivedUsage: ArchivedUsage;
  projects: [string, ProjectRecord][];
  states: EnvironmentState[];
  labelOnlyRoots: boolean[];
  leases: ReturnType<typeof deviceLeaseStates>;
  leaseNow: number;
  orphanWorktrees: WorktreeFacts[];
  worktrees: WorktreeFacts[];
  /** The git common directories of the repositories `worktrees` belong to. */
  gitCommonDirs: string[];
  simsAvailable: boolean;
  simctlError: string | null;
  cwdRoot: string | null;
  /** Whether the running stimd answered a hello, set by the `status` command and left out when stimd reads status. */
  daemonAnswer?: Pick<DaemonStatus, 'unanswered'>;
  tables: DeviceProcessTables;
  machine: MachineUsageState | null;
  slotUsage: Pick<StatusCapacity, 'builds' | 'devices' | 'platformDevices' | 'tests'>;
  roots: WorkspaceProcessRoots[];
  simNames: Record<string, string>;
  probes: StatusProbes;
}

/**
 * The facts a status read gets from subprocesses, devices and the network. Everything else it reads from files. A
 * watcher passes probes that answer from caches it refreshes on change signals.
 */
export interface StatusProbes {
  /** Rejects when simctl cannot be read. */
  simulators(): Promise<IosSimRecord[]>;
  /** The emulator listing that came with the simulators when they were answered from the shared device listing. */
  listedAdb?(): AdbDevices | null;
  metro(
    projects: [string, ProjectRecord][],
  ): Promise<{ metro: MetroResolution | null; supervisor: SupervisorFacts | null }[]>;
  hostedIos(placements: Record<string, HostedIosPlacement>): ReturnType<typeof readHostedIosStatus>;
  hostedAndroid(placements: Record<string, HostedAndroidPlacement>): ReturnType<typeof readHostedAndroidStatus>;
  hostedMacos(record: ReturnType<typeof readMacosRecord>): ReturnType<typeof readHostedMacosStatus>;
  git(
    worktrees: WorktreeFacts[],
    skip: (worktree: WorktreeFacts) => boolean,
  ): Promise<Map<string, WorktreeFacts['git']>>;
  androidRuntime(avdName: string): AndroidRuntimeFacts;
  physicalDevice(platform: 'ios' | 'android', id: string): PhysicalDeviceReading;
  deviceTables(): DeviceProcessTables;
  metroReverses(serial: string): string | null;
  footprints(): ReturnType<typeof readFootprints>;
  archives(): ArchivedWorkspace[];
}

/**
 * Probes that read everything when asked. `simctlListing`, when given, answers `simulators` without running simctl,
 * `sharedListing` answers it from the shared device listing when that is fresh, `gitMaxAgeMs` reuses git summaries
 * read that recently, and `archives` answers `archives` without reading them.
 */
export function liveProbes({
  simctlListing = null,
  sharedListing = false,
  gitMaxAgeMs = 0,
  archives,
}: {
  simctlListing?: string | null;
  sharedListing?: boolean;
  gitMaxAgeMs?: number;
  archives?: ArchivedWorkspace[];
} = {}): StatusProbes {
  const androidRuntimeOf = androidRuntimeReader();
  let listedAdb: AdbDevices | null = null;
  return {
    simulators: () => {
      if (process.platform !== 'darwin') return Promise.resolve([]);
      if (simctlListing !== null) return Promise.resolve().then(() => parseSimctlList(simctlListing));
      const shared = sharedListing ? readFreshDeviceListing(loadConfig()) : null;
      if (!shared) return listAllIosSimsAsync();
      listedAdb = shared.adb;
      return Promise.resolve(shared.sims);
    },
    listedAdb: () => listedAdb,
    metro: readMetroFacts,
    hostedIos: async (placements) =>
      Object.keys(placements).length === 0
        ? {}
        : (await import('./device-host/hosted-ios-status.ts')).readHostedIosStatus(placements),
    hostedAndroid: async (placements) =>
      Object.keys(placements).length === 0
        ? {}
        : (await import('./device-host/hosted-android-status.ts')).readHostedAndroidStatus(placements),
    hostedMacos: async (record) =>
      !record?.host || record.supervisor || !record.hostLaunched
        ? { record }
        : (await import('./device-host/hosted-macos-status.ts')).readHostedMacosStatus(record),
    git: (worktrees, skip) => readWorktreeGit(worktrees, { maxAgeMs: gitMaxAgeMs, skip }),
    androidRuntime: androidRuntimeOf,
    physicalDevice: physicalDeviceReader(),
    deviceTables: createDeviceProcessTables,
    metroReverses: (serial) =>
      getExecutor().runFileQuiet('adb', ['-s', serial, 'reverse', '--list'], { timeoutMs: 5000 }),
    footprints: readFootprints,
    archives: () => archives ?? readArchives(),
  };
}

function applyCheckout(
  state: EnvironmentState,
  candidate: string | undefined,
  verified: ReadonlySet<string | null>,
): void {
  state.checkout = candidate && verified.has(candidate) ? candidate : null;
  if (state.worktree && (!state.checkout || nativeCanonicalPath(state.worktree.path) !== state.checkout))
    state.worktree = null;
}

type GitScope = 'all' | 'live' | 'none';

/**
 * Reads the status of every environment. With `git: 'all'` it reads the git summary of every worktree before
 * composing; with `'live'` only those of live environments, after composing; with `'none'` no git summary.
 */
export function readStatus({
  probes = liveProbes(),
  git = 'live',
  cwd = process.cwd(),
}: { probes?: StatusProbes; git?: GitScope; cwd?: string } = {}): Promise<StatusSnapshot> {
  return withStateReadCache(() => readStatusFacts(probes, git, cwd));
}

/** The idle and dormant stages the daemon recorded, each while no Stim command has run in the workspace since. */
function declaredServicesOrNone(settings: unknown, state: EnvironmentState): ReturnType<typeof declaredServicesFrom> {
  try {
    return declaredServicesFrom(settings);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    state.warnings.push(error.message);
    return [];
  }
}

function applyStages(state: EnvironmentState, saved: WorkspaceState | null): void {
  const idle = currentStage(saved, readIdleStage(saved));
  if (idle) state.idleStage = idle;
  const dormant = currentStage(saved, readDormantStage(saved));
  if (dormant) state.dormantStage = dormant;
}

function applyWorkspaceTests(state: EnvironmentState, saved: WorkspaceState | null): void {
  const tests = workspaceTestEntries(saved);
  if (tests.length) state.tests = tests;
}

function heldTestSlots(): Pick<StatusCapacity, 'tests'> {
  const tests = testSlotUsage();
  return tests.inUse > 0 ? { tests } : {};
}

function applyDesktopAppStates(
  state: EnvironmentState,
  macos: ReturnType<typeof macosAppState>,
  macosWarning: string | undefined,
  windows: ReturnType<typeof windowsAppState>,
  linux: ReturnType<typeof linuxAppState>,
): void {
  if (macos) {
    state.macos = macos;
    if (macosWarning) state.warnings.push(macosWarning);
    state.live ||= macos.state === 'running' || macos.state === 'orphaned' || macos.build.state === 'running';
  }
  if (windows) {
    state.windows = windows;
    state.live ||= windows.state === 'running' || windows.state === 'orphaned' || windows.build.state === 'running';
  }
  if (linux) {
    state.linux = linux;
    state.live ||= linux.state === 'running' || linux.state === 'orphaned' || linux.build.state === 'running';
  }
}

async function readWindowsAppState(path: string): Promise<ReturnType<typeof windowsAppState>> {
  const windowsRecord = readWindowsRecord(path);
  if (windowsRecord?.host && windowsRecord.hostLaunched) {
    const { probeHostedSession } = await import('./device-host/hosted-client.ts');
    const result = await probeHostedSession({ ...windowsRecord.host, platform: 'windows' });
    windowsRecord.hostLaunched = result.state === 'ready' ? true : result.state === 'stopped' ? false : 'unverified';
  }
  return windowsAppState(windowsRecord);
}
async function readLinuxAppState(path: string): Promise<ReturnType<typeof linuxAppState>> {
  const linuxRecord = readLinuxRecord(path);
  if (linuxRecord?.host && linuxRecord.hostLaunched) {
    const { probeHostedSession } = await import('./device-host/hosted-client.ts');
    const result = await probeHostedSession({ ...linuxRecord.host, platform: 'linux' });
    linuxRecord.hostLaunched = result.state === 'ready' ? true : result.state === 'stopped' ? false : 'unverified';
  }
  return linuxAppState(linuxRecord);
}

function applyApkSimStatus(
  state: EnvironmentState,
  proj: ProjectRecord,
  launch: { deviceId: string; appId: string } | undefined,
  configured: boolean,
) {
  if (proj.apksim) {
    const runtime = apkSimState(proj.apksim);
    state.apksim = {
      selected: launch ? recordedApkSim(proj.apksim, launch) : !state.android && configured,
      enginePid: proj.apksim.engine?.pid,
      serial: 'apksim:' + proj.apksim.name,
      appId: proj.apksim.appId,
      state: runtime,
      exitCode: proj.apksim.exit?.code,
      signal: proj.apksim.exit?.signal,
    };
    if (configured && state.agentDevice) state.agentDevice.stateDir = join(proj.apksim.directory, 'agent-device');
    state.live ||= ['running', 'unverified', 'orphaned'].includes(runtime);
    if (runtime === 'crashed') state.warnings.push('APKSim crashed. See stim logs --source device.');
    if (runtime === 'orphaned')
      state.warnings.push('APKSim supervision was interrupted. Run stim stop before retrying.');
  }
}

async function readStatusFacts(probes: StatusProbes, gitScope: GitScope, cwd: string): Promise<StatusSnapshot> {
  const cfg = loadConfig();
  const projects = Object.entries(cfg?.projects || {});
  const records = Object.fromEntries(projects);
  const iosReads = projects.map(([path]) => probes.hostedIos(hostedIosPlacements(readWorkspaceState(path))));
  const androidReads = projects.map(([path]) =>
    probes.hostedAndroid(hostedAndroidPlacements(readWorkspaceState(path))),
  );
  const macosReads = projects.map(([path]) => probes.hostedMacos(readMacosRecord(path)));
  const cwdRoot = findServerWorkspace(cwd)?.root ?? null;
  const { worktrees, commonDirs, checkouts, mainCheckouts } = linkedWorktrees([cwd, ...projects.map(([path]) => path)]);
  const checkoutRead = verifiedCheckoutRoots([...new Set(checkouts.values())]);
  checkoutRead.catch(() => {});
  const orphanWorktrees = unprovisionedWorktrees(
    worktrees,
    projects.map(([p]) => p),
  );

  const simsRead = probes.simulators();
  simsRead.catch(() => {});
  const processes = probes.metro(projects);
  processes.catch(() => {});
  const gitRead = gitScope === 'all' ? readGitInto(probes, worktrees, orphanWorktrees) : null;

  const logs = projects.map(([path]) => logFacts(path));

  const simsByUdid: Record<string, IosSimRecord> = {};
  let simsAvailable = true;
  let simctlError: string | null = null;
  let simctlFailure: unknown = null;
  try {
    for (const sim of await simsRead) simsByUdid[sim.udid] = sim;
  } catch (e) {
    simsAvailable = false;
    simctlFailure = e;
    simctlError = String((e as Error)?.message || e).split('\n')[0] ?? '';
  }
  const running = await processes;
  const devices = projects.map(([, proj]) => ({
    androidRuntimes: Object.fromEntries(
      projectDeviceSlots(proj)
        .slice(1)
        .map(({ slot, platforms }) => [
          slot,
          platforms.android?.owned && platforms.android.avdName
            ? probes.androidRuntime(platforms.android.avdName)
            : null,
        ]),
    ),
    androidRuntime:
      proj.platforms?.android?.owned && proj.platforms.android.avdName
        ? probes.androidRuntime(proj.platforms.android.avdName)
        : null,
    androidDeviceProfiles: Object.fromEntries(
      projectDeviceSlots(proj)
        .slice(1)
        .map(({ slot, platforms }) => [
          slot,
          platforms.android?.owned && platforms.android.avdName
            ? ownedAvdDeviceProfile(platforms.android.avdName)
            : null,
        ]),
    ),
    androidDeviceProfile:
      proj.platforms?.android?.owned && proj.platforms.android.avdName
        ? ownedAvdDeviceProfile(proj.platforms.android.avdName)
        : null,
  }));
  await gitRead;

  const verifiedCheckouts = await checkoutRead;
  const history = readStats().record?.history;
  const states: EnvironmentState[] = [];
  let mountedVolumes: string[] | undefined;
  const labelOnlyRoots: boolean[] = [];
  const launchesByState: ReturnType<typeof readWorkspaceLaunches>[] = [];
  const easLedger = readEasSessionLedger();
  const leaseNow = Date.now();
  const leaseFiles = listLeaseFiles();
  const leases = deviceLeaseStates(leaseFiles, { root: cwdRoot, now: leaseNow });
  const roots: WorkspaceProcessRoots[] = [];
  const simulatorUdids = new Set(
    [
      ...Object.keys(simsByUdid),
      ...projects.flatMap(([, proj]) =>
        projectDeviceSlots(proj).flatMap(({ platforms }) => platforms.ios?.deviceUdid ?? []),
      ),
    ].map((udid) => udid.toUpperCase()),
  );
  for (const [i, [path, proj]] of projects.entries()) {
    const { metro, supervisor } = running[i]!;
    const saved = readWorkspaceState(path);
    const builds = workspaceBuilds(path, saved, history);
    const web = webFacts(readWebRecord(path));
    const macosFacts = await macosReads[i]!;
    const macos = macosAppState(macosFacts.record);
    const windows = await readWindowsAppState(path);
    const linux = await readLinuxAppState(path);
    const activeBuild = parseActiveBuild(saved?.[ACTIVE_BUILD_KEY]);
    roots.push({
      path,
      supervisorPid: supervisor?.status === 'ours' ? supervisor.pid : null,
      build:
        activeBuild && builds.build?.state === 'running'
          ? { platform: activeBuild.platform, pid: activeBuild.claim.pid }
          : null,
      browserPids: browserPids(web),
      macosPids: [macos?.supervisor, macos?.app].flatMap((owner) =>
        owner && inspectProcessIdentity(owner) === 'same' ? [owner.pid] : [],
      ),
      linuxPids: [linux?.supervisor, linux?.app].flatMap((owner) =>
        owner && inspectProcessIdentity(owner) === 'same' ? [owner.pid] : [],
      ),
    });
    const launches = readWorkspaceLaunches(path);
    launchesByState.push(launches);
    states.push(
      withWebFacts(
        environmentState(
          { ...proj, __path: path },
          {
            simsByUdid,
            metro,
            worktrees,
            simsAvailable,
            ...devices[i],
            supervisor,
            logs: logs[i],
            remote: remoteDeviceState(readRemoteSession(path), easLedger, path),
            idleStop: readIdleStop(saved),
            lastStop: metroLastStop(saved, supervisor, path),
            idleShutdowns: readDeviceIdleShutdowns(saved),
            launches,
            leasedIds: new Set(
              deviceLeaseStates(leaseFiles, { root: path, now: leaseNow }).flatMap((lease) =>
                lease.mine && !lease.expired && lease.id ? [lease.id] : [],
              ),
            ),
            now: leaseNow,
            workspaces: projects.map(([other]) => other),
          },
        ),
        web,
      ),
    );
    const state = states[states.length - 1];
    if (state) {
      applyCheckout(state, checkouts.get(path), verifiedCheckouts);
      const settingsContext = {
        projectPath: path,
        gitCommonDir: gitCommonDirOnDisk(path),
        repoRoot: state.worktree?.path ?? path,
      };
      const settings = resolveSettings(settingsContext);
      applyApkSimStatus(
        state,
        proj,
        launches[deviceSlotKey('android', 'default')],
        settingValueAt(settings, 'android.runtime') === 'apksim',
      );
      await applyServiceStatuses(state, saved, declaredServicesOrNone(settings, state));
      for (const [slot, record] of Object.entries(hostedIosRecords(saved))) {
        if (!parseHostedIosPlacement(record)) state.warnings.push(unreadableHostedIos(slot));
      }
      for (const [slot, facts] of Object.entries(await iosReads[i]!)) {
        const local = slot === 'default' ? state.ios : state.slots?.find((entry) => entry.slot === slot)?.ios;
        const conflict = local?.udid && (local.state === 'Booted' || local.state === 'unknown');
        const ios = conflict ? { ...local, host: facts.ios.host } : facts.ios;
        if (conflict)
          state.warnings.push(
            `Slot ${slot} records both a local and hosted iOS simulator (${iosStatusName(facts.ios)}); run stim stop to reconcile them.`,
          );
        if (slot === 'default') state.ios = ios;
        else {
          state.slots ??= [];
          const savedSlot = state.slots.find((entry) => entry.slot === slot);
          if (savedSlot) savedSlot.ios = ios;
          else state.slots.push({ slot, ios, android: null });
        }
        if (facts.warning) state.warnings.push(facts.warning);
        state.live ||= facts.ios.state === 'ready';
      }
      applyHostedAndroidStates(state, saved, await androidReads[i]!);
      const tunnel = readMetroTunnel(path);
      if (state.metro && tunnel?.kind === 'managed' && tunnel.port === state.metro.port && pidExists(tunnel.pid)) {
        state.metro.tunnel = { provider: tunnel.provider, url: tunnel.url };
      }
      applyDesktopAppStates(state, macos, macosFacts.warning, windows, linux);
      if (!state.live) applyStages(state, saved);
      const sourceDependencies = currentSourceDependencies(saved);
      if (sourceDependencies) state.sourceDependenciesCleared = sourceDependencies;
      const missing = isAbsentPath(path) && isOnMountedVolume(path, (mountedVolumes ??= listMountedVolumes()));
      const phase = workspacePhase(state.live, saved, { now: leaseNow });
      Object.assign(state, builds, missing && phase.phase !== 'live' ? { phase: 'idle', phaseSince: null } : phase, {
        ...(missing ? { pathMissing: true as const } : {}),
        ...projectRegistry.detectProject(path, { context: settingsContext, settings }),
        agentDriver: agentDriverState(settings, process.env, path),
        recording: { enabled: workspaceRecordingEnabled(path, proj, cfg, process.env) },
      });
      if (workspaceHiddenSetting(proj.settings)) state.hidden = true;
      const tutorial = detectTutorial(readAppJson(path));
      if (tutorial) state.tutorial = tutorial;
      const doctorRuns = doctorRunTimes(records, path, mainCheckouts);
      if (doctorRuns) state.doctorRuns = doctorRuns;
      applyWorkspaceTests(state, saved);
    }
    const physicalDevices = physicalDeviceStates(leaseFiles, parseWorkspaceLeases(saved?.deviceLeases), {
      root: path,
      now: leaseNow,
      simulatorUdids,
      read: (platform, id) => probes.physicalDevice(platform, id),
    });
    if (state && physicalDevices.length) state.physicalDevices = physicalDevices;
    labelOnlyRoots.push(
      Boolean(
        proj.worktreeRoot &&
        !proj.bundleId &&
        !state?.metro &&
        !state?.ios &&
        !state?.android &&
        !state?.web &&
        !state?.macos,
      ),
    );
  }

  if (gitScope === 'live') {
    const live = new Set(states.flatMap((state) => (state.live && state.worktree ? [state.worktree.path] : [])));
    await readGitInto(probes, worktrees, orphanWorktrees, live);
  }

  applyStatusMeasures(states, worktrees);
  readLogDerivedFacts(states);
  const tables = probes.deviceTables();
  readDeviceProcesses(states, tables, { projects, launchesByState });
  readMetroReverses(states, launchesByState, probes);
  const sims = Object.values(simsByUdid);
  const simNames = Object.fromEntries(sims.map((sim) => [sim.udid.toUpperCase(), sim.name]));
  const busy = sims.some((sim) => sim.state === 'Booted');
  const machine = await readMachineUsage({ states, roots, simNames, tables, busy, probes });
  const appleServices = await readAppleServicesStatus();
  const { maxBuilds, maxDevices } = admissionLimits();
  const platformLimits = getPlatformDeviceLimits();
  const slotUsage: StatusSnapshot['slotUsage'] = {
    ...(maxBuilds > 0 ? { builds: buildSlotUsage(maxBuilds, process.env) } : {}),
    ...heldTestSlots(),
    ...(maxDevices > 0 || platformLimits.ios > 0 || platformLimits.android > 0
      ? await deviceSlotUsages(maxDevices, platformLimits, {
          config: cfg,
          sims:
            process.platform !== 'darwin'
              ? []
              : simsAvailable
                ? sims
                : () => {
                    throw simctlFailure;
                  },
          adb: () => probes.listedAdb?.() ?? listAdbDevicesAsync({ timeoutMs: PHYSICAL_DEVICE_LIST_TIMEOUT_MS }),
        })
      : {}),
  };
  const archives = probes.archives();
  const maxCount = machineNumber('archive.maxCount', cfg, process.env);
  return {
    pendingDelete: await pendingItemTrash(),
    archived: linkReplacedArchives(
      archives.slice(0, maxCount.value ?? 200),
      states.map((state) => state.path),
    ),
    archivedUsage: archivedUsage(archives),
    projects,
    states,
    labelOnlyRoots,
    leases,
    leaseNow,
    orphanWorktrees,
    worktrees,
    simsAvailable,
    simctlError,
    cwdRoot,
    tables,
    machine,
    slotUsage,
    roots,
    simNames,
    probes,
    gitCommonDirs: commonDirs,
    appleServices,
  };
}

/** Sets the facts status derives from workspace logs, the running build's record and its detail file. */
function readLogDerivedFacts(states: EnvironmentState[]): void {
  const now = Date.now();
  for (const state of states) {
    const saved = readWorkspaceState(state.path);
    for (const devices of [{ slot: 'default', ios: state.ios, android: state.android }, ...(state.slots ?? [])]) {
      for (const platform of ['ios', 'android'] as const) {
        const device = devices[platform];
        const placement = readDevicePlacement(saved, platform, devices.slot);
        if (device) {
          if (placement) device.devicePlacement = placement;
          else delete device.devicePlacement;
        }
      }
    }
    if (state.metro) {
      // compat C6 permanent
      const lines = ownBuildLines(tailLines(join(workspaceLogsDir(state.path), 'metro.ndjson')) ?? []);
      // compat end
      const bundle = metroBundleState(lines, { running: state.metro.running, now });
      if (bundle) state.metro.bundle = bundle;
      else delete state.metro.bundle;
    }
    if (state.build?.state === 'running') {
      const record = parseActiveBuild(readWorkspaceState(state.path)?.[ACTIVE_BUILD_KEY]);
      if (!record) {
        state.build = null;
        continue;
      }
      const report = buildReport(record, { state: activeBuildState(record.claim), history: undefined });
      const { outcome, expectedMs, expectedPhaseMs, basis, plannedPhases } = state.build;
      state.build =
        record.estimate || record.startedAt !== state.build.startedAt
          ? report
          : {
              ...report,
              outcome,
              expectedMs,
              expectedPhaseMs: report.phase === state.build.phase ? expectedPhaseMs : null,
              basis,
              plannedPhases,
            };
      const detail = record.phase === 'compile' ? readBuildDetail(state.path, record.claim.claimId) : null;
      if (detail) state.build.detail = detail;
      else delete state.build.detail;
      const activity = bundlingActivity(state.build.activity, state.build.platform, state.metro?.bundle);
      if (activity) state.build.activity = activity;
    }
  }
}

function browserPids(web: WebFacts | null): number[] {
  if (!web) return [];
  const chrome = web.record.chromeProcess?.pid;
  if (web.status === 'running') return [web.record.pid, ...(chrome ? [chrome] : [])];
  return web.status === 'orphaned' && chrome ? [chrome] : [];
}

/**
 * Attributes the host process table and the processes' footprints to their owners, and sets each environment's
 * `memoryMb` from them. Reads both only when a simulator is booted, a workspace is live or a build runs, so an idle
 * machine runs no `ps` and keeps the estimate.
 */
async function readMachineUsage({
  states,
  roots,
  simNames,
  tables,
  busy,
  probes,
}: {
  states: EnvironmentState[];
  roots: WorkspaceProcessRoots[];
  simNames: Record<string, string>;
  tables: DeviceProcessTables;
  busy: boolean;
  probes: StatusProbes;
}): Promise<MachineUsageState | null> {
  const needed = busy || states.some((state) => state.live || state.build?.state === 'running');
  const processes = needed ? tables.host() : null;
  if (!processes) return null;
  const footprints = await probes.footprints();
  const machine = attributeMachineUsage({ processes, footprints, environments: states, roots, simNames });
  applyMachineMemory(states, machine);
  return machine;
}

/**
 * Rereads the log-derived facts and the cached measures. With `tables` it also rereads the process tables and the
 * device activity they show; with `machine` as well, and when the snapshot measured machine usage, the host process
 * table and machine usage. It reuses every other subprocess fact of the full read.
 */
export async function refreshLightFacts(
  snapshot: StatusSnapshot,
  { tables, machine }: { tables: boolean; machine: boolean },
): Promise<void> {
  snapshot.pendingDelete = await pendingItemTrash();
  if (tables) {
    const fresh = snapshot.probes.deviceTables();
    snapshot.tables = {
      host: machine && snapshot.machine ? fresh.host : snapshot.tables.host,
      android: snapshot.tables.android,
      tcpConnections: fresh.tcpConnections,
      clients: fresh.host,
    };
  }
  withStateReadCache(() => {
    for (const state of snapshot.states) state.logs = logFacts(state.path);
    applyStatusMeasures(snapshot.states, snapshot.worktrees);
    readLogDerivedFacts(snapshot.states);
    if (tables) readDeviceProcesses(snapshot.states, snapshot.tables, null);
  });
  if (tables) snapshot.appleServices = await readAppleServicesStatus();
  if (machine && snapshot.machine) {
    snapshot.machine = await readMachineUsage({ ...snapshot, busy: true });
  }
}

async function readGitInto(
  probes: StatusProbes,
  worktrees: WorktreeFacts[],
  orphans: WorktreeFacts[],
  only?: ReadonlySet<string>,
): Promise<void> {
  const home = homedir();
  const byPath = await probes.git(
    worktrees,
    (w) =>
      (only !== undefined && !only.has(w.path)) ||
      (process.platform === 'darwin' && orphans.includes(w) && inPrivacyProtectedFolder(w.path, home)),
  );
  for (const worktree of worktrees) worktree.git = byPath.get(worktree.path) ?? null;
}

function readDeviceProcesses(
  states: EnvironmentState[],
  tables: DeviceProcessTables,
  apps: { projects: [string, ProjectRecord][]; launchesByState: ReturnType<typeof readWorkspaceLaunches>[] } | null,
): void {
  const readActivity = createActivityReader({ tables });
  const readAppProcess = createAppProcessReader(tables);
  for (const [i, state] of states.entries()) {
    const appIdOn = (platform: 'ios' | 'android', slot: string, deviceId: string) => {
      if (!apps) return undefined;
      const project = apps.projects[i]![1];
      const launch = apps.launchesByState[i]![deviceSlotKey(platform, slot)];
      return launch?.deviceId === deviceId
        ? launch.appId
        : platform === 'ios'
          ? project.bundleId
          : project.androidPackage;
    };
    for (const device of [{ slot: 'default', ios: state.ios, android: state.android }, ...(state.slots ?? [])]) {
      const base: Omit<ActivityTarget, 'platform' | 'id'> = { slot: device.slot, workspace: state.path };
      if (device.ios?.state === 'Booted') {
        const id = device.ios.udid;
        device.ios.activity = statusActivity(readActivity({ ...base, platform: 'ios', id }));
        const appId = device.ios.owned ? appIdOn('ios', device.slot, id) : undefined;
        if (appId) device.ios.app = readAppProcess({ platform: 'ios', id, appId });
      }
      const hosted = device.ios;
      const hostedLaunch =
        hosted?.host && !hosted.udid && apps?.launchesByState[i]?.[deviceSlotKey('ios', device.slot)];
      if (hostedLaunch && hostedLaunch.deviceId === hosted.host?.session)
        hosted.app = { id: hostedLaunch.appId, state: 'unknown' };
      if (device.android && !device.android.physical && device.android.serial) {
        const id = device.android.serial;
        device.android.activity = statusActivity(readActivity({ ...base, platform: 'android', id }));
        const appId = device.android.owned ? appIdOn('android', device.slot, id) : undefined;
        if (appId) device.android.app = readAppProcess({ platform: 'android', id, appId });
      }
    }
    const web = state.web;
    const port = web?.cdpEndpoint ? Number(new URL(web.cdpEndpoint).port) : null;
    if (web?.running && port) {
      web.page = readWebPage(state.path);
      const ownPids = [web.pid, web.supervisorPid].filter((pid): pid is number => pid !== null);
      web.activity = statusActivity(readWebActivity({ port, ownPids, workspace: state.path }, tables));
    }
  }
}

function readMetroReverses(
  states: EnvironmentState[],
  launchesByState: ReturnType<typeof readWorkspaceLaunches>[],
  probes: StatusProbes,
): void {
  for (const [i, state] of states.entries()) {
    const launches = launchesByState[i] ?? {};
    for (const target of metroReverseTargets(state, launches)) {
      const listing = probes.metroReverses(target.serial);
      if (listing !== null && !hasMetroReverse(listing, target.metroPort)) addReverseMissingIssue(state, target);
    }
    const ports = reversePorts(readWorkspaceState(state.path));
    if (ports.length === 0) continue;
    for (const target of reversePortTargets(state, launches)) {
      const listing = probes.metroReverses(target.serial);
      if (listing === null) continue;
      for (const port of ports)
        if (!hasMetroReverse(listing, port)) addReversePortMissingIssue(state, { ...target, port });
    }
  }
}

function linkedWorktrees(paths: string[]): {
  worktrees: WorktreeFacts[];
  commonDirs: string[];
  checkouts: Map<string, string>;
  mainCheckouts: Map<string, string>;
} {
  const locations = paths.map((path) => ({ path, location: gitLocationOnDisk(path) }));
  const commonDirs = [...new Set(locations.flatMap(({ location }) => location?.commonDir ?? []))];
  const checkouts = new Map(
    locations.flatMap(({ path, location }) => (location ? [[path, location.path] as const] : [])),
  );
  const worktrees = commonDirs.flatMap((common) => {
    const repository = basename(common) === '.git' ? dirname(common) : common;
    return linkedWorktreesOnDisk(common).map((entry) => Object.assign(entry, { repository }));
  });
  const sources = new Map(commonDirs.map((common) => [common, sourceCheckoutOnDisk(common)]));
  const mainCheckouts = new Map(
    locations.flatMap(({ path, location }) => {
      const main = location && mainCheckoutCounterpart(path, location, sources.get(location.commonDir) ?? null);
      return main ? [[path, main] as const] : [];
    }),
  );
  return { worktrees, commonDirs, checkouts, mainCheckouts };
}

function workspaceBuilds(
  path: string,
  saved: WorkspaceState | null,
  history: Record<string, RunHistory> | undefined,
): Pick<EnvironmentState, 'build' | 'lastBuilds' | 'builds'> {
  const lastBuilds = readLastBuilds(saved);
  const builds = readBuildHistory(saved);
  return {
    build: workspaceBuild(path, saved, history),
    ...(lastBuilds.ios || lastBuilds.android ? { lastBuilds } : {}),
    ...(builds.ios || builds.android || builds.macos || builds.windows || builds.linux ? { builds } : {}),
  };
}

function workspaceBuild(
  path: string,
  saved: WorkspaceState | null,
  history: Record<string, RunHistory> | undefined,
): BuildReport | null {
  const record = parseActiveBuild(saved?.[ACTIVE_BUILD_KEY]);
  if (!record) return null;
  const location = gitLocationOnDisk(path);
  const projectKey = statsProjectKey({
    root: path,
    commonDir: location?.commonDir ?? null,
    repoRoot: location?.path ?? null,
  });
  return buildReport(record, { state: activeBuildState(record.claim), history: history?.[projectKey] });
}

const PHYSICAL_DEVICE_LIST_TIMEOUT_MS = 5000;
const PHYSICAL_DEVICE_LIST_MAX_AGE_MS = 30_000;

const physicalDeviceLists: {
  ios?: { at: number; devices: IosDeviceEntry[] | null };
  android?: { at: number; devices: AdbDevices | null };
} = {};

function freshList<T>(entry: { at: number; devices: T } | undefined, read: () => T): { at: number; devices: T } {
  const now = Date.now();
  return entry && now - entry.at < PHYSICAL_DEVICE_LIST_MAX_AGE_MS ? entry : { at: now, devices: read() };
}

function physicalDeviceReader(): (platform: 'ios' | 'android', id: string) => PhysicalDeviceReading {
  return (platform, id) => {
    if (platform === 'ios') {
      physicalDeviceLists.ios = freshList(physicalDeviceLists.ios, () =>
        readIosDevices({ timeoutMs: PHYSICAL_DEVICE_LIST_TIMEOUT_MS }),
      );
      return iosPhysicalReading(physicalDeviceLists.ios.devices, id);
    }
    physicalDeviceLists.android = freshList(physicalDeviceLists.android, () => {
      try {
        return listAdbDevices({ timeoutMs: PHYSICAL_DEVICE_LIST_TIMEOUT_MS });
      } catch {
        return null;
      }
    });
    return androidPhysicalReading(physicalDeviceLists.android.devices, id);
  };
}

function androidRuntimeReader(): (avdName: string) => AndroidRuntimeFacts {
  const resolve = ownedAvdSerialResolver({ timeoutMs: 5000 });
  return (avdName) => readAndroidRuntime(() => resolve(avdName));
}

function readAndroidRuntime(resolveSerial: () => ResolvedAvdSerial): AndroidRuntimeFacts {
  try {
    const resolved = resolveSerial();
    return {
      serial: resolved.serial ?? null,
      state: resolved.serial
        ? 'detected'
        : resolved.missing
          ? 'missing'
          : resolved.notRunning
            ? 'not-detected'
            : 'unknown',
    };
  } catch (error) {
    return { serial: null, state: 'unknown', error: String((error as Error)?.message || error).split('\n')[0] };
  }
}

async function readMetroFacts(
  projects: [string, ProjectRecord][],
): Promise<{ metro: MetroResolution | null; supervisor: SupervisorFacts | null }[]> {
  const ports = await portLookup(
    projects.flatMap(([path, proj]) => (proj.metroPort ? [{ port: proj.metroPort, path }] : [])),
  );
  return Promise.all(
    projects.map(async ([path, proj]) => {
      const metro = proj.metroPort ? await resolveOnPort(proj.metroPort, path, ports) : null;
      return { metro, supervisor: await supervisorFacts(path, proj, metro, ports) };
    }),
  );
}

interface PortLookup {
  answering: Map<string, boolean>;
  pidsOf: (port: number) => Promise<number[]>;
  cwdOf: (pid: number) => Promise<string | null>;
}

const answerKey = (port: number, probe: DevServerProbe | null) => `${port} ${probe?.path ?? '/status'}`;

async function portLookup(metroPorts: { port: number; path: string }[]): Promise<PortLookup> {
  const probes = new Map<string, { port: number; probe: DevServerProbe | null }>();
  for (const { port, path } of metroPorts) {
    const probe = devServerProbeAt(path);
    probes.set(answerKey(port, probe), { port, probe });
  }
  const answering = new Map(
    await Promise.all(
      [...probes].map(async ([key, { port, probe }]) => [key, await devServerAnswers(port, probe)] as const),
    ),
  );
  const ports = [...new Set([...probes].flatMap(([key, { port }]) => (answering.get(key) ? [port] : [])))];
  const listeners = listeningPidsByPort(ports);
  const cwds = listeners.then((byPort) => processCwds([...byPort.values()].flatMap((pids) => pids.slice(0, 1))));
  return {
    answering,
    pidsOf: async (port) => (await listeners).get(port) ?? listeningPids(port),
    cwdOf: async (pid) => {
      const known = await cwds;
      return known.has(pid) ? (known.get(pid) ?? null) : processCwd(pid);
    },
  };
}

async function resolveOnPort(port: number, path: string, lookup: PortLookup): Promise<MetroResolution> {
  const probe = devServerProbeAt(path);
  const running = lookup.answering.get(answerKey(port, probe)) ?? (await devServerAnswers(port, probe));
  return running ? resolveProjectMetro(port, path, lookup) : { missing: true };
}

interface SupervisorFacts {
  pid: number;
  mode: string | null;
  startedAt: string | null;
  status: 'ours' | 'stale' | 'unverified';
  reason?: string;
  healthy: boolean;
}

async function supervisorFacts(
  path: string,
  proj: ProjectRecord | undefined,
  metroResolution: MetroResolution | null,
  lookup: PortLookup,
): Promise<SupervisorFacts | null> {
  const state = readSupervisorState(path);
  const record: SupervisorRecordExt | null = proj?.supervisor ?? null;
  const pid = state?.pid ?? record?.pid ?? null;
  if (!pid) return null;
  const port = state?.port ?? record?.port ?? null;
  const target = resolveSupervisorTarget({ state, record, reservedPort: proj?.metroPort });
  const status = target.status === 'ours' ? 'ours' : target.status === 'unverified' ? 'unverified' : 'stale';
  let healthy = false;
  if (status === 'ours' && port) {
    const resolution =
      port === proj?.metroPort && metroResolution ? metroResolution : await resolveOnPort(port, path, lookup);
    healthy = Boolean(resolution?.metro);
  }
  return {
    pid,
    mode: state?.mode ?? record?.mode ?? null,
    startedAt: state?.startedAt ?? record?.startedAt ?? null,
    status,
    ...(target.reason ? { reason: target.reason } : {}),
    healthy,
  };
}

function logFacts(path: string): { dir: string; errorsSinceMarker: number } | null {
  const dir = workspaceLogsDir(path);
  if (!existsSync(dir)) return null;
  try {
    return { dir, errorsSinceMarker: countErrorsSinceMarker(dir, workspaceLogErrorIndex(path)) };
  } catch {
    return { dir, errorsSinceMarker: 0 };
  }
}
