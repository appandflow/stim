import { packagedHistoryHelper, startHistoryFeed } from '../fsevents-helper.ts';
import { flushDiskFull, isDiskFull, reportDiskFull } from '../disk-full.ts';
import { validGcItem } from '../commands/gc/item.ts';
import { pendingItemTrash } from '../workspace/item-trash.ts';
import { runDirRemoved } from './run-dir.ts';
import { createMetroTickets, handleMetroTicketRequest } from './metro/tickets.ts';
import { createLeaseTickets, handleLeaseRequest } from './lease-tickets.ts';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { StimContext } from '@stim-cli/core';
import { discoverToolchain } from '@stim-cli/core/toolchain';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import {
  DEFAULT_SERVER_PORT,
  trashRoot,
  daemonClaimRoot,
  daemonDir,
  daemonNdjsonFile,
  shortTermLogFile,
  daemonSnapshotFile,
  crashLoop,
  isJsonObject,
  readJsonObject,
  runId as currentRunId,
  stimdClaimRoot,
  stimdRecordFile,
  stimdRunDir,
  stimdSuccessorMissingFile,
  isServiceLabel,
  stimdSocket,
  stimBuildId,
  macosAppState,
  readMacosRecord,
  windowsAppState,
  readWindowsRecord,
  linuxAppState,
  readLinuxRecord,
  readLiveShareLinks,
  shareRouteClaimRoot,
  readDaemonSnapshot,
  readStimdBoots,
  readMaintenanceState,
  listBuildEndMarkers,
  readHostedSessions,
  readHostedAppMetadata,
  readServiceRecords,
  type HostedDeviceSession,
  type CrashLoop,
  type DaemonMode,
  type DaemonPressure,
  type DaemonRecentAction,
  type DaemonSnapshot,
  type GcMarkHealth,
  type PressureLevel,
  type BuildEndMarker,
  watchStorage,
} from '@stim-cli/core/state';
import { withoutCliOperationCache } from '../operation-cache.ts';
import { startBuildEndTimer } from './build-end-timer.ts';
import {
  ClaimUnavailableError,
  claimFailure,
  isClaimRefusal,
  isClaimUnavailable,
  readClaimSet,
  releaseClaim,
  tryAcquireClaim,
  updateClaimDetails,
  type ClaimHandle,
} from '@stim-cli/core/ownership-claim';
import { workspaceBuildInProgress } from '../commands/gc/idle.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { projectDeviceSlots } from '../devices/device-slots.ts';
import { listBuildSlots } from '../engine/build-slots.ts';
import { createTieredNdjsonWriter } from '../ndjson.ts';
import { spawnEntry, stimBuild } from '../spawn-entry.ts';
import { resolveSupervisorTarget } from '../stimd/metro/ownership.ts';
import { readWebRecord, webFacts } from '../web/state.ts';
import { getConfigDir, loadConfig, type Config } from '../workspace/config.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { relaunchWithLogFile } from '../detached-entry.ts';
import {
  LAUNCHD_LABEL_ENV,
  SANDBOX_BLOCKED,
  launchStimd,
  launchdLabelPrefix,
  legacyDaemonRefusal,
  serveThroughStimd,
  isSandboxBlocked,
  stimdBuildId,
  stimdEnv,
  stimdLive,
  unresolvedStimdStartClaims,
  unresolvedDaemonClaimsError,
  waitForStimdHello,
  type NetAnswer,
} from '../daemon/client.ts';
import { getExecutor } from '../exec.ts';
import { exitWithoutJoining } from './process-exit.ts';
import { THROTTLE_SECONDS } from '@stim-cli/server/service-plist';
import { resolveTailscaleBinary } from '../engine/metro-reach.ts';
import {
  configuredDaemonMode,
  daemonMode,
  leftoverDaemonCap,
  parseDaemonMode,
  stricterDaemonMode,
} from '../daemon/mode.ts';
import { ownedHere } from '../daemon/idle.ts';
import { removeStaleHomeJobs } from '../daemon/launchd-jobs.ts';
import { measureDisk, measureTick, type TickMeasurement } from '../daemon/measure.ts';
import { diskPressure, diskThresholds } from '../daemon/pressure.ts';
import { inCodexSandbox } from '../diagnostics/sandbox.ts';
import { listTestWaiting, listWaiting } from '../engine/wait-queue.ts';
import type { HolderMarkScope } from '../daemon/marks.ts';
import {
  runHomePasses,
  type DiskPassInput,
  type HomePasses,
  type LadderPass,
  type HeadroomRequest,
} from '../daemon/passes.ts';
import { createDiskPacer } from '../daemon/pacer.ts';
import { runDiskPacer } from '../daemon/pacer-run.ts';
import { reclaimForBootWaiters } from '../daemon/reclaim.ts';
import { bootedParkedPending } from '../daemon/booted-parked.ts';
import { pendingDormant } from '../daemon/stages.ts';
import { claimAfterLegacyDaemon } from '../daemon/legacy-daemon.ts';
import { listenPipe } from './pipe-win32.ts';
import {
  adoptMetroChildren,
  openMetroChildren,
  metroCleanupPending,
  metroEngineDirs,
  stopMetroTicks,
  closeMetroChildren,
  ensureMetro,
  stopManagedMetro,
  ensureTunnel,
  stopManagedTunnel,
  metroChildrenRun,
  metroRootsEndingWithStimd,
  metroOpFlags,
  setMetroInvocation,
  metroTick,
} from './metro/children.ts';
import { invocation, traceInvocation, withInvocation, type Invocation } from './forwarded.ts';
import { createPassesLane, createThreadTable } from './threads.ts';
import { markSegment, watchStalls } from './stall-watch.ts';
import { POOL_RESTART_REASON, recentPoolRestart, refreshPoolWaiters } from './pool-refresh.ts';
import { awakeTimeout, watchSleep } from './awake-timer.ts';
import { endWorkers } from './workers.ts';
import { createCleanupWatch, isUnverifiedCleanup } from './cleanup-watch.ts';
import { setReportChildLog } from '../report-child-log.ts';
import { createStreams } from './logs/streams.ts';
import { handleLogRequest } from './logs/protocol.ts';
import { writeDesktopKey } from './desktop-key.ts';
import { createNetThread, type NetOptions } from './net.ts';
import { serviceJob, unitSuccessorLabel } from './service-unit.ts';
import { followEngine } from './engine-follow.ts';
import { keepHostCurrent } from './host-update.ts';
import { takeLock } from '../engine-store/locks.ts';
import { createStatusSnapshots } from './status-snapshot.ts';
import {
  classifyFailure,
  crashHoldRemedy,
  errorText,
  stackText,
  holdCrashLoop,
  recordAbnormalBoot,
  recordLostPredecessors,
  updateBoot,
} from './crash-hold.ts';
import { ASKED_MS, autoUpdateOn, checkForUpdate, lastUpdateCheck, updateCheckMs, updateDue } from './auto-update.ts';
import { compareVersions } from '../../bin/route.mjs';
import { engineSetBy, ownStoreEngine, requireCurrentEngine, type StoreEngine } from '../daemon/engine-switch.ts';
import { readRecords } from '../engine-store/store.ts';
import {
  ATTACHED_ARG,
  attachedExitWaitMs,
  KILL_GRACE_MS,
  endAttached,
  NO_HANDOVER_ARG,
  readoptJournal,
  SANDBOX_EXIT,
  stimdLifetime,
} from './attached.ts';

const TICK_MS = 60_000;
const HOME_WATCH_MS = 15_000;
const HOME_WATCH_MISSES = 2;
const DEPENDENCY_SCAN_MS = 10 * 60_000;
const SLOW_TICKS = 5;
const CLAIM_TRIES = 30;
const CLAIM_RETRY_MS = 100;
const IDLE_EXIT_TICKS = 15;
const PRESSURE_BOOT_TICK_MS = 10_000;
const RECENT_ACTIONS = 20;
const WAKE_GRACE_MS = 2000;
const RECORD_FORMAT = 1;
const LAUNCHCTL_TIMEOUT_MS = 5000;
const SUCCESSOR_BIND_MS = 10_000;
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
const DETACHED_SIGNALS = [...SIGNALS, 'SIGHUP'] as const;
const SECOND_SIGNAL_GRACE_MS = 5000;
const SHUTDOWN_DEADLINE_MS = 10 * 60_000;
const WORKER_EXIT_MS = 30_000;

type Level = 'debug' | 'info' | 'warn' | 'error';
type Resource = 'build' | 'boot' | 'test';

const RESOURCES: readonly Resource[] = ['build', 'boot', 'test'];
/** What `stim serve` and a service unit ask the net thread to serve from stimd's boot. */
export type ServeOptions = Omit<NetOptions, 'desktopKey' | 'script' | 'owner'>;

const OPS: Record<Resource, { wait: string; waiting: string; released: string; changed: string }> = {
  build: { wait: 'slot.wait', waiting: 'slot.waiting', released: 'slot.released', changed: 'slot.changed' },
  boot: { wait: 'boot.wait', waiting: 'boot.waiting', released: 'boot.released', changed: 'boot.changed' },
  test: { wait: 'test.wait', waiting: 'test.waiting', released: 'test.released', changed: 'test.changed' },
};

let launchedByLaunchd = false;

const sandboxDetail = (): { sandbox?: 'codex' } => (inCodexSandbox() ? { sandbox: 'codex' } : {});

function launcherKind(attached: boolean, service: boolean, desktop: boolean): string {
  if (attached) return 'attached';
  if (desktop) return 'desktop';
  if (service) return 'service';
  if (launchedByLaunchd) return 'launchd';
  return process.env.INVOCATION_ID ? 'systemd' : 'direct';
}

/** The `runId` of the newest record in either daemon log file, which the previous stimd wrote; null without one. */
function previousRunId(file: string): string | null {
  let newest: { ts: number; runId: string } | null = null;
  for (const path of [file, shortTermLogFile(file)]) {
    try {
      const text = readFileSync(path, 'utf8').trimEnd();
      const record: unknown = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
      if (!isJsonObject(record) || typeof record.runId !== 'string') continue;
      const ts = typeof record.ts === 'number' ? record.ts : 0;
      if (!newest || ts > newest.ts) newest = { ts, runId: record.runId };
    } catch {}
  }
  return newest?.runId ?? null;
}

/** Records this stimd's boot as abnormal and keeps its home claim; set while `runStimd` holds that claim. */
let markAbnormal: ((reason: string, cause?: unknown, kind?: 'engine' | 'unknown') => void) | null = null;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

const reportNet = (answer: NetAnswer | null): void =>
  answer?.listening ? undefined : console.error(`stimd: ${answer?.message ?? 'stimd did not answer'}`);

/** Reports the answer of the stimd a service unit's process asked for its net thread; exit 1 unless it serves `port`. */
const reportServiceNet =
  (port: number, service: boolean) =>
  (answer: NetAnswer | null): void => {
    if (answer?.listening && (!service || port === 0 || answer.port === port)) return;
    process.exitCode = 1;
    console.error(
      `stimd: ${
        answer?.listening
          ? `the stimd of this Stim home serves port ${answer.port}, not the service's port ${port}`
          : (answer?.message ?? 'stimd did not answer')
      }`,
    );
  };

async function takeClaim(
  root: string,
  mode: 'exclusive' | 'shared',
  label: string,
  details: Record<string, unknown>,
  retries = CLAIM_TRIES,
): Promise<ClaimHandle | null> {
  for (let tries = 0; ; tries++) {
    const attempt = tryAcquireClaim({ root, mode, label, details });
    if (attempt.pending) releaseClaim(attempt.pending);
    if (attempt.acquired) return attempt.acquired;
    if (tries >= retries) return null;
    await new Promise((done) => setTimeout(done, CLAIM_RETRY_MS));
  }
}

/** Why stimd cannot start while a stim-daemon from before Stim 2.0 holds the daemon claim exclusively. */
export function daemonClaimRefusal(): string {
  const refusal = legacyDaemonRefusal(true);
  return refusal
    ? `${refusal.message} ${refusal.remedy}`
    : "a stim-daemon from an older stim holds this home's daemon claim, so stimd cannot start. Run stim doctor, which names it.";
}

function answers(path: string): Promise<boolean> {
  return new Promise((done) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      done(true);
    });
    probe.once('error', () => done(false));
  });
}

/**
 * Binds stimd's CLI socket while it holds the stimd claim. Node cannot read a Unix socket peer's uid, so the kernel's
 * check stands in for it: connecting needs write access to a 0600 socket in a 0700 directory this user owns.
 */
async function listen(path: string, server: Server): Promise<void> {
  if (process.platform === 'win32') return listenPipe(path, server);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = lstatSync(dir);
  if (!owner.isDirectory() || (process.getuid && owner.uid !== process.getuid()))
    throw Object.assign(
      new Error(`${dir} is not a directory this user owns, so stimd does not put its socket there.`),
      {
        code: 'socket-refused',
        remedy: 'Remove that directory or fix its owner, then run the command again.',
      },
    );
  chmodSync(dir, 0o700);
  if (existsSync(path)) {
    if (await answers(path))
      throw Object.assign(new Error(`another process answers on ${path}`), {
        code: 'socket-refused',
        remedy: 'Stop the process that answers on that socket, then run the command again.',
      });
    rmSync(path, { force: true });
  }
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(path, () => {
      server.off('error', fail);
      done();
    });
  });
  chmodSync(path, 0o600);
}

function writeAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * What keeps the daemon running: a dev server, a build, a held build slot, a booted owned device, an owned Chrome or
 * a macOS app. Owned simulators that could not be listed keep it running.
 */
function homeAlive(
  config: Config | null,
  measured: TickMeasurement,
  active = false,
  unverified: string | null = null,
): string | null {
  if (unverified) return unverified;
  if (active) return 'a command is running';
  for (const [path, project] of Object.entries(config?.projects ?? {})) {
    const supervisor = resolveSupervisorTarget({
      state: readWorkspaceState(path)?.supervisor,
      record: project.supervisor,
      reservedPort: project.metroPort,
    });
    if (supervisor.status === 'ours' || supervisor.status === 'unverified') return `${path} runs a dev server`;
    if (workspaceBuildInProgress(path)) return `${path} is building`;
    const browser = webFacts(readWebRecord(path));
    if (browser && browser.status !== 'stopped') return `${path} has an owned Chrome`;
    const macos = macosAppState(readMacosRecord(path));
    if (macos && macos.state !== 'stopped') return `${path} has a macOS app`;
    const windows = windowsAppState(readWindowsRecord(path));
    if (windows && windows.state !== 'stopped') return `${path} has a Windows app`;
    const linux = linuxAppState(readLinuxRecord(path));
    if (linux && linux.state !== 'stopped') return `${path} has a Linux app`;
    const service = Object.entries(readServiceRecords(readWorkspaceState(path))).find(
      ([, record]) => record.state === 'running',
    );
    if (service) return `${path} runs the service ${service[0]}`;
  }
  if (listBuildSlots().some((slot) => slot.alive || slot.unresolved)) return 'a build slot is held';
  const owned = measured.devices.filter(ownedHere);
  if (owned.length) return `${owned.length} owned device(s) running`;
  if (bootedParkedPending()) return 'a parked simulator is kept booted';
  const ownsIos = Object.values(config?.projects ?? {}).some((project) =>
    projectDeviceSlots(project).some(({ platforms }) => platforms.ios?.owned === true),
  );
  if (ownsIos && measured.sims === null) return `its simulators cannot be listed (${measured.simsError})`;
  return null;
}

/**
 * Work the daemon still has to do in a quiet home, which keeps it alive at the slow cadence: a workspace the dormant
 * stage will take, until its due time plus one slow tick, and, while maintenance acts and removes finished worktrees,
 * a finished worktree the last worktree check kept only for its grace period, until a later check removes it or keeps
 * it for another reason.
 */
async function pendingWork(
  config: Config | null,
  measured: TickMeasurement,
  slowTickMs: number,
  act: boolean,
  operation: StimContext,
): Promise<string | null> {
  const dormant = await pendingDormant(
    config,
    { simsFailed: measured.sims === null },
    { graceMs: slowTickMs, operation },
  );
  if (dormant) return `${dormant} is not dormant yet`;
  const settings = resolveMaintenanceSettings(config);
  const removal =
    act && settings.mode === 'on' && settings.removeFinishedWorktrees ? readMaintenanceState()?.nextRemoval : undefined;
  if (!removal) return null;
  const at = new Date(removal.at).toISOString();
  return removal.at > Date.now()
    ? `the finished worktree ${removal.target} becomes removable at ${at}`
    : `the finished worktree ${removal.target}, removable since ${at}, waits for the next worktree check`;
}

function keepsServingWhenOff(attached: boolean, active: boolean, network: boolean, restarting: boolean): boolean {
  return attached || active || network || restarting || metroChildrenRun();
}

function attachedReply(attached: boolean, instance?: string): { attached?: true; instance?: string } {
  return attached ? { attached: true, ...(instance ? { instance } : {}) } : {};
}

const ownDist = () => dirname(fileURLToPath(import.meta.url));

/** The identity and modification time of this stimd's `dist` directory, which a package update changes. */
function distStamp(): string {
  try {
    const { ino, mtimeMs } = statSync(ownDist());
    return `${ino}:${mtimeMs}`;
  } catch {
    return '';
  }
}

/** The build and version this stimd's own installation holds now, which an update in place changes under it. */
function installedNow(): { build: string; version: string } | null {
  const dir = ownDist();
  const installed = stimBuildId(dir);
  if (!installed) return null;
  const version = readJsonObject(join(dir, '..', 'package.json'))?.version;
  return { build: installed, version: typeof version === 'string' ? version : installed };
}

function markDaemonFailure(
  level: Level,
  attached: boolean,
  mark: ((reason: string, cause?: unknown) => void) | null,
  why: string,
  cause?: unknown,
): void {
  if (level !== 'error') return;
  process.exitCode = 1;
  if (!attached) mark?.(why, cause);
}

function refreshRetention(retention: ReturnType<typeof followEngine>): string | null {
  try {
    retention?.record(true, workspaceEngineDirs(loadConfig()));
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function handleNetStop(
  serve: ServeOptions | undefined,
  closing: boolean,
  attached: boolean,
  end: (why: string, level: Level) => void,
  shutdown: (why: string, level: Level) => void,
  tick: () => void,
): void {
  if (!serve || closing) return tick();
  const why = 'the net thread `stim serve` started exited';
  if (attached) end(why, 'warn');
  else shutdown(why, 'warn');
}

function headroomOf(value: unknown): HeadroomRequest['headroom'] | null {
  if (
    !isJsonObject(value) ||
    !Number.isSafeInteger(value.device) ||
    Number(value.device) < 0 ||
    typeof value.freeMb !== 'number' ||
    !Number.isFinite(value.freeMb) ||
    value.freeMb < 0 ||
    typeof value.protectedRoot !== 'string' ||
    !isAbsolute(value.protectedRoot) ||
    typeof value.deadline !== 'number' ||
    !Number.isFinite(value.deadline)
  )
    return null;
  return {
    device: Number(value.device),
    freeMb: value.freeMb,
    protectedRoot: value.protectedRoot,
    deadline: value.deadline,
  };
}

const GC_LEVELS: readonly PressureLevel[] = ['normal', 'high', 'critical'];

function refusesSealedOperation(sealed: boolean, op: unknown): boolean {
  return (
    sealed &&
    [
      'op.begin',
      'net.ensure',
      'metro.ensure',
      'tunnel.ensure',
      'logs.start',
      'metro.prepare',
      'lease.prepare',
      'lease.acquire',
      'gc.run',
    ].includes(String(op))
  );
}

function endingForeground(ending: string | null, attached: boolean, error: unknown): boolean {
  return Boolean(ending || (attached && isUnverifiedCleanup(error)));
}

function handleForegroundError(
  error: unknown,
  ending: string | null,
  attached: boolean,
  end: (why: string, level: Level) => void,
  shutdown: (why: string, level: Level, cause?: unknown) => void,
): unknown {
  if (endingForeground(ending, attached, error)) {
    end('foreground cleanup could not be verified', 'error');
    return isClaimUnavailable(error) ? error : undefined;
  }
  shutdown(
    `the tick failed, so each supervisor's own idle timer takes over: ${error instanceof Error ? error.message : String(error)}`,
    'error',
    error,
  );
  return isUnverifiedCleanup(error) ? error : undefined;
}

function createNetAndLogsClose(
  net: ReturnType<typeof createNetThread>,
  logs: ReturnType<typeof createStreams>,
  handingOver: () => boolean,
): () => Promise<void> {
  let netAndLogsClose: Promise<void> | undefined;
  return (): Promise<void> => {
    netAndLogsClose ??= (async () => {
      let netFailure: unknown;
      try {
        await net.close();
      } catch (error) {
        netFailure = error;
      }
      try {
        await logs.close({ handover: handingOver() });
      } catch (error) {
        if (logs.running())
          throw Object.assign(new ClaimUnavailableError(`device log cleanup could not be verified: ${String(error)}`), {
            reportCleanup: true,
            remedy: 'Inspect the device log claim and verify its process tree has stopped.',
          });
        throw error;
      }
      if (netFailure) throw netFailure;
    })();
    return netAndLogsClose;
  };
}

function resumeLogStreams(
  logs: ReturnType<typeof createStreams>,
  log: (level: Level, event: string, msg: string) => void,
  attached: boolean,
): void {
  if (attached) return;
  try {
    logs.resume(Object.keys(loadConfig()?.projects ?? {}), stimdEnv(process.env, process.platform));
  } catch (error) {
    log(
      'warn',
      'device_log_resume_failed',
      `the config cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function attachedCleanupError(
  initial: unknown,
  background: unknown,
  results: PromiseSettledResult<unknown>[],
): unknown {
  const errors = [
    initial,
    background,
    ...results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
  ];
  return errors.find(isUnverifiedCleanup) ?? errors.find(Boolean);
}

/**
 * When the home's idle time started: the first idle tick (`since`, now when there was none) or the last contact after
 * it; null after a tick that was not idle.
 */
function idleSinceAfter(
  idle: boolean,
  streamsRunning: boolean,
  since: number | null,
  lastContact: number,
): number | null {
  return idle && !streamsRunning ? Math.max(since ?? Date.now(), lastContact) : null;
}

/** Whether a volume stimd measures is under disk pressure now, in a home with a config, where a ladder can run. */
async function underDiskPressure(): Promise<boolean> {
  const config = loadConfig();
  if (!config) return false;
  return diskPressure(await measureDisk(config), diskThresholds(config).thresholds).level !== 'normal';
}

/**
 * The next tick's interval: `tickMs` while something runs or the pressure level is above normal, except when pressure
 * alone holds a quiet home whose last ladder pass freed nothing; `slowTickMs` otherwise.
 */
function tickInterval(
  held: {
    alive: string | null;
    pending: string | null;
    streams: boolean;
    pressure: DaemonPressure;
    ladder: LadderPass | null;
  },
  tickMs: number,
  slowTickMs: number,
): number {
  if (held.alive) return tickMs;
  // @ref LLP 0021#a-detached-stimd-stays-up-15-idle-minutes-and-under-disk-pressure -- a spent ladder in a quiet home ticks slowly
  const spent = !held.pending && !held.streams && held.pressure.disk !== 'normal' && held.ladder?.freed !== true;
  return held.pressure.level !== 'normal' && !spent ? tickMs : slowTickMs;
}

/**
 * What keeps a quiet home's stimd up: its pending work, else disk pressure above normal when a config lets the ladder
 * run; null when nothing does.
 */
function quietHold(pending: string | null, pressure: DaemonPressure, config: Config | null): string | null {
  if (pending || !config || pressure.disk === 'normal') return pending;
  return `the disk pressure level is ${pressure.disk}`;
}

/** Why stimd stays up for the runs that wait on it (`waits` of them) or for the net thread; else what `otherwise` says. */
function aliveForWaiters(waits: number, netRunning: boolean, otherwise: () => string | null): string | null {
  if (waits > 0) return 'a run waits for a build slot, a test slot or a device boot';
  if (netRunning) return 'the net thread serves';
  return otherwise();
}

function resolveForeground(): void {}

async function waitForeground(done: Promise<void> | undefined, failure: () => unknown): Promise<void> {
  await done;
  const error = failure();
  if (error) throw error;
}

function refuseUnresolvedDaemonClaims(writer: { close: () => unknown }): void {
  const blocking = unresolvedStimdStartClaims();
  if (!blocking.some((claim) => claim.path.endsWith('.claim'))) return;
  writer.close();
  const refusal = unresolvedDaemonClaimsError(blocking);
  throw Object.assign(refusal, { retentionFailure: true, remedy: refusal.remedy.replace(/ and retry\.$/, '') });
}

function logKeptWorkspaces(
  kept: Map<string, string>,
  workspaces: HomePasses['workspaces'],
  log: (level: Level, event: string, msg: string, fields?: Record<string, unknown>) => void,
): void {
  for (const { path: workspace, outcome, detail } of workspaces) {
    if (outcome !== 'kept') kept.delete(workspace);
    else if (kept.get(workspace) !== detail) {
      kept.set(workspace, detail);
      log('info', 'workspace_kept', `${workspace}: ${detail}`, { workspace });
    }
  }
}

async function retainAttachedEngine(
  attached: boolean,
  log: Parameters<typeof followEngine>[0],
  cleanup: () => void,
  signal?: AbortSignal,
) {
  if (!attached) return null;
  const engine = ownStoreEngine();
  if (!engine) return null;
  let lock: Awaited<ReturnType<typeof takeLock>> = null;
  try {
    for (const until = Date.now() + 10_000; !lock && Date.now() < until;) {
      signal?.throwIfAborted();
      lock = await takeLock(engine.root, '.lock.sock');
      if (!lock) await new Promise((done) => setTimeout(done, 50));
    }
  } catch (error) {
    cleanup();
    if (
      error instanceof Error &&
      'socketPath' in error &&
      'code' in error &&
      (error.code === 'EPERM' || error.code === 'EACCES')
    )
      throw Object.assign(new Error(error.message), { code: SANDBOX_BLOCKED, engineLock: true });
    throw error;
  }
  if (!lock) {
    cleanup();
    throw Object.assign(
      new ClaimUnavailableError('could not lock the attached Stim engine store', {
        claimPath: join(engine.root, 'claims', engine.build),
      }),
      { retentionFailure: true },
    );
  }
  let retention: ReturnType<typeof followEngine> = null;
  try {
    signal?.throwIfAborted();
    requireCurrentEngine(engine);
    retention = followEngine(log, true);
    if (!retention)
      throw new ClaimUnavailableError('could not retain the attached Stim engine', {
        claimPath: join(engine.root, 'claims', engine.build),
      });
    retention.record(true, workspaceEngineDirs(loadConfig()));
    return retention;
  } catch (error) {
    retention?.release();
    cleanup();
    if (isClaimRefusal(error) || isClaimUnavailable(error)) Object.assign(error, { retentionFailure: true });
    throw error;
  } finally {
    await lock.release();
  }
}

interface StimdStartup {
  cleanup?: (error: unknown) => Promise<void>;
  signal: AbortSignal;
  finish?: () => void;
  endDeadline?: () => void;
}

interface RunStimdOptions {
  tickMs?: number;
  /**
   * The tick interval while nothing runs in the home and the pressure level is normal, or pressure alone holds a quiet
   * home whose last ladder pass freed nothing: 5 minutes.
   */
  slowTickMs?: number;
  /** How often a detached stimd checks that its `run/` directory still exists: 15 seconds, and it stops after two misses. */
  homeWatchMs?: number;
  /** The mode the starting command resolved; a later `daemon.mode` change in config can only make it stricter. */
  mode?: DaemonMode;
  /** Starts the net thread at boot with these options, for `stim serve` and a service unit. */
  serve?: ServeOptions;
  /** The Desktop key to write to `run/desktop.key` instead of a new one: the key a Stim Desktop gave on stdin. */
  desktopKey?: string;
  /** Gets the net thread's first answer to `serve`. */
  onNet?: (answer: Awaited<ReturnType<ReturnType<typeof createNetThread>['ensure']>>) => void;
  /** Whether a service unit or `stim serve` runs this stimd, which turns `engine.autoUpdate`'s `auto` on. */
  service?: boolean;
  /**
   * The label of the managed service unit that started this stimd, or that started the stimd it took the home over
   * from; its claim records it as `serviceUnit`, which `stim service install` of that label requires before stopping a
   * stimd outside the unit's job.
   */
  unit?: string;
  /**
   * Whether this stimd runs in the job of `unit`, and that job runs the engine's `bin/stimd` shim: at an engine switch or
   * a crash rollback it exits and leaves the home to the job's restart instead of starting a successor outside the job.
   */
  inJob?: boolean;
  /**
   * Bound to the process that started it (`hostStimd`): it neither follows the engine nor exits idle or under
   * `daemon.mode` off, and ends when its stdin closes or on a signal, through `endAttached`.
   */
  attached?: { handover: boolean };
  /** Whether this stimd is its process's whole job (the `__stimd` entry), so it may end the process to restart. */
  ownsProcess?: boolean;
}

/** Whether the engine's `bin/stimd` shim, which a service job runs, already starts `build`. */
function shimRuns(root: string, build: string): boolean {
  try {
    return readFileSync(join(root, 'bin', 'stimd'), 'utf8').includes(`/${build}/dist/cli.mjs`);
  } catch {
    return false;
  }
}

/** `shimRuns`, giving a flip that wrote `current.json` up to 2 s to write the shim after it. */
async function shimWritten(root: string, build: string): Promise<boolean> {
  for (const deadline = Date.now() + 2000; !shimRuns(root, build);) {
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, 50));
  }
  return true;
}

/**
 * What a boot does when its build crash-loops: with a store engine and three boots the build caused, the engine goes
 * back (`rolled-back`, and the previous build's stimd is launched); otherwise it prints and logs why it stops.
 */
async function runCrashHold(
  loop: CrashLoop,
  {
    store,
    version,
    startMode,
    serve,
    service,
    unit,
    inJob,
    checkedAt,
    log,
  }: {
    store: StoreEngine | null;
    version: string;
    startMode: DaemonMode;
    serve: ServeOptions | null;
    service: boolean;
    unit: string | undefined;
    inJob: boolean;
    checkedAt: number;
    log: (level: Level, event: string, msg: string) => unknown;
  },
): Promise<'rolled-back' | { checkedAt: number; staged: boolean }> {
  const held = store && loop.engineCaused ? await holdCrashLoop(store, version, getConfigDir()) : null;
  if (store && held && ('rolledBack' in held || 'moved' in held)) {
    const current = readRecords(store.root).current;
    log('error', 'engine_rolled_back', `${version} crashed 3 times in 10 minutes; the engine runs ${current?.version}`);
    if (current && !(inJob && shimRuns(store.root, current.dir)))
      launchStimd(
        process.env,
        startMode,
        process.platform,
        join(store.root, current.dir, 'dist', 'cli.mjs'),
        serveArgs(serve, service, unit),
      );
    return 'rolled-back';
  }
  const message =
    held && 'staged' in held
      ? `engine ${version} crashes; going back to the previous build waits for other homes' stimds to drain`
      : held && 'stop' in held
        ? held.stop
        : crashHoldRemedy(loop, store !== null);
  console.error(`stimd: ${message}`);
  log('error', 'engine_crash_hold', message);
  let checked = checkedAt;
  if (
    store &&
    autoUpdateOn(loadConfig()?.engine?.autoUpdate, readRecords(store.root).state.installedBy, service) &&
    updateDue(checked, Date.now(), ASKED_MS)
  ) {
    const line = await checkForUpdate(store, 'crash hold', process.env).catch((error: unknown) => String(error));
    log('info', 'engine_update_check', `crash hold: ${line}`);
    checked = Date.now();
  }
  return { checkedAt: checked, staged: held !== null && 'staged' in held };
}

/**
 * One resident stimd per Stim home, which returns false when another holds the home: holds the claim at `run/stimd` exclusively and the daemon claim at `daemon/claim`
 * shared, which a stim-daemon from Stim 1.40 holding it exclusively refuses; serves the CLI socket,
 * whose address it writes to `run/stimd.json`; and ticks every minute while something runs in the home or the pressure
 * level is above normal, every 5 minutes otherwise or once a quiet home's last ladder pass freed nothing, on demand,
 * and 10 seconds after it starts under disk pressure unless a tick ran first, each tick measuring once, running the activity, dormant and pressure
 * passes and writing `snapshot.json`, then, unless it exits, starting the slow passes on the passes thread unless the
 * last ones still run. A command's contact brings it back to the minute. A detached stimd exits once its ticks have
 * found for 15 minutes nothing running, no work pending (`pendingWork`), disk pressure at normal, no slow pass running
 * and no contact, when `daemon.mode` turns off, or when a tick throws, releasing its claims so each supervisor's own
 * idle timer takes over. A tick that cannot verify a child's cleanup does not end it: stimd logs `daemon_cleanup_unverified`, stays up and checks the child
 * again each tick, and releases the claims that child held once it has stopped. During shutdown it cancels the
 * dependency size scan and waits for its cleanup and for any slow pass already running.
 */
export function runStimd(options: RunStimdOptions = {}): Promise<boolean> {
  return withoutCliOperationCache(async () => {
    const netEnv = { ...process.env };
    const toolchainErrors: string[] = [];
    try {
      Object.assign(process.env, discoverToolchain(process.env).env);
    } catch (error) {
      toolchainErrors.push(errorText(error));
    }
    const controller = new AbortController();
    const startup: StimdStartup = { signal: controller.signal };
    if (options.attached) {
      const abort = () => controller.abort();
      process.stdin.once('end', abort).once('error', abort);
      process.stdin.resume();
      startup.finish = () => process.stdin.off('end', abort).off('error', abort);
    }
    try {
      return await runStimdInner(options, startup, netEnv, toolchainErrors);
    } catch (error) {
      await startup.cleanup?.(error);
      throw error;
    } finally {
      startup.endDeadline?.();
      startup.finish?.();
    }
  });
}

async function runStimdInner(
  {
    tickMs = TICK_MS,
    slowTickMs = tickMs * SLOW_TICKS,
    homeWatchMs = HOME_WATCH_MS,
    mode: startMode = daemonMode({}),
    serve,
    desktopKey,
    onNet,
    service = serve !== undefined,
    unit,
    inJob = false,
    attached,
    ownsProcess,
  }: RunStimdOptions,
  startup: StimdStartup,
  netEnv: NodeJS.ProcessEnv,
  toolchainErrors: string[],
): Promise<boolean> {
  const identity = stimBuild();
  const build = stimdBuildId();
  const configAtStart = configuredDaemonMode();
  const effectiveMode = () => {
    const configured = configuredDaemonMode();
    const base = configured === configAtStart ? startMode : stricterDaemonMode(startMode, configured ?? 'on');
    const leftover = leftoverDaemonCap();
    return leftover ? stricterDaemonMode(base, leftover) : base;
  };
  const started = performance.now();
  const startedAt = new Date().toISOString();
  mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
  mkdirSync(stimdRunDir(), { recursive: true, mode: 0o700 });
  const previousRun = previousRunId(daemonNdjsonFile());
  const writer = createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES, reportFailures: true });
  const daemonRunId = currentRunId();
  const inDaemonContext = AsyncLocalStorage.snapshot();
  const writeLog = (level: Level, event: string, msg: string, fields: Record<string, unknown> = {}) =>
    writer.write({ src: 'stimd', level, event, msg, ...fields });
  const log = (level: Level, event: string, msg: string, fields: Record<string, unknown> = {}) => {
    const written = writeLog(level, event, msg, fields);
    if (written) flushDiskFull();
    const full = !written && isDiskFull(writer.lastError);
    if (event !== 'disk_full' && (full || isDiskFull(msg)))
      reportDiskFull(
        full ? 'appending to daemon.ndjson' : event,
        full ? daemonNdjsonFile() : (/'(\/[^']+)'/.exec(msg)?.[1] ?? getConfigDir()),
        (text, extra) => writeLog('warn', 'disk_full', text, extra),
      );
    return written;
  };
  toolchainErrors.forEach((message) => log('warn', 'toolchain_discovery_failed', message));
  setReportChildLog(log);
  watchStorage();
  const path = stimdSocket();
  const bootAt = Date.now();
  const leftover = readClaimSet(stimdClaimRoot()).dead;
  const updateCheckedAt = Math.max(0, ...leftover.map((holder) => Number(holder.details.updateCheckedAt) || 0));
  const details = {
    socket: path,
    mode: effectiveMode(),
    build,
    version: identity.version,
    bootAt,
    updateCheckedAt,
    ...attachedReply(attached !== undefined),
    ...(unit ? { serviceUnit: unit } : {}),
    ...sandboxDetail(),
  };
  const lifetime = stimdLifetime(attached !== undefined, identity.version);
  const instance = randomUUID();
  refuseUnresolvedDaemonClaims(writer);
  let own = await takeClaim(stimdClaimRoot(), 'exclusive', 'stimd', details, lifetime.retries(CLAIM_TRIES));
  if (!own) {
    log('debug', 'stimd_claim_held', 'another stimd holds this Stim home; exiting');
    writer.close();
    const answer = attached ? await waitForStimdHello() : null;
    if (answer)
      await new Promise<void>((done) =>
        process.stdout.write(`${JSON.stringify({ op: `attached-${answer}` })}\n`, () => done()),
      );
    return false;
  }
  let keepOwn = false;
  let startupClaim: ClaimHandle | null = null;
  let startupFollower: ReturnType<typeof followEngine> = null;
  let startupRetention: ReturnType<typeof followEngine> = null;
  const thisBoot = { at: bootAt, pid: process.pid, build };
  const keepClaim = () => {
    keepOwn = true;
    try {
      if (own) own = updateClaimDetails(own, { ...details, kept: true }) ?? own;
    } catch (error) {
      log('warn', 'stimd_claim_keep_failed', errorText(error));
    }
  };
  // @ref LLP 0021#every-abnormal-boot-has-a-cause -- a refusal is no crash, and a death with no evidence blames no build
  const recordBoot = (
    reason: string,
    cause?: unknown,
    kind: 'engine' | 'unknown' = 'engine',
  ): 'recorded' | 'refusal' => {
    const failure = classifyFailure(cause);
    if (failure.kind === 'refusal') {
      log(
        'warn',
        'startup_refused',
        cause instanceof Error && !reason.includes(cause.message) ? `${reason}: ${cause.message}` : reason,
      );
      return 'refusal';
    }
    const home = failure.kind === 'home' ? failure.remedy : undefined;
    if (!recordAbnormalBoot(thisBoot, reason, home ? 'home' : kind, home))
      log('warn', 'stimd_boots_failed', 'the boot could not be recorded in the boots file');
    return 'recorded';
  };
  startup.cleanup = async (error) => {
    startupRetention?.release();
    startupFollower?.release();
    if (isUnverifiedCleanup(error)) keepClaim();
    else {
      if (attached === undefined) recordBoot(`startup failed: ${errorText(error)}`, error);
      releaseClaim(startupClaim);
      releaseClaim(own);
    }
    markAbnormal = null;
    await writer.close();
  };
  let refused = false;
  markAbnormal = (reason, cause, kind) => {
    if (!own || keepOwn || refused) return;
    refused = recordBoot(reason, cause, kind) === 'refusal';
    keepClaim();
  };
  rmSync(stimdSuccessorMissingFile(), { force: true });
  recordLostPredecessors(leftover, log);
  const history = readStimdBoots();
  const loop = crashLoop(history, build, bootAt);
  if (loop && attached === undefined) {
    const held = await runCrashHold(loop, {
      store: lifetime.detachedOnly(ownStoreEngine),
      version: identity.version,
      startMode,
      serve: serve ?? null,
      service,
      unit,
      inJob,
      checkedAt: updateCheckedAt,
      log,
    });
    markAbnormal = null;
    if (held === 'rolled-back') {
      releaseClaim(own);
      writer.close();
      return false;
    }
    own = updateClaimDetails(own, { ...details, kept: true, updateCheckedAt: held.checkedAt }) ?? own;
    writer.close();
    return true;
  }
  try {
    updateBoot(bootAt, process.pid, () => thisBoot);
  } catch (error) {
    log('warn', 'stimd_boots_failed', error instanceof Error ? error.message : String(error));
  }
  startup.signal.throwIfAborted();
  // compat C22 until 2.1.0
  // @ref LLP 0015#a-stim-daemon-from-before-20-is-taken-over -- only a verified 1.40 stim-daemon of this home is signalled
  let claim = await claimAfterLegacyDaemon(log, () => takeClaim(daemonClaimRoot(), 'shared', 'stimd', details));
  // compat end
  startupClaim = claim;
  startup.signal.throwIfAborted();
  if (!claim) {
    releaseClaim(own);
    log('warn', 'stimd_claim_held', daemonClaimRefusal());
    writer.close();
    return false;
  }
  let keepDaemon = false;
  readoptJournal(log);
  const follower = lifetime.detachedOnly(() => followEngine(log));
  startupFollower = follower;
  follower?.record(false, workspaceEngineDirs(loadConfig()));
  const retention = await retainAttachedEngine(
    attached !== undefined,
    log,
    () => {
      releaseClaim(claim);
      releaseClaim(own);
      writer.close();
    },
    startup.signal,
  );
  startupRetention = retention;
  startup.signal.throwIfAborted();
  process.title = 'stimd';
  void keepHostCurrent(log);
  const key = writeDesktopKey(desktopKey);
  const script = realpathSync(process.argv[1] ?? '');
  /** The offloads, hosted device sessions and workspace actions under way in the net thread, which a takeback waits for. */
  let netBusy = 0;
  let pendingNetRestart: (() => Promise<unknown> | undefined) | undefined;
  const net = createNetThread(
    log,
    (failure) => {
      lastContact = Date.now();
      if (failure) {
        failBackground(failure, 'net cleanup could not be verified');
        return;
      }
      if (restartingNet) return;
      netGone();
    },
    (why) => maybeUpdate(why, ASKED_MS),
    (count) => {
      netBusy = count;
      if (count === 0) {
        if (pendingNetRestart) netTurns = netTurns.then(() => pendingNetRestart?.()).catch(() => undefined);
        void checkEngine();
      }
    },
    netEnv,
  );
  let restartingNet = false;
  const netAskers = new Set<Socket>();
  let takeBack = false;
  let takeBackAt = 0;
  const jobWaiters = new Map<Socket, string>();
  const netGone = () => {
    pendingNetRestart = undefined;
    recordNet(null);
    netBusy = 0;
    for (const socket of netAskers) socket.end();
    netAskers.clear();
    handleNetStop(serve, closing, attached !== undefined, requestEnd, shutdown, requestTick);
  };
  let netTurns: Promise<unknown> = Promise.resolve();
  let updating: Promise<void> | null = null;
  const maybeUpdate = (why: string, everyMs?: number) => {
    if (!follower || updating || closing) return;
    try {
      const config = loadConfig();
      const on = autoUpdateOn(
        config?.engine?.autoUpdate,
        readRecords(follower.engine.root).state.installedBy,
        service || serviceListening,
      );
      const due = updateDue(lastUpdateCheck(follower.engine.root), Date.now(), everyMs ?? updateCheckMs(config));
      if (!on || !due) return;
    } catch {
      return;
    }
    const engine = follower.engine;
    updating = checkForUpdate(engine, why, process.env)
      .then(
        (line) => log('info', 'engine_update_check', `${why}: ${line}`),
        (error: unknown) =>
          log('warn', 'engine_update_failed', `${why}: ${error instanceof Error ? error.message : String(error)}`),
      )
      .finally(() => {
        updating = null;
        void checkEngine();
      })
      .then(() => undefined);
  };
  const netOptions = (fields: Partial<NetOptions>): NetOptions => ({
    port: DEFAULT_SERVER_PORT,
    extraEnv: [],
    pathPrepend: [],
    loopbackOnly: false,
    shareOnly: false,
    attached: attached !== undefined,
    ...fields,
    desktopKey: key,
    script,
  });
  const logs = createStreams(
    (message) => log('warn', 'device_logs', message),
    log,
    () => reportUnverified(),
  );
  const threads = createThreadTable(
    log,
    (error) => failBackground(error, 'a thread cleanup could not be verified'),
    () => queueTrashDrain(),
    (cleanup) => {
      if (!claim) return;
      try {
        claim = updateClaimDetails(claim, { ...claim.details, cleanup }) ?? claim;
      } catch (error) {
        log('warn', 'daemon_queue_report_failed', error instanceof Error ? error.message : String(error));
      }
    },
  );
  let backgroundFailure: unknown;
  const cleanups = createCleanupWatch(log);
  const reportUnverified = () => {
    if (!claim) return;
    const { unverified: previous, unverifiedConsoles: previousConsoles, ...kept } = claim.details;
    const unverified = cleanups.entries();
    const unverifiedConsoles = logs.unverifiedConsoles();
    if (
      JSON.stringify(unverified) === JSON.stringify(previous ?? []) &&
      JSON.stringify(unverifiedConsoles) === JSON.stringify(previousConsoles ?? [])
    )
      return;
    try {
      claim =
        updateClaimDetails(claim, {
          ...kept,
          ...(unverified.length ? { unverified } : {}),
          ...(unverifiedConsoles.length ? { unverifiedConsoles } : {}),
        }) ?? claim;
    } catch (error) {
      log(
        'warn',
        'daemon_cleanup_report_failed',
        `could not record unverified cleanup in the daemon claim: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const contain = (error: unknown): boolean => {
    if (!cleanups.contain(error, endingNow())) return false;
    reportUnverified();
    return true;
  };
  const lane = createPassesLane(threads, log, (error) => {
    if (contain(error)) return true;
    failBackground(error, 'background cleanup could not be verified');
    return false;
  });
  const statuses = createStatusSnapshots(log, join(daemonDir(), 'status-cwds.json'));
  let dependencyScanAt = -Infinity;
  let dependencyWork: Promise<void> | undefined;
  const startMeasureJob = (input: { cwd: string; buildEnd?: BuildEndMarker[] }, failedEvent: string): Promise<void> => {
    const work = threads
      .run('measure', input)
      .then(() => undefined)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (isUnverifiedCleanup(error) && !contain(error))
          failBackground(error, 'dependency cleanup could not be verified');
        if (message !== 'aborted') log('warn', failedEvent, message);
      })
      .finally(() => {
        dependencyWork = undefined;
      });
    dependencyWork = work;
    return work;
  };
  const loopDelay = monitorEventLoopDelay();
  loopDelay.enable();
  const waiters: Record<Resource, Socket[]> = { build: [], boot: [], test: [] };
  const wokenAt = new WeakMap<Socket, number>();
  let tickReplies: Socket[] = [];
  let lastSnapshot: DaemonSnapshot | null = null;
  const previousSnapshot = readDaemonSnapshot();
  let recent: DaemonRecentAction[] = previousSnapshot?.recent ?? [];
  let lastContact = Date.now();
  let closing = false;
  let tickRequested = false;
  let interrupt: (() => void) | null = null;
  let hasten: (() => void) | null = null;
  const requestTick = () => {
    tickRequested = true;
    interrupt?.();
  };
  const drop = (socket: Socket) => {
    for (const list of Object.values(waiters)) {
      const at = list.indexOf(socket);
      if (at >= 0) list.splice(at, 1);
    }
    tickReplies = tickReplies.filter((entry) => entry !== socket);
  };
  const wakeOldest = (resource: Resource) => {
    const now = Date.now();
    const next = waiters[resource].find((waiter) => now - (wokenAt.get(waiter) ?? 0) >= WAKE_GRACE_MS);
    if (!next) return;
    wokenAt.set(next, now);
    next.write(`${JSON.stringify({ op: OPS[resource].changed })}\n`);
  };
  const open = new Set<Socket>();
  const ops = new Map<Socket, 'pinned' | 'waiting'>();
  const gcRequests = new Set<Promise<unknown>>();
  let trashDrain: Promise<void> | null = null;
  let trashAgain = false;
  const queueTrashDrain = () => {
    if (!maintenanceAllowed()) return;
    if (trashDrain) {
      trashAgain = true;
      return;
    }
    trashAgain = false;
    const work = threads.drainTrash(lastSnapshot?.pressure?.level === 'critical').catch((error: unknown) => {
      if (isUnverifiedCleanup(error) && !contain(error)) failBackground(error, 'trash cleanup could not be verified');
      else log('warn', 'item_trash_failed', error instanceof Error ? error.message : String(error));
    });
    trashDrain = work;
    gcRequests.add(work);
    void work.finally(() => {
      gcRequests.delete(work);
      trashDrain = null;
      if (trashAgain) queueTrashDrain();
      if (effectiveMode() === 'off') requestTick();
      void checkEngine();
    });
  };
  const gcDetached = new WeakSet<Socket>();
  const itemCancels = new WeakMap<Socket, () => void>();
  const logsRunning = () => logs.running() || logs.ownedRunning();
  const hasOffWork = () =>
    Boolean(
      cleanups.pending() ||
      logs.running() ||
      logs.ownedRunning() ||
      keepsServingWhenOff(
        lifetime.keepsServingWhenOff,
        ops.size > 0 || gcRequests.size > 0,
        Boolean(net.running()),
        restartingNet,
      ),
    );
  const opContexts = new Map<Socket, Invocation & { workspace: string }>();
  const opControllers = new Map<Socket, AbortController>();
  const opTokens = new Map<string, Socket>();
  const leaseTickets = createLeaseTickets(
    (message) => log('warn', 'device_lease_release_failed', message),
    ({ waitMs, outcome }) =>
      inDaemonContext(() =>
        log('info', 'device_lease_acquire', 'device lease acquisition finished', {
          runId: daemonRunId,
          operation: 'lease.acquire',
          waitMs,
          outcome,
        }),
      ),
  );
  const metroTickets = createMetroTickets(log);
  const socketTokens = new WeakMap<Socket, string>();
  const opCommands = new WeakMap<Socket, string>();
  let ending: string | null = null;
  let endingLevel: Level = 'info';
  let attachedEnding: Promise<void> | undefined;
  let shutdownDone: Promise<void> | undefined;
  let writerDone: Promise<void> | undefined;
  let relaunchDone: Promise<void> | undefined;
  let handingOver = false;
  const foregroundAbort = new AbortController();
  // @ref LLP 0018#the-filesystem-history-reader -- unread output replays from the last acknowledged cursor
  const filesystemHistory = startHistoryFeed({
    ...packagedHistoryHelper(),
    dirty: (roots, at) => threads.dirty(roots, at),
    log: (reason) => log('debug', 'gc_history_fallback', reason),
  });
  let historyRootsWork: Promise<void> | undefined;
  let markObservation: GcMarkHealth | undefined;
  let markHistory: { config: string; known: string[]; holders: HolderMarkScope[]; at: number } | null = null;
  let markRequest: ReturnType<typeof threads.marks> | null = null;
  const cancelMarks = () => markRequest?.leave();
  const refreshMarks = ({ config, pressure, measured }: HomePasses) => {
    if (pressure.level !== 'normal' || effectiveMode() !== 'on' || handoverWaiting()) {
      cancelMarks();
      return;
    }
    if (!config || markRequest || !maintenanceAllowed()) return;
    const priorMarks = markHistory;
    const holders = priorMarks?.config === JSON.stringify(config) ? priorMarks.holders : [];
    const request = threads.marks({
      config,
      known: priorMarks?.known ?? [],
      holders,
      at: priorMarks?.at ?? 0,
      intervalMs: interval,
      devices: measured.devices,
      simsFailed: measured.sims === null,
    });
    markRequest = request;
    const work = request.result
      .catch((error: unknown) => {
        if (isUnverifiedCleanup(error) && !contain(error))
          failBackground(error, 'mark refresh cleanup could not be verified');
        else log('debug', 'gc_mark_refresh_failed', errorText(error));
      })
      .finally(() => {
        gcRequests.delete(work);
        markRequest = null;
        if (effectiveMode() === 'off') requestTick();
        void checkEngine();
      });
    gcRequests.add(work);
  };
  const refreshHistory = (config: Config | null) => {
    if (!config || historyRootsWork) return;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      markObservation = { at: Date.now(), state: 'unavailable', stale: [] };
      markHistory = null;
    }, 3000);
    historyRootsWork = threads
      .history(config, effectiveMode())
      .then(({ roots, marks, holders }) => {
        clearTimeout(timer);
        if (!timedOut) {
          markObservation = marks;
          markHistory =
            roots === null
              ? null
              : {
                  config: JSON.stringify(config),
                  known: roots.map(({ root }) => root),
                  holders: holders ?? [],
                  at: marks.at,
                };
        }
        return maintenanceAllowed() && roots !== null ? filesystemHistory.update(roots) : undefined;
      })
      .catch((error: unknown) => {
        if (isUnverifiedCleanup(error) && !contain(error))
          failBackground(error, 'filesystem history cleanup could not be verified');
        markObservation = { at: Date.now(), state: 'unavailable', stale: [] };
        markHistory = null;
        if (maintenanceAllowed()) log('debug', 'gc_history_refresh_failed', errorText(error));
      })
      .finally(() => {
        clearTimeout(timer);
        historyRootsWork = undefined;
      });
  };

  let foregroundDone: Promise<void> | undefined;
  let foregroundFailure: unknown;
  let admissionRevision = 0;
  let sealed = false;
  let attachedWatchdog: NodeJS.Timeout | undefined;
  const maintenanceAllowed = () => !closing && !ending;
  const endingNow = () => attached !== undefined || !maintenanceAllowed();
  let engineDirs: string[] = [];
  try {
    if (follower) engineDirs = workspaceEngineDirs(loadConfig());
  } catch {}
  let netServes: ServeOptions | null = serve ?? null;
  /** Whether Stim Desktop's ask started the net thread, which a service's ask on other options does not replace (#5095). */
  let netForDesktop = false;
  let serviceNet = service;
  let serviceListening = false;
  const writeRecord = (netPort: number | null) =>
    writeAtomic(stimdRecordFile(), {
      format: RECORD_FORMAT,
      pid: process.pid,
      socket: path,
      build,
      version: identity.version,
      netPort,
    });
  const recordNet = (netPort: number | null) => {
    try {
      if (!closing && readJsonObject(stimdRecordFile())?.pid === process.pid) writeRecord(netPort);
    } catch {}
  };
  const ensureNet = (options: NetOptions) =>
    net.ensure(options).then((answer) => {
      if (answer.listening) recordNet(answer.port);
      return answer;
    });
  let restartWhy: string | null = null;
  let switchedTo: { build: string; version: string; job?: true } | null = null;
  let updatedInPlace: { build: string; version: string } | null = null;
  let buildGone = false;
  const goneHeld = (): boolean => {
    if (!buildGone) return false;
    const listener = net.running();
    return (listener !== null && !listener.shareOnly) || metroRootsEndingWithStimd().length > 0;
  };
  let cliCheck: { stamp: string; cli?: string } | null = null;
  const ownCli = (): { cli?: string } => {
    const stamp = distStamp();
    if (cliCheck?.stamp !== stamp)
      cliCheck = { stamp, ...(installedNow()?.build === build ? { cli: spawnEntry('cli') } : {}) };
    return cliCheck.cli ? { cli: cliCheck.cli } : {};
  };
  const checkedClients = new Map<string, string>();
  const noteClientBuild = (client: unknown, clientVersion: unknown) => {
    if (follower || attached || service || updatedInPlace || typeof client !== 'string') return;
    const stamp = distStamp();
    if (checkedClients.get(client) === stamp) return;
    checkedClients.set(client, stamp);
    const now = installedNow();
    if (now?.build !== client) {
      // @ref LLP 0021#a-stimd-whose-build-left-the-disk -- it leaves the home to the next client build once idle
      if (existsSync(ownDist())) return;
      buildGone = true;
      updatedInPlace = { build: client, version: typeof clientVersion === 'string' ? clientVersion : client };
      log(
        'info',
        'stimd_build_gone',
        `this stimd's build is no longer on disk; leaving the home to build ${client} once the commands it serves end`,
      );
      return;
    }
    updatedInPlace = now;
    log(
      'info',
      'stimd_install_updated',
      `this stimd's installation now holds ${now.version} (${now.build}); restarting on it once the commands it serves end`,
    );
  };
  let heldSwitch = false;
  const hasActiveCommands = () => ops.size > 0 || gcRequests.size > 0;
  const contactedOrBusy = () =>
    hasActiveCommands() || net.running() !== null || tickReplies.length > 0 || Date.now() - lastContact < tickMs;
  const pinned = (): boolean =>
    Boolean(backgroundFailure) ||
    cleanups.pending() ||
    metroCleanupPending() ||
    metroRootsEndingWithStimd().length > 0 ||
    [...ops.values()].includes('pinned') ||
    gcRequests.size > 0 ||
    listBuildSlots().some((slot) => slot.alive && slot.client !== null) ||
    (net.running() !== null && readHostedSessions().some(hostedNativeWork));
  const pinnedBy = (): string[] => {
    const devServers = metroRootsEndingWithStimd();
    const why = [
      ...(backgroundFailure ? ['a background failure'] : []),
      ...(cleanups.pending() ? ['a pending cleanup'] : []),
      ...(metroCleanupPending() ? ['a pending dev server cleanup'] : []),
      ...(devServers.length > 0 ? [`dev servers in ${devServers.join(', ')}`] : []),
      ...[...ops].filter(([, state]) => state === 'pinned').map(([socket]) => opCommands.get(socket) ?? 'a command'),
      ...(gcRequests.size > 0 ? [gcRequests.size === 1 ? 'a gc request' : `${gcRequests.size} gc requests`] : []),
    ];
    if (why.length > 0) return why;
    const offloaded = listBuildSlots()
      .filter((slot) => slot.alive && slot.client !== null)
      .map((slot) => `an offloaded build for ${slot.client}`);
    return offloaded.length > 0 ? offloaded : ['hosted native work'];
  };
  const failBackground = (error: unknown, why: string) => {
    backgroundFailure = error;
    if (attached === undefined) recordBoot(why, error);
    keepClaim();
    keepDaemon = true;
    (retention ?? follower)?.record(true, [...engineDirs, ...metroEngineDirs(), ...logs.engineDirs()]);
    if (attached) requestEnd(why, 'error');
    else shutdown(why, 'error');
  };
  const refuseClient = (socket: Socket, message: Record<string, unknown>) => {
    if (message.kind !== 'desktop') noteClientBuild(message.build, message.version);
    const handover =
      updatedInPlace?.build === message.build && !goneHeld()
        ? {
            handover: true,
            ...(net.running()?.shareOnly
              ? { heldBy: 'shares' }
              : metroRootsEndingWithStimd().length > 0
                ? { heldBy: 'dev-servers', workspaces: metroRootsEndingWithStimd() }
                : {}),
          }
        : {};
    socket.end(
      `${JSON.stringify({ op: 'engine-changed', build, ...lifetime.refusal, pid: process.pid, ...(switchedTo ? {} : ownCli()), ...handover, ...switchedTo })}\n`,
    );
    void checkEngine();
  };
  // @ref LLP 0001#stimd-keeps-the-gc-report-fresh -- a pending restart or engine switch cancels the mark refresh
  const handoverWaiting = () => Boolean(restartWhy || updatedInPlace || heldSwitch);
  const checkEngine = async (): Promise<void> => {
    if (handoverWaiting()) cancelMarks();
    if (
      restartWhy &&
      !closing &&
      !ending &&
      !switchedTo &&
      !hasActiveCommands() &&
      !pinned() &&
      !net.running()?.shareOnly &&
      !(takeBack && (netBusy > 0 || Date.now() < takeBackAt))
    ) {
      log('info', 'service_restart', restartWhy);
      // @ref LLP 0009#service-and-engine-updates -- the job resumes the device log streams of the stimd it takes back from
      if (takeBack) handingOver = true;
      if (attached) requestEnd(restartWhy);
      else shutdown(restartWhy);
      return;
    }
    if (buildGone && !switchedTo && existsSync(ownDist())) {
      buildGone = false;
      updatedInPlace = null;
      checkedClients.clear();
      log('info', 'stimd_build_back', "this stimd's build is on disk again; it keeps the home");
    }
    if (
      !follower &&
      updatedInPlace &&
      !switchedTo &&
      !closing &&
      !hasActiveCommands() &&
      !pinned() &&
      !net.running()?.shareOnly &&
      !(buildGone && netBusy > 0) &&
      !goneHeld()
    ) {
      relaunchDone = relaunch(updatedInPlace, buildGone ? null : spawnEntry('cli')).catch(relaunchFailed);
    }
    if (!follower || switchedTo || closing) return;
    let next: Awaited<ReturnType<typeof follower.check>>;
    try {
      const isPinned = pinned();
      follower.record(
        isPinned,
        [...engineDirs, ...metroEngineDirs(), ...logs.engineDirs()],
        isPinned ? pinnedBy() : [],
      );
      next = await follower.check(pinned);
    } catch (error) {
      log('warn', 'engine_check_failed', error instanceof Error ? error.message : String(error));
      return;
    }
    if (!next || switchedTo || closing) return;
    if (!heldSwitch) logEngineSwitch(follower.engine, next);
    if (!pinned()) {
      relaunchDone = relaunch(next, join(follower.engine.root, next.build, 'dist', 'cli.mjs')).catch(relaunchFailed);
    } else if (!heldSwitch) {
      heldSwitch = true;
      cancelMarks();
      log(
        'warn',
        'engine_switch_pinned',
        `the engine switched to ${next.version} under pinned work; relaunching after it`,
      );
    }
  };
  const logEngineSwitch = (engine: StoreEngine, next: { build: string; version: string }) => {
    const { setBy, pinReason } = engineSetBy(engine);
    const downgrade = (compareVersions(next.version, identity.version) ?? 0) < 0;
    log(
      downgrade ? 'warn' : 'info',
      'engine_switched',
      `the engine switched from ${identity.version} to ${next.version} (${next.build}), set by ${setBy ?? 'an unrecorded request'}${pinReason ? ` (${pinReason})` : ''}${downgrade ? '; a downgrade' : ''}`,
      {
        from: identity.version,
        to: next.version,
        build: next.build,
        setBy,
        ...(pinReason ? { pinReason } : {}),
        downgrade,
      },
    );
  };
  // @ref LLP 0021#a-handover-with-no-successor -- log it and leave the marker a client starts a stimd for
  const successorMissing = (next: { build: string; version: string }, reason: string, level: Level = 'error') => {
    log(level, 'successor_missing', `no stimd of ${next.version} (${next.build}) took this Stim home: ${reason}`);
    try {
      writeAtomic(stimdSuccessorMissingFile(), { at: Date.now(), pid: process.pid, build: next.build, reason });
    } catch {}
  };
  const relaunchFailed = (error: unknown): void => {
    log(
      'error',
      'relaunch_failed',
      `the handover failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  };
  const relaunch = async (next: { build: string; version: string }, entry: string | null) => {
    switchedTo = next;
    // @ref LLP 0009#service-and-engine-updates -- a service unit's stimd hands over through the unit's job
    const waiter = [...jobWaiters].find(([socket]) => !socket.destroyed)?.[1];
    const candidate = (inJob ? unit : undefined) ?? waiter ?? null;
    const job =
      candidate && follower !== null && (await shimWritten(follower.engine.root, next.build)) ? candidate : null;
    if (job) switchedTo = { ...next, job: true };
    const changed = `${JSON.stringify({ op: 'engine-changed', ...switchedTo, pid: process.pid })}\n`;
    for (const list of [waiters.build, waiters.boot, waiters.test, tickReplies]) list.length = 0;
    for (const socket of open) socket.end(changed);
    const running = net.running();
    const carried = running && netServes ? { ...netServes, shareOnly: running.shareOnly } : null;
    const why = `the engine switched to ${next.version} (${next.build})`;
    handingOver = true;
    shutdown(why);
    await shutdownDone;
    if (job) {
      log(
        keepOwn ? 'warn' : 'info',
        'successor_job',
        `the ${job} job starts the stimd of ${next.version} (${next.build})${keepOwn ? '; this stimd kept its claim because its cleanup was not verified' : ''}`,
      );
      return;
    }
    const missing = (reason: string) => successorMissing(next, reason);
    if (keepOwn) return missing('its cleanup was not verified, so no successor was started');
    if (entry === null)
      return successorMissing(
        next,
        "this stimd's build is no longer on disk, so the waiting command starts one",
        'info',
      );
    try {
      launchStimd(process.env, startMode, process.platform, entry, serveArgs(carried, service || serviceNet, unit));
    } catch (error) {
      return missing(`the launch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const launchedAt = Date.now();
    for (const deadline = launchedAt + SUCCESSOR_BIND_MS; Date.now() < deadline;) {
      const record = readJsonObject(stimdRecordFile());
      if (record?.build === next.build && record.pid !== process.pid) {
        log('info', 'successor_bound', `the stimd of ${next.version} bound after ${Date.now() - launchedAt}ms`, {
          pid: record.pid,
          ms: Date.now() - launchedAt,
        });
        return;
      }
      await new Promise((done) => setTimeout(done, 20));
    }
    missing(`it did not bind within ${SUCCESSOR_BIND_MS / 1000} s`);
  };
  const requestGc = (
    socket: Socket,
    params: Record<string, unknown>,
    reply: (fields: Record<string, unknown>) => void,
  ) => {
    const level = GC_LEVELS.find((entry) => entry === params.level);
    if ('item' in params && !validGcItem(params.item)) {
      socket.end(
        `${JSON.stringify({ op: 'error', code: 'STIM_BAD_ARG', message: 'item names no cleanup item.', remedy: 'Choose an item from the storage report.' })}\n`,
      );
      return;
    }
    const headroom = headroomOf(params.headroom);
    if ('headroom' in params && (!headroom || 'item' in params)) {
      socket.end(
        `${JSON.stringify({ op: 'error', code: 'STIM_BAD_ARG', message: 'Invalid build headroom request.' })}\n`,
      );
      return;
    }
    if (headroom && effectiveMode() === 'off') {
      socket.end(`${JSON.stringify({ op: 'gc.done', headroom: true })}\n`);
      return;
    }
    const item = validGcItem(params.item) ? params.item : undefined;
    // @ref LLP 0001#every-gc-joins-a-pass-under-way -- every acting gc runs on the passes thread
    ops.set(socket, 'pinned');
    opCommands.set(socket, headroom ? 'build headroom' : item ? 'deleteGarbageItem' : 'stim gc');
    const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
    const asked = headroom
      ? threads.headroom({ headroom, cwd, act: effectiveMode() === 'on' })
      : item
        ? threads.item({ item, client: 'desktop', cwd }, (stream, text) => reply({ op: 'gc.output', stream, text }))
        : threads.gc(
            {
              ...(level ? { level } : {}),
              client: params.client === 'desktop' ? 'desktop' : 'manual',
              ...(params.walkUnknown === false ? { walkUnknown: false } : {}),
              // @ref LLP 0001#a-gc-pass-does-not-depend-on-the-directory-it-runs-from -- a pass's children run from stimd's directory
              cwd: process.cwd(),
            },
            (action) => reply({ op: 'gc.action', action }),
            params.progress === true ? (stream, text) => reply({ op: 'gc.output', stream, text }) : undefined,
          );
    if (item || headroom) itemCancels.set(socket, asked.leave);
    // @ref LLP 0001#every-gc-joins-a-pass-under-way -- a detached request leaves its pass running
    socket.once('close', () => {
      if (item || headroom || !gcDetached.has(socket)) asked.leave();
      if (effectiveMode() === 'off') requestTick();
    });
    const settled = asked.result.then(
      () => undefined,
      () => undefined,
    );
    gcRequests.add(settled);
    void settled.finally(() => {
      gcRequests.delete(settled);
      itemCancels.delete(socket);
      if (effectiveMode() === 'off') requestTick();
      void checkEngine();
    });
    void asked.result
      .then(
        (result) => ({ op: 'gc.done', ...result }),
        (error: unknown) => {
          if (isUnverifiedCleanup(error) && !contain(error)) failBackground(error, 'gc cleanup could not be verified');
          return {
            op: 'error',
            code: error instanceof Error && 'code' in error ? error.code : 'STIM_RUN_FAILED',
            message: error instanceof Error ? error.message : String(error),
            remedy: error instanceof Error && 'remedy' in error ? error.remedy : 'Run the command again.',
          };
        },
      )
      .then((answer) => socket.end(`${JSON.stringify(answer)}\n`));
  };
  const server = createServer((socket) => {
    markSegment('connection');
    open.add(socket);
    void checkEngine();
    socket.once('close', () => open.delete(socket));
    let buffer = Buffer.alloc(0);
    let framed = false;
    let kind: unknown;
    let contacts = true;
    socket.on('error', () => drop(socket));
    socket.on('close', () => {
      markSegment('connection closed');
      drop(socket);
      opContexts.delete(socket);
      const token = socketTokens.get(socket);
      if (token) opTokens.delete(token);
      opControllers.get(socket)?.abort();
      leaseTickets.drop(socket);
      metroTickets.drop(socket);
      opControllers.delete(socket);
      if (ops.delete(socket)) void checkEngine();
    });
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let end = buffer.indexOf(10); end >= 0; end = buffer.indexOf(10)) {
        const line = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 1);
        let message: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          message = isJsonObject(parsed) ? parsed : {};
        } catch {
          socket.destroy();
          return;
        }
        if (closing) {
          socket.destroy();
          return;
        }
        const reply = (fields: Record<string, unknown>) => socket.write(`${JSON.stringify(fields)}\n`);
        if (!framed) {
          if (message.kind === 'probe') {
            reply({ op: 'probe', pid: process.pid, build });
            socket.end();
            return;
          }
          // compat C26 permanent
          if (message.kind !== 'cli' && message.kind !== 'api' && message.kind !== 'desktop') {
            reply({ op: 'error', code: 'unknown-kind', message: 'the first frame names no client kind' });
            socket.end();
            return;
          }
          // @ref LLP 0012#use-the-engine-that-owns-the-home -- Desktop follows the resident engine
          if (switchedTo || (message.kind !== 'desktop' && message.build !== build)) {
            refuseClient(socket, message);
            return;
          }
          // compat end
          framed = true;
          kind = message.kind;
          contacts = message.net !== true;
          if (kind === 'desktop') maybeUpdate('Stim Desktop connected', ASKED_MS);
          if (contacts) lastContact = Date.now();
          reply({ op: 'hello', kind: 'stimd', pid: process.pid, build, version: identity.version });
          continue;
        }
        if (contacts) lastContact = Date.now();
        const { op } = message;
        markSegment(typeof op === 'string' ? `op ${op.slice(0, 40)}` : 'op');
        if (refusesSealedOperation(sealed, op)) {
          socket.end(
            `${JSON.stringify({ op: 'error', code: 'daemon-ending', message: 'The Stim daemon is ending.' })}\n`,
          );
          continue;
        }
        if (
          handleLogRequest({
            message,
            socket,
            streams: logs,
            operations: opContexts,
            controllers: opControllers,
            tokens: opTokens,
            attached: attached !== undefined,
          })
        )
          continue;
        if (
          handleMetroTicketRequest({
            message,
            socket,
            tickets: metroTickets,
            operations: opContexts,
            controllers: opControllers,
            tokens: opTokens,
          })
        )
          continue;
        if (
          handleLeaseRequest({
            message,
            socket,
            tickets: leaseTickets,
            operations: opContexts,
            controllers: opControllers,
            tokens: opTokens,
          })
        )
          continue;
        if (op === 'hello') {
          hasten?.();
          socket.end(
            `${JSON.stringify({ op: 'hello', pid: process.pid, build, version: identity.version, mode: effectiveMode(), ...attachedReply(attached !== undefined) })}\n`,
          );
        } else if (op === 'presence.publish') {
          socket.end(`${JSON.stringify({ op: 'presence', forwarded: net.presence(message.params) })}\n`);
        } else if (op === 'net.ensure') {
          admissionRevision++;
          netTurns = netTurns
            .then(() => {
              if (kind === 'desktop') pendingNetRestart = undefined;
              if (socket.destroyed) return undefined;
              if (closing) {
                socket.destroy();
                return undefined;
              }
              if (sealed) {
                socket.end(
                  `${JSON.stringify({ op: 'error', code: 'daemon-ending', message: 'The Stim daemon is ending.' })}\n`,
                );
                return undefined;
              }
              const params = isJsonObject(message.params) ? message.params : {};
              const share = params.share === true;
              const port = Number.isInteger(params.port) ? Number(params.port) : undefined;
              const options = netOptions({
                ...(port !== undefined && port >= 0 && port <= 65535 ? { port } : share ? { port: 0 } : {}),
                loopbackOnly: share || params.loopbackOnly === true,
                extraEnv: strings(params.extraEnv),
                pathPrepend: strings(params.pathPrepend),
                shareOnly: share,
                ...(kind === 'desktop' ? { owner: 'desktop' } : {}),
              });
              const running = net.running();
              const forService = params.service === true && !share;
              const values = forService && isJsonObject(params.envValues) ? params.envValues : {};
              const resolved = {
                ...options,
                extraEnv: options.extraEnv.map((name) =>
                  typeof values[name] === 'string' && !name.includes('=') ? `${name}=${values[name]}` : name,
                ),
              };
              // @ref LLP 0012#a-service-stimd-serves-the-service-port -- a service's ask replaces a share-only thread
              const mismatch =
                forService &&
                running !== null &&
                !running.shareOnly &&
                (running.loopbackOnly !== options.loopbackOnly ||
                  (port !== undefined && port !== 0 && running.port !== null && running.port !== port));
              const serviceMove = forService && running?.shareOnly === true;
              const desktopRestart = () => {
                const current = net.running();
                return (
                  kind === 'desktop' &&
                  !closing &&
                  !ending &&
                  !sealed &&
                  !serviceNet &&
                  !pinned() &&
                  current !== null &&
                  (current.loopbackOnly !== options.loopbackOnly ||
                    (port !== undefined && port !== 0 && current.port !== null && port !== current.port))
                );
              };
              const restart = serviceMove || (netBusy === 0 && desktopRestart());
              const reserved = forService && (serviceMove || !running);
              const wasService = serviceNet;
              const previous = netServes?.shareOnly ? netServes : null;
              if (!running) netServes = options;
              if (!running) netForDesktop = kind === 'desktop';
              if (reserved) serviceNet = true;
              const restartNet = () => {
                netServes = options;
                netForDesktop = kind === 'desktop';
                log(
                  'info',
                  'net_restart',
                  serviceMove
                    ? `the service asked for port ${options.port}; replacing the share-only net thread`
                    : 'Stim Desktop asked for other net thread options; restarting it',
                );
                restartingNet = true;
                return net
                  .restart(resolved, () => !closing)
                  .then(async (state) => {
                    if (state.listening) recordNet(state.port);
                    if (serviceMove && !(state.listening && (options.port === 0 || state.port === options.port))) {
                      netServes = previous;
                      const restored = await net
                        .restart(
                          netOptions(previous ?? { port: 0, loopbackOnly: true, shareOnly: true }),
                          () => !closing,
                        )
                        .catch(() => null);
                      if (restored?.listening) recordNet(restored.port);
                    }
                    return state;
                  })
                  .finally(() => {
                    restartingNet = false;
                    if (!net.running()) netGone();
                  });
              };
              if (!serviceMove && netBusy > 0 && desktopRestart())
                pendingNetRestart = () => {
                  if (netBusy > 0) return undefined;
                  pendingNetRestart = undefined;
                  return desktopRestart() ? restartNet() : undefined;
                };
              const answer = mismatch
                ? Promise.resolve({
                    listening: false as const,
                    message: `the net thread serves other options on port ${running.port ?? 'unknown'}; the service needs port ${options.port} ${options.loopbackOnly ? 'on loopback' : 'on every interface'}`,
                  })
                : serviceMove
                  ? pinned()
                    ? Promise.resolve({
                        listening: false as const,
                        message: `the net thread serves web shares on port ${running.port ?? 'unknown'}; the service's next ask replaces it once the work stimd holds ends`,
                      })
                    : restartNet()
                  : restart
                    ? restartNet()
                    : ensureNet(resolved);
              if (forService)
                void answer.then(
                  (state) => {
                    if (state.listening && (options.port === 0 || state.port === options.port))
                      serviceNet = serviceListening = true;
                    else if (reserved) serviceNet = wasService;
                    return undefined;
                  },
                  () => {
                    if (reserved) serviceNet = wasService;
                  },
                );
              const job =
                forService &&
                typeof params.unit === 'string' &&
                isServiceLabel(params.unit) &&
                (unit === undefined || params.unit === unit)
                  ? params.unit
                  : null;
              return answer.then(
                (state) => {
                  lastContact = Date.now();
                  if (socket.destroyed || socket.writableEnded) return false;
                  if (closing || ending || sealed) {
                    socket.end(
                      `${JSON.stringify({ op: 'error', code: 'daemon-ending', message: 'The Stim daemon is ending.' })}\n`,
                    );
                    return false;
                  }
                  if (state.listening) {
                    netAskers.add(socket);
                    socket.once('close', () => netAskers.delete(socket));
                    if (job) {
                      jobWaiters.set(socket, job);
                      socket.once('close', () => jobWaiters.delete(socket));
                    }
                  }
                  // @ref LLP 0009#service-and-engine-updates -- the job ends up the owner once this stimd is idle
                  if (job && (state.listening || (mismatch && !netForDesktop)) && !inJob && !attached) {
                    if (restartWhy === null) {
                      restartWhy = `the ${job} service takes this Stim home back once no command runs`;
                      takeBack = true;
                    }
                    // A job that exits before launchd's ThrottleInterval since its start is restarted only after it.
                    if (state.listening && typeof params.startedAt === 'number') {
                      takeBackAt = Math.max(takeBackAt, params.startedAt + THROTTLE_SECONDS * 1000);
                      const wait = takeBackAt - Date.now();
                      if (wait > 0) setTimeout(() => void checkEngine(), wait).unref();
                    }
                    socket.write(`${JSON.stringify({ op: 'net', ...state })}\n`, () => void checkEngine());
                    return true;
                  }
                  return reply({ op: 'net', ...state });
                },
                (error: unknown) => {
                  if (socket.destroyed || socket.writableEnded) return false;
                  if (closing || ending || sealed) {
                    socket.end(
                      `${JSON.stringify({ op: 'error', code: 'daemon-ending', message: 'The Stim daemon is ending.' })}\n`,
                    );
                    return false;
                  }
                  return reply({ op: 'net', listening: false, message: String(error) });
                },
              );
            })
            .catch(() => socket.destroy());
        } else if (op === 'net.connect') {
          socket.off('data', onData);
          const head = buffer;
          buffer = Buffer.alloc(0);
          const waitAndAttach = (paused: boolean) => {
            if (socket.destroyed || socket.writableEnded || closing) {
              if (paused && !socket.destroyed) socket.resume();
              return;
            }
            if (restartingNet) {
              void netTurns.catch(() => undefined).then(() => waitAndAttach(paused));
              return;
            }
            if (net.connect(socket, head)) {
              open.delete(socket);
              reply({ op: 'net.connected' });
              if (paused) socket.resume();
            } else {
              socket.end(
                `${JSON.stringify({ op: 'error', code: 'net-off', message: 'the net thread does not run' })}\n`,
              );
              if (paused) socket.resume();
            }
          };
          if (restartingNet) {
            socket.pause();
            waitAndAttach(true);
          } else {
            waitAndAttach(false);
          }
          return;
        } else if (op === 'op.begin') {
          admissionRevision++;
          hasten?.();
          ops.set(socket, 'pinned');
          opControllers.set(socket, new AbortController());
          opCommands.set(socket, typeof message.command === 'string' ? message.command : 'a command');
          void (follower?.admit(pinnedBy()) ?? Promise.resolve(null))
            .catch((error: unknown) => {
              log('warn', 'engine_admit_failed', error instanceof Error ? error.message : String(error));
              return null;
            })
            .then((next) => {
              if (socket.destroyed) return undefined;
              if (!next) {
                const params = isJsonObject(message.params) ? message.params : {};
                const forwarded = isJsonObject(params.forwarded) ? params.forwarded : {};
                if (
                  typeof params.workspace === 'string' &&
                  typeof forwarded.cwd === 'string' &&
                  isJsonObject(forwarded.env)
                ) {
                  const env = Object.fromEntries(
                    Object.entries(forwarded.env).filter(
                      (entry): entry is [string, string] => typeof entry[1] === 'string',
                    ),
                  );
                  const context = invocation(forwarded.cwd, env);
                  if ('code' in context) {
                    ops.delete(socket);
                    void checkEngine();
                    socket.end(`${JSON.stringify({ op: 'error', ...context })}\n`);
                    return undefined;
                  }
                  opContexts.set(socket, { ...context, workspace: params.workspace });
                  void filesystemHistory.changed([params.workspace]);
                  const token = randomUUID();
                  opTokens.set(token, socket);
                  socketTokens.set(socket, token);
                  setMetroInvocation(params.workspace, { ...context, workspace: params.workspace });
                }
                reply({
                  op: 'op.begun',
                  ...metroOpFlags(message.params),
                  ...(socketTokens.has(socket) ? { opToken: socketTokens.get(socket) } : {}),
                  ...attachedReply(attached !== undefined, instance),
                });
                return undefined;
              }
              ops.delete(socket);
              socket.end(`${JSON.stringify({ op: 'engine-changed', ...next, pid: process.pid })}\n`);
              return checkEngine();
            });
        } else if (op === 'op.wait' || op === 'op.resume') {
          if (ops.has(socket)) ops.set(socket, op === 'op.wait' ? 'waiting' : 'pinned');
          void checkEngine();
        } else if (op === 'logs.observe' || op === 'logs.observe-web' || op === 'logs.drain') {
          const root = isJsonObject(message.params) ? message.params.root : undefined;
          const params = isJsonObject(message.params) ? message.params : {};
          if (
            typeof root !== 'string' ||
            (op === 'logs.observe-web' &&
              (typeof params.pid !== 'number' ||
                !Number.isSafeInteger(params.pid) ||
                params.pid <= 0 ||
                typeof params.token !== 'string'))
          )
            socket.destroy();
          else {
            const request =
              op === 'logs.observe'
                ? logs.ownedSync(root)
                : op === 'logs.observe-web'
                  ? logs.ownedObserveWeb(root, params.pid as number, params.token as string)
                  : logs.ownedDrain(root);
            void request.then((error) =>
              socket.end(
                `${JSON.stringify({ op: op === 'logs.observe' ? 'logs.observed' : op === 'logs.observe-web' ? 'logs.web-observed' : 'logs.drained', error })}\n`,
              ),
            );
          }
        } else if (op === 'metro.ensure' || op === 'tunnel.ensure' || op === 'metro.stop' || op === 'tunnel.stop') {
          admissionRevision++;
          const opOwner = typeof message.opToken === 'string' ? opTokens.get(message.opToken) : socket;
          const context = opOwner ? opContexts.get(opOwner) : undefined;
          if ((ops.has(socket) || typeof message.opToken === 'string') && !context) {
            reply({ op: 'error', code: 'op-not-ready', message: 'the operation has no admitted workspace' });
            continue;
          }
          const fields = isJsonObject(message.params) ? message.params : {};
          let operationEnv: NodeJS.ProcessEnv | undefined;
          try {
            if (
              context &&
              typeof fields.root === 'string' &&
              realpathSync(fields.root) === realpathSync(context.workspace)
            )
              operationEnv = context.forwarded.env;
          } catch {}
          if (context && !operationEnv) {
            reply({
              op: 'error',
              code: 'bad-workspace',
              message: 'the request does not match the operation workspace',
            });
            continue;
          }
          const perform = () =>
            op === 'metro.ensure'
              ? ensureMetro(message.params, log, operationEnv, opControllers.get(socket)?.signal)
              : op === 'metro.stop'
                ? stopManagedMetro(message.params, log)
                : op === 'tunnel.stop'
                  ? stopManagedTunnel(message.params, log)
                  : ensureTunnel(message.params, log, operationEnv, opControllers.get(opOwner ?? socket)?.signal);
          const controller = opOwner ? opControllers.get(opOwner) : undefined;
          const ask =
            context && controller
              ? traceInvocation(context, `stimd.${op}`, () => withInvocation(context, controller.signal, perform))
              : perform();
          void ask
            .catch((error: unknown) => ({
              op: 'error',
              code: op,
              message: error instanceof Error ? error.message : String(error),
            }))
            .then((answer) => {
              if (ops.has(socket)) return reply(answer);
              return socket.end(`${JSON.stringify(answer)}\n`);
            });
        } else if (op === 'gc.run') {
          requestGc(socket, isJsonObject(message.params) ? message.params : {}, reply);
        } else if (op === 'gc.cancel') itemCancels.get(socket)?.();
        else if (op === 'gc.detach') gcDetached.add(socket);
        else if (op === 'snapshot') socket.end(`${JSON.stringify({ op: 'snapshot', snapshot: lastSnapshot })}\n`);
        else if (op === 'status') void statuses.answer(message.params).then((answer) => socket.end(`${answer}\n`));
        else if (op === 'tick') {
          if (!tickReplies.includes(socket)) tickReplies.push(socket);
          requestTick();
        } else {
          const resource = RESOURCES.find((entry) => op === OPS[entry].wait || op === OPS[entry].released);
          if (!resource) {
            socket.destroy();
            return;
          }
          if (op === OPS[resource].wait) {
            const list = waiters[resource];
            if (!list.includes(socket)) list.push(socket);
            reply({ op: OPS[resource].waiting, position: list.indexOf(socket) + 1 });
          } else {
            socket.end();
            wakeOldest(resource);
          }
          requestTick();
        }
      }
    };
    socket.on('data', onData);
  });
  let bound = false;
  const waitMs = attachedExitWaitMs();
  const closeNetAndLogs = createNetAndLogsClose(net, logs, () => handingOver);
  let attachedCleanup: Promise<void> | undefined;
  const closeAttachedWork = (why: string, initial?: unknown): Promise<void> => {
    attachedCleanup ??= (async () => {
      const results = await Promise.allSettled([
        waitForeground(foregroundDone, () => foregroundFailure),
        lane.settled(),
        dependencyWork,
        closeMetroChildren(),
        closeNetAndLogs(),
      ]);
      const error = attachedCleanupError(initial, backgroundFailure, results);
      if (error) {
        if (isUnverifiedCleanup(error)) {
          keepClaim();
          keepDaemon = true;
        }
        shutdown('attached cleanup could not be verified', 'error');
        await shutdownDone;
        throw isUnverifiedCleanup(error) ? Object.assign(error, { retentionFailure: true }) : error;
      }
      shutdown(why, endingLevel);
      await shutdownDone;
    })();
    return attachedCleanup;
  };
  const finishAttached = () =>
    endAttached({
      inFlight: () => [...ops.keys()].map((socket) => opCommands.get(socket) ?? 'a command'),
      admissionRevision: () => admissionRevision,
      seal: () => {
        sealed = true;
      },
      alive: async (signal) =>
        net.running()
          ? 'the net thread serves'
          : logs.ownedRunning()
            ? 'owned app logs are being observed'
            : metroChildrenRun()
              ? 'Metro or a tunnel is running'
              : homeAlive(loadConfig(), await measureTick(loadConfig(), Date.now(), { probe: false, signal })),
      waitMs,
      handover: attached?.handover ?? false,
      mode: effectiveMode,
      identity: { build, version: identity.version },
      successorArgs: () => {
        const running = net.running();
        const carried = running && netServes ? { ...netServes, shareOnly: running.shareOnly } : null;
        return serveArgs(carried, service || serviceNet, unit);
      },
      release: (why) => closeAttachedWork(ending === 'stdin' ? why : `${why} (${ending})`),
      log,
    }).catch((error: unknown) => {
      sealed = true;
      return closeAttachedWork('attached cleanup failed', error);
    });
  // @ref LLP 0021#every-exit-leaves-a-record -- a forced exit records itself, then SIGKILLs itself
  const forceExit = (reason: string, kind?: 'unknown') => {
    try {
      markAbnormal?.(reason, undefined, kind);
    } finally {
      process.kill(process.pid, 'SIGKILL');
    }
  };
  const requestEnd = (why: string, level: Level = 'info') => {
    if (ending) return;
    ending = why;
    endingLevel = level;
    retention?.record(true, [...workspaceEngineDirs(loadConfig()), ...metroEngineDirs()]);
    attachedWatchdog = setTimeout(
      () => forceExit(`forced exit: the attached shutdown did not finish within ${waitMs + KILL_GRACE_MS} ms`),
      waitMs + KILL_GRACE_MS,
    );
    attachedWatchdog.unref();
    foregroundAbort.abort();
    stopMetroTicks();
    interrupt?.();
    threads.abort('passes');
    threads.abort('measure');
    attachedEnding = finishAttached();
  };
  let signalledTwice = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (attached) return lifetime.signal(signal, requestEnd);
    if (!closing) return shutdown(signal);
    if (signalledTwice) return;
    signalledTwice = true;
    log(
      'warn',
      'daemon_signal_during_shutdown',
      `${signal} while shutting down; exiting in 5 s if it has not finished`,
    );
    setTimeout(() => {
      try {
        log('error', 'daemon_forced_exit', `shutdown did not finish within 5 s of a second ${signal}`);
      } finally {
        forceExit(`forced exit after a second ${signal}`, 'unknown');
      }
    }, SECOND_SIGNAL_GRACE_MS).unref();
  };
  const shutdown = (why: string, level: Level = 'info', cause?: unknown) => {
    if (closing) return;
    closing = true;
    const waiting = new Set<string>();
    let cleanupReasons: string[] = [];
    let settled = false;
    let ended = false;
    let cancelWait: () => void;
    // @ref LLP 0021#a-shutdown-has-a-deadline -- a shutdown that outlasts it records what it waits on, then is forced
    const expire = () => {
      if (ended) return;
      const selecting = follower?.selecting();
      if (selecting) {
        log(
          'warn',
          'daemon_shutdown_waits',
          'the shutdown deadline passed while the engine selector runs; waiting for it',
        );
        void selecting.then(() => {
          if (!ended) cancelWait = awakeTimeout(SHUTDOWN_DEADLINE_MS, expire);
          return undefined;
        });
        return;
      }
      const names = [...waiting];
      const reason = `shutdown did not finish within ${SHUTDOWN_DEADLINE_MS / 1000} s${names.length ? `; still waiting on ${names.join(', ')}` : ''}`;
      try {
        log('error', 'daemon_shutdown_timeout', reason, { waiting: names });
        if (switchedTo && !settled) successorMissing(switchedTo, reason);
      } finally {
        forceExit(`forced exit: ${reason}`);
      }
    };
    cancelWait = awakeTimeout(SHUTDOWN_DEADLINE_MS, expire);
    startup.endDeadline = () => {
      ended = true;
      cancelWait();
    };
    foregroundAbort.abort();
    markDaemonFailure(level, attached !== undefined, markAbnormal, why, cause);
    if (dependencyWork) log('debug', 'daemon_dependency_scan_cancelled', 'stopping the dependency size scan');
    threads.abort('passes');
    threads.abort('measure');
    statuses.close();
    loopDelay.disable();
    interrupt?.();
    server.close();
    for (const waiter of [...waiters.build, ...waiters.boot, ...waiters.test, ...tickReplies]) waiter.destroy();
    for (const socket of open) socket.end().unref();
    if (bound && process.platform !== 'win32') rmSync(path, { force: true });
    if (readJsonObject(stimdRecordFile())?.pid === process.pid) rmSync(stimdRecordFile(), { force: true });
    if (attached) for (const signal of SIGNALS) process.off(signal, onSignal);
    log(level, 'daemon_exited', `exiting: ${why}`);
    const awaited = (name: string, work: Promise<void> | undefined) => {
      if (!work) return work;
      waiting.add(name);
      return work.finally(() => waiting.delete(name));
    };
    shutdownDone = Promise.allSettled([
      awaited(
        'the tick',
        waitForeground(foregroundDone, () => foregroundFailure),
      ),
      awaited('the maintenance pass', lane.settled()),
      awaited('the dependency scan', dependencyWork),
      awaited(
        'filesystem history',
        (async () => {
          await historyRootsWork;
          await filesystemHistory.close();
        })(),
      ),
      awaited('Metro and tunnel children', closeMetroChildren()),
      awaited('the net thread and device logs', closeNetAndLogs()),
    ])
      .then(async (results) => {
        cleanups.settle();
        const unverified = [
          backgroundFailure,
          ...results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
          ...cleanups.errors(),
        ].filter(isUnverifiedCleanup);
        cleanupReasons = [...new Set(unverified.map((error) => error.message))];
        if (unverified.length) {
          keepClaim();
          keepDaemon = true;
        }
        await awaited('the worker threads', threads.close());
        return undefined;
      })
      .catch((error: unknown) =>
        log('error', 'daemon_shutdown_cleanup_failed', `shutdown cleanup failed: ${errorText(error)}`),
      )
      .then(() => {
        if (keepOwn || keepDaemon)
          log(
            'warn',
            'daemon_claims_kept',
            `shutdown kept the ${[keepOwn && 'stimd', keepDaemon && 'daemon'].filter(Boolean).join(' and ')} claim${cleanupReasons.length ? `: ${cleanupReasons.join('; ')}` : ''}`,
          );
        settled = true;
        follower?.release();
        if (!keepDaemon) releaseClaim(claim);
        if (!keepOwn) releaseClaim(own);
        markAbnormal = null;
        retention?.release();
        return undefined;
      });
    writerDone = shutdownDone
      .then(() => attachedEnding)
      .catch((error: unknown) =>
        log('error', 'attached_ending_failed', `ending the attached stimd failed: ${errorText(error)}`),
      )
      .then(async () => {
        await relaunchDone;
        await writer.close();
        return undefined;
      });
  };
  startup.cleanup = async (error) => {
    if (isUnverifiedCleanup(error)) backgroundFailure = error;
    shutdown(`daemon startup failed: ${errorText(error)}`, lifetime.failLevel, error);
    await shutdownDone;
    await writerDone;
  };
  for (const signal of attached ? SIGNALS : DETACHED_SIGNALS) process.on(signal, onSignal);
  try {
    await listen(path, server);
    bound = true;
    startup.signal.throwIfAborted();
    writeRecord(null);
  } catch (error) {
    shutdown(
      `cannot listen on ${path}: ${error instanceof Error ? error.message : String(error)}`,
      lifetime.failLevel,
      error,
    );
    throw lifetime.listenFailed(error);
  }
  openMetroChildren((error) => {
    if (contain(error)) return true;
    failBackground(error, 'Metro cleanup could not be verified');
    log('error', 'metro_cleanup_unverified', error instanceof Error ? error.message : String(error));
    return false;
  });
  adoptMetroChildren(log);
  resumeLogStreams(logs, log, attached !== undefined);
  (retention ?? follower)?.record(Boolean(retention), [...workspaceEngineDirs(loadConfig()), ...metroEngineDirs()]);
  if (serve)
    netTurns = netTurns.then(() =>
      ensureNet(netOptions(serve)).then((answer) => {
        if (!closing || backgroundFailure !== undefined) onNet?.(answer);
        return undefined;
      }),
    );
  else if (attached === undefined && shareWorkPending()) {
    // @ref LLP 0011#a-share-only-net-thread-resumes-with-stimd -- a stimd that starts finds the shares the last one served
    const options = netOptions({ port: 0, loopbackOnly: true, shareOnly: true });
    netServes = options;
    netTurns = netTurns.then(() => ensureNet(options));
  }
  startup.signal.throwIfAborted();
  await logs.ownedSync();
  startup.signal.throwIfAborted();
  if (existsSync(trashRoot())) {
    const recovery = pendingItemTrash()
      .then((pending) => {
        if (pending.count) queueTrashDrain();
        return undefined;
      })
      .catch((error: unknown) =>
        log('warn', 'item_trash_recovery_failed', error instanceof Error ? error.message : String(error)),
      );
    gcRequests.add(recovery);
    void recovery.finally(() => {
      gcRequests.delete(recovery);
      if (effectiveMode() === 'off') requestTick();
      void checkEngine();
    });
  }
  lifetime.serve(requestEnd, waitMs, instance);
  startup.finish?.();
  startup.finish = undefined;
  startup.cleanup = undefined;
  log(
    'info',
    'daemon_started',
    `pid ${process.pid} listening on ${path} after ${Math.round(performance.now() - started)}ms`,
    {
      build,
      version: identity.version,
      pid: process.pid,
      ppid: process.ppid,
      launcher: launcherKind(attached !== undefined, service, desktopKey !== undefined),
      ...sandboxDetail(),
      previousRunId: previousRun,
    },
  );
  const idleExitMs = lifetime.idleExitMs(tickMs * IDLE_EXIT_TICKS);
  let idleSince: number | null = null;
  let lastLadder: LadderPass | null = null;
  const diskPacer = createDiskPacer();
  let interval = tickMs;
  const kept = new Map<string, string>();
  const syncOwned = () => {
    if (!closing) void logs.ownedSync();
  };
  let runDirMisses = 0;
  const homeWatch = attached
    ? undefined
    : setInterval(() => {
        markSegment('home watch');
        runDirMisses = runDirRemoved(stimdRunDir()) ? runDirMisses + 1 : 0;
        if (!closing && runDirMisses >= HOME_WATCH_MISSES) shutdown('its run directory was removed');
      }, homeWatchMs);
  homeWatch?.unref();
  const stopBuildEndTimer = startBuildEndTimer({
    allowed: maintenanceAllowed,
    busy: () => dependencyWork !== undefined,
    markers: () => {
      markSegment('build-end markers');
      return listBuildEndMarkers().map((marker) => marker.file);
    },
    start: async () => {
      const markers = listBuildEndMarkers();
      try {
        await threads.dirty(
          markers.flatMap(({ path: checkout }) => (checkout ? [checkout] : [])),
          Date.now(),
        );
      } catch (error) {
        log('warn', 'daemon_build_end_dirty_failed', errorText(error).slice(0, 2000));
        return;
      }
      if (maintenanceAllowed())
        await startMeasureJob({ cwd: process.cwd(), buildEnd: markers }, 'daemon_build_end_measure_failed');
    },
  });
  const stopStallWatch = watchStalls(log);
  const sleepWatch = watchSleep((at) => diskPacer.noteWake(at));
  // @ref LLP 0021#a-wedged-thread-pool-restarts-stimd -- records its exit before the successor starts, only sync calls and a spawn, then SIGKILL, so no step waits on the pool
  let poolHoldLogged = false;
  const restartForWedgedPool = () => {
    if (closing || ending || switchedTo || follower?.selecting()) return;
    const restarted = recentPoolRestart(readStimdBoots(), Date.now());
    const held = attached
      ? 'an attached stimd ends with its client, so it does not restart itself'
      : !ownsProcess
        ? 'a stimd inside `stim serve` ends with that command, so it does not restart itself'
        : restarted
          ? `the stimd of pid ${restarted.pid} restarted for a wedged pool within the hour; this one restarts once that hour has passed`
          : null;
    if (held) {
      if (!poolHoldLogged) log('error', 'daemon_pool_restart_held', held, restarted ? { previous: restarted.pid } : {});
      poolHoldLogged = true;
      return;
    }
    const waiter = [...jobWaiters].find(([socket]) => !socket.destroyed)?.[1];
    const byJob = (inJob ? unit : undefined) ?? waiter ?? null;
    const running = net.running();
    const carried = running && netServes ? { ...netServes, shareOnly: running.shareOnly } : null;
    log(
      'error',
      'daemon_pool_restart',
      `restarting: ${byJob ? `the ${byJob} job starts the next stimd` : 'a new stimd starts first'}; Metro and tunnel children keep running for it to adopt, and work of the net thread ends`,
      { job: byJob, devServers: metroRootsEndingWithStimd(), net: Boolean(running) },
    );
    try {
      markAbnormal?.(POOL_RESTART_REASON, undefined, 'unknown');
      if (!byJob)
        launchStimd(
          process.env,
          startMode,
          process.platform,
          spawnEntry('cli'),
          serveArgs(carried, service || serviceNet, unit),
        );
    } catch (error) {
      successorMissing({ build, version: identity.version }, `the launch failed: ${errorText(error)}`);
    } finally {
      process.kill(process.pid, 'SIGKILL');
    }
  };
  // @ref LLP 0021#the-thread-pool-is-woken-every-5-minutes-on-macos -- every parked pool worker wakes every 5 minutes
  const stopPoolRefresh = refreshPoolWaiters(log, { wedged: restartForWedgedPool });
  // @ref LLP 0021#a-detached-stimd-stays-up-15-idle-minutes-and-under-disk-pressure -- the starting command's request queues before this tick
  let firstTickRan = false;
  void underDiskPressure().then(
    (under) =>
      under &&
      effectiveMode() !== 'off' &&
      setTimeout(() => firstTickRan || requestTick(), PRESSURE_BOOT_TICK_MS).unref(),
    () => undefined,
  );
  for (;;) {
    if (!tickRequested && !closing) {
      await new Promise<void>((done) => {
        let timer = setTimeout(done, interval);
        interrupt = () => {
          clearTimeout(timer);
          done();
        };
        hasten = () => {
          if (interval <= tickMs) return;
          clearTimeout(timer);
          interval = tickMs;
          timer = setTimeout(done, tickMs);
        };
      });
    }
    interrupt = null;
    hasten = null;
    if (!maintenanceAllowed()) break;
    tickRequested = false;
    firstTickRan = true;
    cleanups.settle();
    reportUnverified();
    threads.settle();
    const mode = effectiveMode();
    const retentionError = refreshRetention(retention);
    if (retentionError) {
      shutdown(`the attached engine claim failed: ${retentionError}`, 'error');
      break;
    }
    markSegment('metro tick');
    void metroTick(mode, log).catch((error: unknown) => log('warn', 'metro_tick_failed', String(error)));
    if (mode === 'off') {
      cancelMarks();
      await logs.ownedSync();
      if (hasOffWork()) {
        for (const socket of tickReplies.splice(0)) socket.destroy();
        log('debug', 'daemon_tick_off', 'daemon.mode is off; stimd stays up for the work it still serves');
        continue;
      }
      shutdown('daemon.mode is off');
      break;
    }
    markSegment('tick passes');
    const tickStarted = performance.now();
    const replying = tickReplies;
    tickReplies = [];
    const maintaining = lane.running();
    let alive: string | null;
    let pending: string | null = null;
    let wentDormant = false;
    let phases: Record<string, number> = {};
    const tail: Record<string, number> = {};
    let tailMark = 0;
    const lapTail = (part: string) => {
      const at = performance.now();
      const ms = Math.round(at - tailMark);
      if (ms > 0) tail[part] = ms;
      tailMark = at;
    };
    let ticked: HomePasses;
    let settleForeground: () => void = resolveForeground;
    foregroundDone = new Promise<void>((done) => {
      settleForeground = done;
    });
    let reclaimed: Awaited<ReturnType<typeof reclaimForBootWaiters>> = null;
    let reclaimMs = 0;
    try {
      const ladder = threads.ladder?.bind(threads);
      const diskPass = ladder
        ? async (input: DiskPassInput) => {
            try {
              return await ladder(input);
            } finally {
              sleepWatch.check();
            }
          }
        : undefined;
      sleepWatch.check();
      const tickEpoch = diskPacer.epoch();
      const passes = await runHomePasses({
        act: mode === 'on',
        log,
        memoryWarningSince: lastSnapshot?.pressure?.memoryWarningSince ?? null,
        signal: foregroundAbort.signal,
        lastLadder,
        requested: replying.length > 0,
        diskPass,
        beforeLadder: async ({ measured: reading, operation: tickOperation }) => {
          const reclaimStarted = performance.now();
          reclaimed = await reclaimForBootWaiters({
            devices: reading.devices,
            sims: reading.sims,
            act: mode === 'on',
            log,
            operation: tickOperation,
          });
          reclaimMs = Math.round(performance.now() - reclaimStarted);
          if (reclaimed?.outcome === 'done') wakeOldest('boot');
        },
      });
      tailMark = performance.now();
      markSegment('tick state');
      const { config, now, measured, workspaces, actions, operation } = passes;
      let pressure = passes.pressure;
      lastLadder = passes.ladder ?? null;
      operation.signal.throwIfAborted();
      refreshHistory(config);
      const savedWorkspaces: unknown = (lastSnapshot ?? previousSnapshot)?.workspaces;
      const previousActivity = new Map(
        (Array.isArray(savedWorkspaces) ? savedWorkspaces : []).flatMap((workspace: unknown): [string, unknown][] =>
          isJsonObject(workspace) && typeof workspace.path === 'string'
            ? [[workspace.path, isJsonObject(workspace.lastActivity) ? workspace.lastActivity.at : undefined]]
            : [],
        ),
      );
      const changedActivity = workspaces
        .filter(
          ({ path: checkout, lastActivity }) => lastActivity && lastActivity.at !== previousActivity.get(checkout),
        )
        .map(({ path: checkout }) => checkout);
      if (changedActivity.length) void filesystemHistory.changed(changedActivity);
      syncOwned();
      actions.push(...lane.take());
      if (maintenanceAllowed() && !dependencyWork && Date.now() - dependencyScanAt >= DEPENDENCY_SCAN_MS) {
        dependencyScanAt = Date.now();
        startMeasureJob({ cwd: process.cwd() }, 'daemon_dependency_scan_failed');
      }
      phases = { ...passes.phases, reclaimMs };
      if (reclaimed) actions.push(reclaimed);
      const waiting = listWaiting();
      alive = aliveForWaiters(
        waiters.build.length + waiters.boot.length + waiters.test.length + waiting.length + listTestWaiting().length,
        net.running() !== null,
        () => homeAlive(config, measured, hasActiveCommands(), cleanups.reason()),
      );
      lapTail('stateMs');
      markSegment('tick pending work');
      pending = alive
        ? null
        : maintaining
          ? 'automatic maintenance runs'
          : updating
            ? 'an engine update check runs'
            : await pendingWork(config, measured, slowTickMs, mode === 'on', operation);
      wentDormant = actions.some((action) => action.kind === 'dormant-stage' && action.outcome === 'done');
      interval = tickInterval(
        { alive, pending, streams: logsRunning(), pressure, ladder: passes.ladder },
        tickMs,
        slowTickMs,
      );
      lapTail('pendingMs');
      markSegment('tick disk pacer');
      sleepWatch.check();
      const prediction = await runDiskPacer({
        pacer: diskPacer,
        passes,
        intervalMs: interval,
        epoch: tickEpoch,
        pending,
        act: mode === 'on',
        diskPass,
        log,
      });
      pressure = prediction.pressure;
      passes.pressure = pressure;
      interval = prediction.intervalMs;
      pending = prediction.pending;
      if (!alive) pending = quietHold(pending, pressure, config);
      lapTail('pacerMs');
      markSegment('tick snapshot');
      logKeptWorkspaces(kept, workspaces, log);
      const tickAt = new Date(now).toISOString();
      const taken = [
        ...workspaces.flatMap((entry) =>
          (entry.outcome === 'idle' || entry.outcome === 'would-idle') &&
          !actions.some((action) => action.kind === 'idle-stage' && action.target === entry.path)
            ? [
                {
                  rung: 1,
                  kind: 'idle-stage',
                  target: entry.path,
                  workspace: entry.path,
                  outcome: entry.outcome === 'idle' ? ('done' as const) : ('would' as const),
                  bytes: entry.freedBytes ?? 0,
                  detail: entry.detail,
                },
              ]
            : [],
        ),
        ...actions,
      ].filter((action) => action.outcome !== 'kept');
      recent = [...recent, ...taken.map((action) => Object.assign(action, { at: tickAt }))].slice(-RECENT_ACTIONS);
      lastSnapshot = {
        version: 1,
        pid: process.pid,
        startedAt,
        mode,
        tickAt,
        tickMs: Math.round(performance.now() - tickStarted),
        intervalMs: interval,
        measurement: measured.measurement,
        workspaces,
        pressure,
        actions,
        recent,
        waiting,
        ...(filesystemHistory.status() ? { history: filesystemHistory.status() } : {}),
        gcMarks: markObservation,
        diskPacer: prediction.status,
      };
      writeAtomic(daemonSnapshotFile(), lastSnapshot);
      for (const socket of replying) socket.end(`${JSON.stringify({ op: 'ticked', level: pressure.level })}\n`);
      ticked = passes;
      lapTail('snapshotMs');
      markSegment('tick engine dirs');
      engineDirs = workspaceEngineDirs(config);
      lapTail('engineDirsMs');
      markSegment('tick engine check');
      await checkEngine();
      lapTail('engineCheckMs');
      markSegment('tick update check');
      maybeUpdate('scheduled check');
      lapTail('updateMs');
      markSegment('tick ended');
    } catch (error) {
      for (const socket of replying) socket.destroy();
      if (contain(error)) {
        interval = tickMs;
        continue;
      }
      foregroundFailure = handleForegroundError(error, ending, attached !== undefined, requestEnd, shutdown);
      break;
    } finally {
      settleForeground();
    }
    if (!maintenanceAllowed()) break;
    const idle = !alive && !pending && !wentDormant;
    idleSince = idleSinceAfter(idle, logsRunning(), idleSince, lastContact);
    const tookMs = Math.round(performance.now() - tickStarted);
    await new Promise((done) => setTimeout(done, 0));
    log(
      'debug',
      'daemon_tick',
      `tick ${tookMs}ms; ${alive ?? (pending ? `nothing running; ${pending}, next tick in ${Math.round(interval / 60_000)} minutes` : 'nothing running')}`,
      {
        tickMs: tookMs,
        phases,
        tail,
        eventLoopDelay: {
          maxMs: Math.round(loopDelay.max / 1e6),
          p99Ms: Math.round(loopDelay.percentile(99) / 1e6),
        },
      },
    );
    loopDelay.reset();
    if (idleSince !== null && Date.now() - idleSince >= idleExitMs) {
      await checkEngine();
      // @ref LLP 0012#a-command-does-not-continue-across-a-stimd-restart -- an op admitted during the engine check keeps stimd running
      if (!contactedOrBusy()) {
        shutdown('nothing runs in this Stim home');
        break;
      }
      idleSince = null;
    }
    if (maintenanceAllowed()) {
      markSegment('lane start');
      lane.start(ticked, mode === 'on');
      refreshMarks(ticked);
    }
  }
  try {
    await attachedEnding;
  } finally {
    await Promise.allSettled([lane.settled(), dependencyWork, net.close()]);
    await historyRootsWork;
    await filesystemHistory.close();
    await threads.close();
    await shutdownDone;
    await relaunchDone;
    await writerDone;
    for (const signal of DETACHED_SIGNALS) process.off(signal, onSignal);
    clearInterval(homeWatch);
    stopBuildEndTimer();
    clearTimeout(attachedWatchdog);
    stopStallWatch();
    sleepWatch.stop();
    stopPoolRefresh();
  }
  return true;
}

/** The builds this home's dev server supervisors and device log collectors run, from their recorded `engineDir`. */
function workspaceEngineDirs(config: Config | null): string[] {
  return Object.keys(config?.projects ?? {}).flatMap((path) => {
    const state = readWorkspaceState(path);
    const claims = readClaimSet(join(workspaceDir(path), 'metro.claim')).live.map((claim) => claim.details);
    return [state?.supervisor, ...Object.values(state?.collectors ?? {}), ...claims].flatMap((record) => {
      return isJsonObject(record) && typeof record.engineDir === 'string' ? [record.engineDir] : [];
    });
  });
}

/**
 * Whether a hosted session has native work in flight: it is being prepared, or an app is being received or installed
 * into it. A receipt that cannot be read counts as none.
 */
function hostedNativeWork(session: HostedDeviceSession): boolean {
  if (session.state === 'preparing') return true;
  if (session.state === 'stopped' || !session.appAttempt) return false;
  try {
    return ['receiving', 'installing'].includes(readHostedAppMetadata(session.id, session.appAttempt).state);
  } catch {
    return false;
  }
}

/**
 * Whether this home has a saved share to restore or a share route claim whose holder is gone, which a share-only net
 * thread restores or removes. A share started with no service and no Desktop lives only in such a thread, so a
 * successor stimd (a handover or a start after a crash) finds its work here, not in its arguments. A thread that
 * refuses a saved share marks it stopped, so it counts once; an entry of a workspace that is not registered or no longer exists is not counted, and is left as it is. A config that cannot be read counts as no work, so the tick fails and ends the daemon as before. A dead claim counts only while a tailscale command exists
 * to remove its route; without one, a thread would fail the same way on every boot.
 */
function shareWorkPending(): boolean {
  let projects: string[];
  try {
    projects = Object.keys(loadConfig()?.projects ?? {});
  } catch {
    return false;
  }
  if (readLiveShareLinks().some(({ workspace }) => projects.includes(workspace) && existsSync(workspace))) return true;
  const claims = readClaimSet(shareRouteClaimRoot());
  const dead = claims.dead.length > 0 || claims.orphans.length > 0;
  return dead && resolveTailscaleBinary((bin) => getExecutor().findExecutable(bin)) !== null;
}

/**
 * `serviceArguments`' inverse: the arguments a successor stimd takes to serve as this one's net thread did. A net thread
 * that only serves `stim share` is not carried over by arguments (its successor restores the saved shares at boot, see
 * `shareWorkPending`), and one no service unit or `stim serve` started is marked `--carried`, so its successor does not
 * count as a service. The successor of a service unit's stimd gets `--unit-successor <label>`, so it counts as that
 * unit's too.
 */
function serveArgs(serve: ServeOptions | null, service: boolean, unit: string | undefined): string[] {
  if (!serve || serve.shareOnly) return [];
  return [
    ...(service ? [] : ['--carried']),
    '--service',
    ...(unit ? ['--unit-successor', unit] : []),
    ...(serve.loopbackOnly ? ['--loopback-only'] : []),
    '--port',
    String(serve.port),
    ...serve.extraEnv.flatMap((entry) => ['--env', entry]),
    ...serve.pathPrepend.flatMap((dir) => ['--path-prepend', dir]),
  ];
}

/**
 * The net thread options in a unit's arguments, `--service --port <n> [--env <key>]... [--path-prepend <dir>]...`, as
 * `stim service install` writes them after the `bin/stimd` shim; undefined without `--service`.
 */
export function serviceArguments(argv: readonly string[]): ServeOptions | undefined {
  if (!argv.includes('--service')) return undefined;
  const serve: ServeOptions = {
    port: DEFAULT_SERVER_PORT,
    extraEnv: [],
    pathPrepend: [],
    loopbackOnly: false,
    shareOnly: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index + 1];
    if (value === undefined) break;
    if (argv[index] === '--loopback-only') serve.loopbackOnly = true;
    if (argv[index] === '--port') serve.port = /^\d+$/.test(value) ? Number(value) : serve.port;
    else if (argv[index] === '--env') serve.extraEnv.push(value);
    else if (argv[index] === '--path-prepend') serve.pathPrepend.push(value);
    else continue;
    index++;
  }
  return serve;
}

/**
 * For a stimd that found its home held: serves its net thread through the holder until the holder closes the
 * connection, judged by the holder's first answer, since a holder that leaves the home to the job of `unit` writes one
 * more message as it shuts down. The process then exits, and the job's service manager starts it again.
 */
async function serveThroughHolder(serve: ServeOptions, service: boolean, unit: string | undefined): Promise<void> {
  if (!stimdLive()) return;
  let answered = false;
  const startedAt = Math.round(Date.now() - process.uptime() * 1000);
  await serveThroughStimd({ ...serve, service, ...(unit ? { unit, startedAt } : {}) }, (answer) => {
    if (!answered) reportServiceNet(serve.port, service)(answer);
    answered = true;
  });
}

/** The `__stimd` entry: `argv` is what follows it. */
export async function runStimdEntry(argv: readonly string[]): Promise<void> {
  const serve = serviceArguments(argv);
  if (relaunchWithLogFile(['__stimd', ...argv])) return;
  const label = process.env[LAUNCHD_LABEL_ENV];
  launchedByLaunchd = label !== undefined;
  delete process.env[LAUNCHD_LABEL_ENV];
  if (label) {
    // @ref LLP 0021#a-stimd-started-inside-codexs-sandbox-is-named -- launchd runs the job outside the sandbox of the command that bootstrapped it
    delete process.env.CODEX_SANDBOX;
    removeExitedJobs(label);
    void removeStaleHomeJobs().catch(() => {});
    delete process.env.XPC_SERVICE_NAME;
  }
  const at = argv.indexOf('--mode');
  process.once('uncaughtException', (error, origin) => {
    try {
      markAbnormal?.(`uncaught exception: ${errorText(error)}`, error);
    } catch {}
    try {
      console.error(error);
    } catch {}
    try {
      const writer = createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES });
      writer.write({
        src: 'stimd',
        level: 'error',
        event: 'daemon_exited',
        msg: `exiting: ${origin}: ${stackText(error)}`,
      });
      writer.close();
    } catch {}
    exitWithoutJoining(1);
  });
  process.once('exit', (code) => {
    if (code !== 0) markAbnormal?.(`exit code ${code}`);
  });
  try {
    const service = serve !== undefined && !argv.includes('--carried');
    const successor = service ? unitSuccessorLabel(argv) : undefined;
    const job =
      serve && service && !successor ? serviceJob(process.env, serve.port, ownStoreEngine()?.root ?? null) : null;
    const options: RunStimdOptions = {
      mode: parseDaemonMode(at >= 0 ? argv[at + 1] : undefined) ?? daemonMode(process.env),
      serve,
      onNet: reportNet,
      service,
      unit: successor ?? job?.label,
      inJob: job?.followsEngine === true,
      ownsProcess: true,
      ...(argv.includes(ATTACHED_ARG) ? { attached: { handover: !argv.includes(NO_HANDOVER_ARG) } } : {}),
    };
    const served = await runStimd(options);
    // compat C32 until 2.1.0
    const refusal = served || options.attached ? null : legacyDaemonRefusal(true);
    if (refusal) console.error(`stimd: ${refusal.message} ${refusal.remedy}`);
    // compat end
    if (serve && !served) await serveThroughHolder(serve, service, job?.followsEngine ? job.label : undefined);
  } catch (error) {
    const message =
      isClaimRefusal(error) || isClaimUnavailable(error)
        ? `${error.message}${'remedy' in error && typeof error.remedy === 'string' ? ` ${error.remedy}` : ''}`
        : error instanceof Error
          ? (error.stack ?? error.message)
          : String(error);
    markAbnormal?.(message, error);
    try {
      const writer = createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES });
      writer.write({ src: 'stimd', level: 'error', event: 'daemon_failed', msg: message });
      writer.close();
    } catch {}
    if (
      argv.includes(ATTACHED_ARG) &&
      error instanceof Error &&
      'code' in error &&
      error.code === 'STIM_ENGINE_SWITCHED' &&
      'version' in error
    )
      await new Promise<void>((done) =>
        process.stdout.write(`${JSON.stringify({ op: 'attached-switched', version: error.version })}\n`, () => done()),
      );
    if (
      argv.includes(ATTACHED_ARG) &&
      error instanceof Error &&
      'code' in error &&
      error.code === 'STIM_ENGINE_UNAVAILABLE'
    )
      await new Promise<void>((done) =>
        process.stdout.write(`${JSON.stringify({ op: 'attached-engine-unavailable' })}\n`, () => done()),
      );
    if (argv.includes(ATTACHED_ARG) && error instanceof Error && 'retentionFailure' in error) {
      const refusal = claimFailure(error, null);
      if (refusal) console.error(`${refusal.code}: ${refusal.message}\n${refusal.remedy}`);
      if (refusal)
        await new Promise<void>((done) =>
          process.stdout.write(`${JSON.stringify({ op: 'attached-claim-refusal', refusal })}\n`, () => done()),
        );
    }
    if (argv.includes(ATTACHED_ARG) && isSandboxBlocked(error) && 'engineLock' in error)
      await new Promise<void>((done) =>
        process.stdout.write(`${JSON.stringify({ op: 'attached-blocked-lock' })}\n`, () => done()),
      );
    process.exitCode = isSandboxBlocked(error) ? SANDBOX_EXIT : 1;
  }
  if (label)
    try {
      getExecutor().runFile('launchctl', ['remove', label], { timeoutMs: LAUNCHCTL_TIMEOUT_MS });
    } catch {}
  await endStimdWorkers();
}

/**
 * Ends the worker threads a stimd run in this process started, for a process that is about to exit after `runStimd`
 * returned: `__stimd` and an owning `stim serve`. One that has not exited after 30 awake seconds is logged, and the
 * process sends itself SIGKILL.
 */
export async function endStimdWorkers(): Promise<void> {
  // @ref LLP 0021#a-shutdown-has-a-deadline -- a worker that does not exit cannot hold the process alive
  await endWorkers(WORKER_EXIT_MS, (count) => {
    try {
      const writer = createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES });
      writer.write({
        src: 'stimd',
        level: 'error',
        event: 'daemon_shutdown_timeout',
        msg: `${count} worker threads did not exit within ${WORKER_EXIT_MS / 1000} s of stimd's end`,
        waiting: ['the worker threads'],
      });
      writer.close();
    } finally {
      process.kill(process.pid, 'SIGKILL');
    }
  });
}

/** Removes the jobs of this home's earlier stimds that exited without removing their own, such as after a crash. */
function removeExitedJobs(own: string): void {
  try {
    const executor = getExecutor();
    for (const line of executor.runFile('launchctl', ['list'], { timeoutMs: LAUNCHCTL_TIMEOUT_MS }).split('\n')) {
      const [pid, , label] = line.split('\t');
      if (pid === '-' && label?.startsWith(launchdLabelPrefix()) && label !== own)
        executor.runFile('launchctl', ['remove', label], { timeoutMs: LAUNCHCTL_TIMEOUT_MS });
    }
  } catch {}
}
