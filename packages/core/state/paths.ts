import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  configDir,
  NOINDEX_SUFFIX,
  noindexDir,
  storedCache,
  workspaceId,
  workspaceName,
  workspaceStateDir as workspaceDir,
} from '../index.ts';
import { storageRoot } from './storage.ts';

export function getConfigPath(): string {
  return join(configDir(), 'config.json');
}

export function configLockPath(): string {
  return join(configDir(), 'config.lock');
}

export function workspaceMetadataFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'workspace.json');
}

const AGENT_DEVICE_DIR = `agent-device${NOINDEX_SUFFIX}`;

/** The agent-device state directory of the workspace, under its old name `agent-device` until the CLI renames it. */
export function workspaceAgentDeviceDir(projectRoot: string): string {
  return noindexDir(join(workspaceDir(projectRoot), AGENT_DEVICE_DIR));
}

/** The agent-device state directory of the workspace's web commands, whose daemon reaches only the owned Chrome. */
export function workspaceAgentDeviceWebDir(projectRoot: string): string {
  return join(workspaceAgentDeviceDir(projectRoot), 'web');
}

/**
 * Scoped Argent home directory for Android calls targeting one loopback ADB server host and port.
 * Keeping one directory per ADB endpoint prevents Argent's tool-server reuse from mixing devices across ADB servers.
 */
export function argentAdbHomeDir(host: string, port: number): string {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  const hostKey = normalized === '::1' ? 'ipv6-loopback' : '127.0.0.1';
  return join(configDir(), 'argent-adb-homes', `${hostKey}-${port}`);
}

/**
 * Both agent-device state directories a workspace directory can hold, `agent-device.noindex` first: an agent that kept
 * the path Stim printed before the rename can still start a daemon under the old name.
 */
export function agentDeviceStateDirsIn(workspaceDirectory: string): [current: string, legacy: string] {
  return [join(workspaceDirectory, AGENT_DEVICE_DIR), join(workspaceDirectory, 'agent-device')];
}

export function workspaceAgentDeviceStateDirs(projectRoot: string): [current: string, legacy: string] {
  return agentDeviceStateDirsIn(workspaceDir(projectRoot));
}

export function workspaceLogsDir(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'logs');
}

/** Device screen footage stim-server records for the workspace, one directory per platform and slot. */
export function workspaceRecordingsDir(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'recordings');
}

export function workspaceLogErrorIndex(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'log-error-index.json');
}

/** The folder in the storage directory for the build output of this home's workspaces, or null while there is no such directory. */
// @ref LLP 0041#build-output-per-workspace -- two homes hold separate claims on one project, so they never share its output
export function storedOutputsRoot(): string | null {
  const storage = storageRoot();
  return storage === null ? null : join(storage, 'workspaces', workspaceId(configDir()));
}

/** The folder that holds a workspace's build output: its folder in the storage directory, or else its workspace directory. */
export function workspaceOutputDir(projectRoot: string): string {
  const stored = storedOutputsRoot();
  return stored === null ? workspaceDir(projectRoot) : join(stored, workspaceName(projectRoot));
}

/** Records that a workspace was removed while its folder in the storage directory could not be deleted. */
export function removedOutputRecord(projectRoot: string): string {
  return join(configDir(), 'removed-outputs', `${workspaceName(projectRoot)}.json`);
}

export function workspaceDerivedData(projectRoot: string): string {
  return join(workspaceOutputDir(projectRoot), 'derived-data');
}

/** The file digests a build key's input walk keeps for its next walk in the workspace, one file per kind of key. */
export function workspaceInputMemoFile(projectRoot: string, name: string): string {
  return join(workspaceDir(projectRoot), `input-memos${NOINDEX_SUFFIX}`, `${name}.json`);
}

export function workspaceGradleBuild(projectRoot: string): string {
  return join(workspaceOutputDir(projectRoot), 'gradle-build');
}

export function workspaceBuildDetailFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'build-detail.json');
}

/** The agent sessions that stopped running in the workspace in the last `ENDED_AGENT_RETENTION_MS`. */
export function workspaceEndedAgentsFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'ended-agents.json');
}

export function workspaceEndedAgentsLock(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'ended-agents.lock');
}

/** The claim a native run, a stop, an automatic shutdown or a web share start holds on one workspace's devices. */
export function workspaceNativeRunClaim(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'native-run.lock');
}

/** Where a dev server's helper records how the dev server ended, before the helper itself exits. */
export function metroExitFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'metro-run.exit.json');
}

export function supervisorPidFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'supervisor.pid');
}

export function workspaceStateFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'state.json');
}

/** The dependency directories `stim gc` deleted from the workspace's worktree, apart from state.json so writing it is not workspace activity. */
export function workspaceLightenedFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'lightened.json');
}

/** The links `stim share` started in the workspace that `stim share --reuse` can start again; holds secrets, mode 0600. */
export function workspaceShareLinksFile(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'share-links.json');
}

export function workspaceStateLock(projectRoot: string): string {
  return join(workspaceDir(projectRoot), 'state.lock');
}

export function emulatorLogFile(projectRoot: string): string {
  return join(workspaceLogsDir(projectRoot), 'emulator.log');
}

/** The Stim home's `*.noindex` paths of the shared compilation cache and ccache, whichever name each folder has now. */
export function sharedNoindexCaches(): [compilationCache: string, ccache: string] {
  return [join(configDir(), `compilation-cache${NOINDEX_SUFFIX}`), join(configDir(), `ccache${NOINDEX_SUFFIX}`)];
}

export function sharedCompilationCache(): string {
  return storedCache(basename(sharedNoindexCaches()[0]));
}

export function sharedCcache(): string {
  return storedCache(basename(sharedNoindexCaches()[1]));
}

export function sharedSccache(): string {
  return join(storageRoot() ?? configDir(), 'cache', `sccache${NOINDEX_SUFFIX}`);
}

export function sharedGradle(): string {
  return join(configDir(), 'gradle');
}

export function sharedPods(): string {
  return join(configDir(), 'pods');
}

export function createdDevicesFile(home: string = configDir()): string {
  return join(home, 'created-devices.json');
}

export function gitMergeCacheDir(): string {
  return join(configDir(), 'git-merge');
}

export function pullRequestCacheDir(): string {
  return join(configDir(), 'pull-requests');
}

export function agentSessionsCacheFile(): string {
  return join(configDir(), 'agent-sessions.json');
}

/** The last device listing a boot admission took, which queued runs reuse while it is fresh instead of listing again. */
export function deviceListingCacheFile(): string {
  return join(configDir(), 'device-listing.json');
}

/** The checkouts `status` confirmed as repository roots. */
export function checkoutRootsCacheFile(): string {
  return join(configDir(), 'checkout-roots.json');
}

export function diskUsageCacheDir(): string {
  return join(configDir(), 'disk-usage');
}

/** The ownership claim root that admits one disk-usage walk at a time on this machine. */
export function diskUsageWalkClaims(): string {
  return join(configDir(), 'disk-usage-walk.claims');
}

/** The remote machines this machine asked for build access, each with its pinned stim-server key once approved. */
export function buildMachinesFile(): string {
  return join(configDir(), 'build-machines.json');
}

export function buildMachinesLock(): string {
  return join(configDir(), 'build-machines.lock');
}

/** The remote machines this machine asked for settings access, separate from build and device-host credentials. */
export function settingsMachinesFile(): string {
  return join(configDir(), 'settings-machines.json');
}

export function settingsMachinesLock(): string {
  return join(configDir(), 'settings-machines.lock');
}

/** The remote machines this machine asked for access, separate from build credentials. */
export function deviceHostMachinesFile(): string {
  return join(configDir(), 'device-host-machines.json');
}

export function deviceHostMachinesLock(): string {
  return join(configDir(), 'device-host-machines.lock');
}

export function deviceHostMachinesClaims(): string {
  return join(configDir(), 'device-host-machines.claims');
}

export function createdDevicesLock(): string {
  return join(configDir(), 'created-devices.lock');
}

/** The user's home directory: `HOME`, then `USERPROFILE` from `env`, else the OS account's. */
export function userHome(env?: NodeJS.ProcessEnv): string {
  return env?.HOME || env?.USERPROFILE || homedir();
}

/** The EAS session ledger lives under the real home directory, never under STIM_HOME. */
export function easMachineStateRoot(env?: NodeJS.ProcessEnv): string {
  return join(userHome(env), '.stim', 'machine', 'eas');
}

export function easSessionLedgerFile(root: string = easMachineStateRoot()): string {
  return join(root, 'sessions.json');
}

export function easSessionLedgerLock(root: string = easMachineStateRoot()): string {
  return join(root, 'ledger.lock');
}

/** EAS builds the EAS Build fallback started, kept until they end so a run that died with one running can be cancelled. */
export function easBuildLedgerFile(root: string = easMachineStateRoot()): string {
  return join(root, 'builds.json');
}

export function easBuildLedgerLock(root: string = easMachineStateRoot()): string {
  return join(root, 'builds.lock');
}

/** The machine-level list of Stim homes lives under the real home directory, never under STIM_HOME. */
export function stimHomesRoot(): string {
  return join(homedir(), '.stim', 'machine', 'homes');
}

export function stimHomesFile(root: string = stimHomesRoot()): string {
  return join(root, 'homes.json');
}

export function stimHomesLock(root: string = stimHomesRoot()): string {
  return join(root, 'homes.lock');
}

/** Where stim-server records, one file per server process, the devices whose frames a client subscribes to. */
export function deviceViewersDir(): string {
  return join(configDir(), 'viewers');
}

export function budgetSweepFile(): string {
  return join(configDir(), 'budget-sweep.json');
}

export function budgetSweepLock(): string {
  return join(configDir(), 'budget-sweep.lock');
}

export function statsFile(): string {
  return join(configDir(), 'stats.json');
}

export function maintenanceDir(): string {
  return join(configDir(), 'maintenance');
}

export function maintenanceStateFile(): string {
  return join(maintenanceDir(), 'state.json');
}

export function discoveryScanFile(): string {
  return join(maintenanceDir(), 'discovery-scan.json');
}

export function discoveryCensusFile(): string {
  return join(maintenanceDir(), 'discovery-census.json');
}

export function gcLogDir(): string {
  return join(configDir(), 'gc');
}

export function gcLogFile(): string {
  return join(gcLogDir(), 'gc.ndjson');
}

/** The cleanups that failed or freed nothing lately (`readCleanupRests`). */
export function cleanupRestsFile(): string {
  return join(gcLogDir(), 'cleanup-rests.json');
}

/** The simulator runtime assets macOS kept after a delete (`readRuntimeSurvivors`). */
export function runtimeSurvivorsFile(): string {
  return join(gcLogDir(), 'runtime-survivors.json');
}

/** The gc mark of the checkout at the canonical path `root`, one file per root. */
export function gcMarkFile(root: string): string {
  return join(gcLogDir(), 'marks', `${createHash('sha256').update(root).digest('hex').slice(0, 32)}.json`);
}

/** The full plain-text report of the last `stim gc` run in plain mode, which prints only a summary. */
export function gcReportFile(): string {
  return join(gcLogDir(), 'last-report.txt');
}

/** The last gc report stimd's background refresh measured, which Stim Desktop reads before a new one finishes. */
export function gcReportCacheFile(): string {
  return join(gcLogDir(), 'report-cache.json');
}

export function buildLedgerDir(): string {
  return join(configDir(), 'builds');
}

export function buildLedgerFile(): string {
  return join(buildLedgerDir(), 'builds.ndjson');
}

/** The per-day rollup of the builds the ledger evicted. */
export function buildDailyFile(): string {
  return join(buildLedgerDir(), 'daily.json');
}

export function buildLedgerLock(): string {
  return join(buildLedgerDir(), 'builds.lock');
}

export function maintenanceChildLogFile(): string {
  return join(maintenanceDir(), 'child.log');
}

/** Dependency trees `worktree remove` moved out of a worktree before git removed it; gc deletes what is left. */
export function trashRoot(): string {
  return join(configDir(), 'trash');
}

export function archiveRoot(): string {
  return join(configDir(), 'archive');
}

export function archiveDir(id: string): string {
  return join(archiveRoot(), id);
}

export function archiveLock(): string {
  return join(archiveRoot(), '.lock');
}

/** Uncommitted changes of removed worktrees: `<repository>/<branch-or-dir>-<timestamp>/` holding `manifest.json`. */
export function worktreeArchiveRoot(): string {
  return join(archiveRoot(), 'worktrees');
}

/** This machine's own long-term X25519 key as a client of other machines' stim-servers. */
export function clientIdentityKeyFile(): string {
  return join(configDir(), 'client-identity.key');
}

/**
 * A Unix socket at `path`. sun_path permits 103 UTF-8 bytes on macOS and 107 on Linux. Longer paths use
 * /tmp/stim-sockets-<uid>/<SHA-256 of the normalized absolute socket path>.sock.
 */
function localSocket(path: string): string {
  const uid = process.getuid?.();
  const maximumPathBytes = process.platform === 'linux' ? 107 : 103;
  if (uid === undefined || Buffer.byteLength(path) <= maximumPathBytes) return path;
  return join('/tmp', `stim-sockets-${uid}`, `${createHash('sha256').update(path).digest('hex')}.sock`);
}

/** stimd's run directory: its single-instance claim, its record and, when the path fits, its CLI socket. */
export function stimdRunDir(home?: string): string {
  return join(home ?? configDir(), 'run');
}

/**
 * stimd's CLI socket: `run/stimd.sock`, or on Windows a named pipe named after the Stim home.
 */
export function stimdSocket(home?: string): string {
  if (process.platform === 'win32')
    return `\\\\.\\pipe\\stimd-${createHash('sha256')
      .update(home ?? configDir())
      .digest('hex')
      .slice(0, 16)}`;
  return localSocket(join(stimdRunDir(home), 'stimd.sock'));
}

/**
 * `{format, pid, socket, build, version, netPort}` of the running stimd, written by stimd alone. `netPort` is the port its
 * net thread listens on, null while none listens; a stimd that predates it writes no `netPort`.
 */
export function stimdRecordFile(home?: string): string {
  return join(stimdRunDir(home), 'stimd.json');
}

/** The 0600 key stimd writes at boot that admits Stim Desktop to the Desktop-only methods. */
export function desktopKeyFile(): string {
  return join(stimdRunDir(), 'desktop.key');
}

/** The exclusive claim that keeps one stimd per Stim home. */
export function stimdClaimRoot(home?: string): string {
  return join(stimdRunDir(home), 'stimd');
}

/** The home daemon's directory: its claim, log, snapshot and, when the path fits, its socket. */
export function daemonDir(): string {
  return join(configDir(), 'daemon');
}

/** The ownership claim the running home daemon holds for its lifetime. */
export function daemonClaimRoot(): string {
  return join(daemonDir(), 'claim');
}

// compat C32 until 2.1.0
/** The socket a stim-daemon from before Stim 2.0 listened on, which it records in its claim. */
export function legacyDaemonSocket(): string {
  return localSocket(join(daemonDir(), 'daemon.sock'));
}
// compat end

/** The machine-local log of final disk-floor refusals. */
export function lowDiskRefusalLogFile(): string {
  return join(configDir(), 'logs', 'low-disk.ndjson');
}

/** One record per effective setting change, kept long because it grows only when a setting changes. */
export function settingsLogFile(): string {
  return join(configDir(), 'logs', 'settings.ndjson');
}

/** The daemon's own log, rotated like workspace logs. */
export function daemonNdjsonFile(): string {
  return join(daemonDir(), 'daemon.ndjson');
}

/** When each size_failed record was last written, by path or cache and reason, shared by every process and thread. */
export function sizeFailuresFile(): string {
  return join(daemonDir(), 'size-failures.json');
}

/** What the daemon's last tick measured and decided, written atomically each tick. */
export function daemonSnapshotFile(): string {
  return join(daemonDir(), 'snapshot.json');
}

/** The ownership claim set of the Funnel route a web share's server holds. */
export function shareRouteClaimRoot(): string {
  return join(configDir(), 'server', 'share-route');
}

export function serverSetupDir(): string {
  return join(configDir(), 'server', 'setup');
}

export function setupJournalFile(hash: string): string | null {
  return hash.length === 64 && /^[a-f0-9]{64}$/.test(hash) ? join(serverSetupDir(), `${hash}.json`) : null;
}
