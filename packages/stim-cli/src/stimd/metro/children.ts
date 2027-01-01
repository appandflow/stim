import { withInvocation, type Invocation } from '../forwarded.ts';
import type { ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import {
  DEV_SERVER_STOP_REQUEST_KEY,
  DEVICE_METRO_IDLE_STOP_REASON,
  IDLE_STOP_KEY,
  isJsonObject,
  metroExitFile,
  readDevServerStopRequest,
  readMetroExit,
  TUNNEL_MODES,
  type DaemonMode,
  readJsonObject,
  type DevServerStopRecord,
  checkStorage,
} from '@stim-cli/core/state';
import {
  markClaimChildPending,
  claimFilesRemoveCommand,
  claimRemoveCommand,
  describeClaimProblem,
  isClaimRefusal,
  processGroupAlive,
  readClaimSet,
  releaseClaim,
  setClaimChild,
  tryAcquireClaim,
  updateClaimDetails,
  type ClaimHandle,
  type ClaimHolder,
} from '@stim-cli/core/ownership-claim';
import { getExecutor, windowsSystemExecutable } from '../../exec.ts';
import { isAbsentPath } from '../../fs-util.ts';
import { recordForeignMetro, resolveProjectMetro, signalProcessTree, signalProcessTreeAsync } from '../../metro.ts';
import { createNdjsonWriter, type NdjsonWriter } from '../../ndjson.ts';
import { devServerAnswers, devServerProbeOf, type DevServerProbe } from '../../ports.ts';
import type { PluginDevServerSource } from '../../integrations/project-registry.ts';
import { fillDevServerUrl } from '../../project-plugin.ts';
import { captureProcessToken, inspectProcessIdentity } from '../../process-identity.ts';
import { spawnEntry } from '../../spawn-entry.ts';
import { resolveMetroSharedCache } from '../../optimizations.ts';
import { clearSupervisor, loadConfig, setSupervisor } from '../../workspace/config.ts';
import { ensureWorkspaceStorage, workspaceDir, workspaceLogsDir } from '../../workspace/paths.ts';
import {
  idleMinutesSetting,
  maintenanceKeepSetting,
  metroPortSetting,
  resolveProjectSettings,
  runnableMetroCommand,
  METRO_COMMAND_PORT,
} from '../../workspace/settings.ts';
import {
  clearWorkspaceStateKeys,
  readWorkspaceState,
  withWorkspaceStateLock,
  writeWorkspaceState,
} from '../../workspace/workspace-state.ts';
import { shutDownIdleDevices } from '../../devices/idle-shutdown.ts';
import { workspaceDeviceLastUseAt } from '../../devices/activity.ts';
import { withIdleWorkspace } from '../../workspace/in-use.ts';
import { liveShareKeepReason } from '../../local-server.ts';
import { detectProviders, planMetroReach, PUBLIC_METRO_ENV, tunnelStartRemedy } from '../../engine/metro-reach.ts';
import { ownStoreEngine } from '../../daemon/engine-switch.ts';
import type { ManagedProvider } from '../../engine/metro-reach.ts';
import { metroRequestAt } from '../passes/idle-stop.ts';
import {
  childRecords,
  METRO_RUN_ACCEPT,
  readOutputTail,
  tailChildOutput,
  truncateOutputLine,
  type ChildOutput,
  type MetroRunMessage,
  type OutputTail,
  type ServerLaunch,
} from './child-server.ts';
import { retakeClaim, stopHelperProcess, stopProcessGroup } from './group-stop.ts';
import { workspaceIdleProbe } from './idle-stop.ts';
import { watchHostedMetro } from './hosted-metro.ts';
import { devServerStopLevel, devServerStopRecord, describeDevServerStop } from './stop-cause.ts';
import { trackMetroWatchRoots, type MetroWatchRoots, type MetroWatchState } from './watchman-roots.ts';
import { injectedDigest, injectedDir } from './injected.ts';
import { metroStoreRoot, registerMetroStore } from './metro-store.ts';
import { devServerNodeLine, withProjectNode } from './project-node.ts';
import { outputRecord } from './output-records.ts';
import { commandServerLaunch } from './server-command.ts';
import { expoServerLaunch, repositoryRoot } from './server-expo.ts';
import {
  clearExpoMetroTunnel,
  clearManagedMetroTunnel,
  clearWorkspaceSupervisor,
  detectDevServer,
  MODE_COMMAND,
  MODE_EXPO,
  MODE_REPACK,
  readMetroTunnel,
  type ManagedTunnelRecord,
} from './state.ts';
import { repackServerLaunch } from './server-repack.ts';

type Log = (level: 'debug' | 'info' | 'warn' | 'error', event: string, msg: string) => void;
type Answer = Record<string, unknown>;

const HEARTBEAT_FRESH_MS = 3000;
const PROBE_MS = 500;
const READY_MS = 120_000;
const STOP_MS = 5000;
const SUCCESSOR_WAIT_MS = 10_000;
const HANDSHAKE_MS = 20_000;
const HELPER_PROTOCOL = 1;
const IDLE_POINT_MS = 2 * 60_000;
const GROUPS = process.platform !== 'win32';

/** A project plugin's dev server as Stim resolved it when it first started it: what a restart runs again. */
interface PluginServer {
  /** The plugin package that declares it. */
  plugin: string;
  /** The argv with its executable resolved and its placeholders filled. */
  command: string[];
  env: Record<string, string>;
  probe: DevServerProbe;
}

/** How a workspace's Metro starts, kept in its claim so that a restart or an adopting stimd starts it the same way. */
interface Launch {
  /** Expo's own tunnel (`expo start --tunnel`). */
  tunnel: boolean;
  /** The managed tunnel's origin, which Metro and Expo put in the URLs they serve. */
  publicOrigin: string | null;
  /** A plugin's dev server, which runs in command mode; null for every other dev server. */
  server?: PluginServer | null;
}

interface MetroChild {
  root: string;
  launch: Launch;
  port: number;
  mode: string;
  digest: string | null;
  pid: number;
  processToken: string;
  startedAt: string;
  claim: ClaimHandle;
  writer: NdjsonWriter;
  /** The helper that is the dev server's parent; null for a dev server a stimd without helpers started. */
  helper: { pid: number; processToken: string } | null;
  /** The helper process when this stimd spawned it, whose exit it hears at once. */
  helperProcess: ChildProcess | null;
  /** The follower of the output files of a dev server without a helper. */
  tail: OutputTail | null;
  /** Whether it answered once, after which a fresh heartbeat alone proves it runs. */
  ready: boolean;
  /** When an ensure last answered with it, which an idle stop decided earlier does not override. */
  ensuredAt: number;
  gone: boolean;
  stopping?: boolean;
  /** Ends the wait for the child's first answer, which a stop does before it queues. */
  readiness?: AbortController;
  /** Number of active callers waiting for an unready starting child to answer. */
  startingWaiters?: number;
  /** Closes the hosted Metro links this child serves. */
  closeLinks: (() => Promise<void>) | null;
  roots: MetroWatchRoots | null;
  /** Whether its Metro requests reach `metro.ndjson`, without which no idle stop can tell it is unused. */
  observesRequests: boolean;
  /** Whether a stop could not verify that its process group exited. */
  unverified?: boolean;
}

interface TunnelChild {
  claim: ClaimHandle;
  pid: number;
  processToken: string;
  url: string;
  startedAt: string;
}

const invocations = new Map<string, Invocation & { workspace: string }>();

export function setMetroInvocation(root: string, context: Invocation & { workspace: string }): void {
  try {
    invocations.set(realpathSync(root), context);
  } catch {}
}

const children = new Map<string, MetroChild>();
const tunnels = new Map<string, TunnelChild>();
/** Claims left pending by a helper that ended before it reported its dev server, with the refusal that names them. */
const pendingClaims = new Map<string, { path: string; refusal: Answer }>();
const busy = new Map<string, Promise<Answer>>();
const queued = new Map<string, number>();
const pendingStops = new Map<string, Array<{ pid: unknown; processToken: unknown }>>();
const hasPendingStop = (child: MetroChild): boolean =>
  pendingStops.get(child.root)?.some((t) => t.pid === child.pid && t.processToken === child.processToken) ?? false;
let backgroundStopped = false;
let closingChildren = false;
let tickWork: Promise<void> | null = null;
let closeWork: Promise<void> | null = null;
let cleanupFailure: unknown;
let onCleanupFailure: ((error: unknown) => boolean) | undefined;

/**
 * Starts supervising. `onFailure` hears of a child whose cleanup could not be verified; when it answers true, stimd goes
 * on, the child's claim keeps guarding its workspace, and the next stop or tick checks that child again.
 */
export function openMetroChildren(onFailure?: (error: unknown) => boolean): void {
  backgroundStopped = false;
  closingChildren = false;
  closeWork = null;
  cleanupFailure = undefined;
  onCleanupFailure = onFailure;
}

export function metroCleanupPending(): boolean {
  return cleanupFailure !== undefined;
}

export function metroEngineDirs(): string[] {
  return [...children.values()].flatMap((child) =>
    typeof child.claim.details.engineDir === 'string' ? [child.claim.details.engineDir] : [],
  );
}

function failedCleanup(error: unknown): void {
  if (cleanupFailure !== undefined) return;
  cleanupFailure = error;
  if (onCleanupFailure?.(error) === true) cleanupFailure = undefined;
}

export function stopMetroTicks(): void {
  backgroundStopped = true;
}

const claimRoot = (root: string, kind: 'metro' | 'tunnel') => join(workspaceDir(root), `${kind}.claim`);
const heartbeatFile = (root: string) => join(workspaceDir(root), 'metro.heartbeat');
const outputFiles = (root: string): ChildOutput => ({
  stdout: join(workspaceLogsDir(root), 'metro.stdout.log'),
  stderr: join(workspaceLogsDir(root), 'metro.stderr.log'),
});

/**
 * The child's `metro.ndjson` writer, which stamps its records with the child's injected digest. While a helper runs,
 * the helper alone rotates the file: this writer then opens it for each record, so it follows a rotation and never
 * rotates.
 * @ref LLP 0018#the-dev-servers-helper -- one owner rotates metro.ndjson
 */
function metroWriter(root: string, digest: string | null, rotate: boolean): NdjsonWriter {
  const file = join(workspaceLogsDir(root), 'metro.ndjson');
  // compat C6 permanent
  const fields = digest ? { inj: digest } : {};
  // compat end
  if (rotate) return createNdjsonWriter(file, { maxBytes: LOG_ROTATE_BYTES, fields });
  const totals = { written: 0, dropped: 0, lastError: null as Error | null };
  return {
    file,
    write(entry) {
      const once = createNdjsonWriter(file, { fields });
      const ok = once.write(entry);
      const result = once.close();
      totals.written += result.written;
      totals.dropped += result.dropped;
      totals.lastError = result.lastError ?? totals.lastError;
      return ok;
    },
    close: () => ({ file, ...totals }),
    get written() {
      return totals.written;
    },
    get dropped() {
      return totals.dropped;
    },
    get lastError() {
      return totals.lastError;
    },
  };
}

function heartbeatFresh(child: MetroChild, now = Date.now()): boolean {
  if (child.mode === MODE_COMMAND) return false;
  const beat = readJsonObject(heartbeatFile(child.root));
  return (
    child.ready &&
    beat !== null &&
    beat.pid === child.pid &&
    beat.port === child.port &&
    now - Number(beat.at) < HEARTBEAT_FRESH_MS
  );
}

/** Whether the child still runs: its helper's identity, or for a dev server without a helper its own. */
function running(child: MetroChild): boolean {
  if (child.gone) return false;
  return inspectProcessIdentity(child.helper ?? child) === 'same';
}

function answer(child: MetroChild, state = 'running'): Answer {
  const own = injectedDigest();
  return {
    op: 'metro',
    state,
    pid: child.pid,
    port: child.port,
    mode: child.mode,
    // compat C6 permanent
    ...(child.digest !== own ? { foreign: true } : {}),
    // compat end
  };
}

function lastLine(file: string): string {
  return truncateOutputLine(readOutputTail(file, 1).at(-1)?.trim() ?? '');
}

function launchOf(details: Record<string, unknown>): Launch {
  return {
    tunnel: details.tunnel === true,
    publicOrigin: typeof details.publicOrigin === 'string' ? details.publicOrigin : null,
    server: pluginServerOf(details.server),
  };
}

function pluginServerOf(value: unknown): PluginServer | null {
  if (!isJsonObject(value)) return null;
  const { plugin, command, env } = value;
  const probe = devServerProbeOf(value);
  const vars: Record<string, string> = {};
  for (const [name, entry] of isJsonObject(env) ? Object.entries(env) : [])
    if (typeof entry === 'string') vars[name] = entry;
  return typeof plugin === 'string' &&
    Array.isArray(command) &&
    command.length > 0 &&
    command.every((arg) => typeof arg === 'string') &&
    isJsonObject(env) &&
    Object.keys(vars).length === Object.keys(env).length &&
    probe
    ? { plugin, command, env: vars, probe }
    : null;
}

/** What shows the child's dev server answers: its plugin's probe, or Metro's `/status`. */
function childAnswers(child: Pick<MetroChild, 'port' | 'launch'>): Promise<boolean> {
  return devServerAnswers(child.port, child.launch.server?.probe ?? null, AbortSignal.timeout(PROBE_MS));
}

/**
 * The plugin dev server's argv and environment for `port`, its executable found on PATH from the plugin's directory,
 * or why it cannot start.
 * @ref LLP 0014#use-fixed-invocations -- a bare name resolves on PATH from the plugin's directory, never from the project root
 */
function resolvePluginServer(
  root: string,
  port: number,
  source: PluginDevServerSource,
  env: NodeJS.ProcessEnv,
): PluginServer | { code: string; message: string; remedy: string } {
  const [executable, ...args] = source.devServer.command;
  const program = getExecutor().findExecutable(executable, { cwd: source.dir, env });
  if (!program)
    return {
      code: 'STIM_PLUGIN_DEV_SERVER',
      message: `The plugin ${source.package} could not start its dev server: ${executable} is not ${isAbsolute(executable) ? 'an executable file' : 'on PATH'}.`,
      remedy: `Install ${executable}${isAbsolute(executable) ? '' : ' and put it on PATH'}, then run this again; stim doctor checks the setup.`,
    };
  const fill = (value: string) => fillDevServerUrl(value.replaceAll(METRO_COMMAND_PORT, String(port)), port);
  return {
    plugin: source.package,
    command: [
      program,
      ...args.map((arg) => (arg === '{root}' ? root : arg === METRO_COMMAND_PORT ? String(port) : arg)),
    ],
    env: Object.fromEntries(Object.entries(source.devServer.env ?? {}).map(([name, value]) => [name, fill(value)])),
    probe: { path: source.devServer.ready.path },
  };
}

/** The stop a command asked for with `requestDevServerStop`, else what `trigger` says, or null for neither. */
function stopRecord(
  root: string,
  processToken: string,
  trigger: Parameters<typeof devServerStopRecord>[0] | null,
  at = new Date().toISOString(),
): DevServerStopRecord | null {
  const request = readDevServerStopRequest(readWorkspaceState(root));
  const own = request?.processToken === processToken ? request : null;
  return own || trigger ? devServerStopRecord(trigger ?? { kind: 'signal', signal: 'SIGTERM' }, own, at) : null;
}

/** The exit the dev server's helper recorded, when it is this dev server's. */
function exitOf(root: string, server: { pid: number; processToken: string }) {
  const exit = readMetroExit(root);
  return exit?.pid === server.pid && exit.processToken === server.processToken ? exit : null;
}

/** Records in workspace state and `metro.ndjson` that a dev server ended, and drops its heartbeat and exit file. */
function recordEnded(
  root: string,
  server: { pid: number; processToken: string },
  writer: NdjsonWriter,
  release: () => void,
  msg: string,
  level: 'info' | 'warn' | 'error',
  stop: DevServerStopRecord | null,
): void {
  try {
    withWorkspaceStateLock(root, () => {
      if (stop) writeWorkspaceState(root, { [IDLE_STOP_KEY]: stop });
      clearWorkspaceStateKeys(root, [DEV_SERVER_STOP_REQUEST_KEY]);
    });
  } catch {}
  try {
    clearWorkspaceSupervisor(root, server);
    clearSupervisor(root, server);
  } catch {}
  rmSync(heartbeatFile(root), { force: true });
  if (exitOf(root, server)) rmSync(metroExitFile(root), { force: true });
  release();
  writer.write({ src: 'metro', level, event: 'supervisor_stopped', msg, ...(stop ? { stop } : {}) });
}

/** How a dev server's end reads in `metro.ndjson`, from its stop record. */
function endedMessage(mode: string, pid: number, stop: DevServerStopRecord | null): string {
  return stop?.reason === 'requested'
    ? `the ${mode} dev server exited; ${describeDevServerStop(stop)}`
    : `${stop ? describeDevServerStop(stop) : `the ${mode} dev server exited`} (pid ${pid})`;
}

/** Forgets a child that exited or was stopped: its record, its claim, its tail and its hosted links. */
function forget(
  child: MetroChild,
  msg: string,
  level: 'info' | 'warn' | 'error' = 'info',
  stop: DevServerStopRecord | null = null,
  roots: MetroWatchRoots | null = null,
): void {
  if (child.gone) return;
  child.gone = true;
  child.tail?.stop();
  void child.closeLinks?.();
  if (children.get(child.root) === child) children.delete(child.root);
  recordEnded(child.root, child, child.writer, () => releaseClaim(child.claim), msg, level, stop);
  if (!roots) {
    child.writer.close();
    return;
  }
  void roots
    .beforeClose()
    .then(() => roots.afterClose())
    .finally(() => child.writer.close());
}

/** Keeps what the child's watch root tracker knows in its claim, where a stimd that adopts the child reads it. */
function saveWatch(child: MetroChild, watch: MetroWatchState): void {
  if (child.gone) return;
  try {
    child.claim = updateClaimDetails(child.claim, { ...child.claim.details, watch }) ?? child.claim;
  } catch {}
}

const strings = (list: unknown) =>
  Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : null;

function watchOf(value: unknown): MetroWatchState {
  return isJsonObject(value)
    ? { before: strings(value.before), owned: strings(value.owned) ?? [] }
    : { before: null, owned: [] };
}

/** Forgets a child whose process tree exited without a stop from this stimd, with the cause it can name. */
function forgetExited(child: MetroChild, code: number | null, signal: string | null, at?: string): void {
  const stop = stopRecord(child.root, child.processToken, { kind: 'server-exit', mode: child.mode, code, signal }, at);
  forget(child, endedMessage(child.mode, child.pid, stop), stop ? devServerStopLevel(stop) : 'warn', stop, child.roots);
}

/** Whether the dev server's helper recorded its exit or is gone; it writes the exit just before it ends. */
function helperEnded(child: MetroChild): boolean {
  if (!child.helper) return false;
  if (exitOf(child.root, child)) return true;
  const status = inspectProcessIdentity(child.helper);
  return status === 'gone' || status === 'different';
}

/**
 * Settles the workspace's dev server first when its helper has ended, so a start or stop that comes before the next
 * tick records the exit the helper wrote instead of a stop. Returns whether it did.
 * @ref LLP 0018#the-dev-servers-helper -- a recorded exit is settled before an ensure or a stop
 */
async function settleIfHelperEnded(root: string): Promise<boolean> {
  const child = children.get(root);
  if (!child?.helper || child.stopping || child.gone) return false;
  if (!helperEnded(child)) return false;
  await settleHelperEnded(child);
  return true;
}

/**
 * Settles a dev server whose helper ended: with the exit the helper recorded, else, since the helper ended without
 * recording one, by stopping what is left of its process group and logging the end as unknown.
 */
async function settleHelperEnded(child: MetroChild): Promise<void> {
  if (child.gone || !child.helper) return;
  const exit = exitOf(child.root, child);
  if (exit) return settleExited(child, exit.code, exit.signal, exit.exitedAt);
  const why = `the dev-server helper pid ${child.helper.pid} ended without recording how dev server pid ${child.pid} ended`;
  child.stopping = true;
  try {
    await stopGroup(child);
  } catch (error) {
    child.unverified = true;
    throw unverifiedChild(child.claim, child, `${why}. ${error instanceof Error ? error.message : String(error)}`);
  }
  const stop = stopRecord(child.root, child.processToken, {
    kind: 'server-exit',
    mode: child.mode,
    code: null,
    signal: null,
  });
  const output = helperLogTail(child.root);
  forget(
    child,
    `${why}; its exit code is unknown${output ? `. The end of metro-run.log:\n${output}` : ''}`,
    'error',
    stop,
    child.roots,
  );
}

/** The last 50 lines, at most 4 KB, of the helper's own output, which the next helper start truncates. */
function helperLogTail(root: string): string {
  try {
    return readFileSync(join(workspaceLogsDir(root), 'metro-run.log'), 'utf8')
      .slice(-4096)
      .trim()
      .split('\n')
      .slice(-50)
      .join('\n');
  } catch {
    return '';
  }
}

/**
 * Settles a child that exited without a stop from this stimd. Windows has no process groups, and `taskkill /T` reaches
 * only a live tree: there the exit of a node this stimd spawned is its whole tree, but a `metro.command` wrapper such as
 * cmd or yarn can leave Metro running as an orphan, so its claim stays unresolved.
 */
function settleExited(child: MetroChild, code: number | null, signal: string | null, at?: string): void {
  if (!GROUPS && child.mode === MODE_COMMAND)
    failedCleanup(unverifiedChild(child.claim, child, `Could not confirm the dev-server tree exited.`));
  else forgetExited(child, code, signal, at);
}

async function gone(alive: () => boolean, ms: number): Promise<boolean> {
  for (const deadline = Date.now() + ms; alive() && Date.now() < deadline;)
    await new Promise((done) => setTimeout(done, 50));
  return !alive();
}

/**
 * Where children lead their own process group and the child's identity is known, its claim keeps that child: it stays
 * held while any member of the group runs and frees once none does. Otherwise it records an unknown child.
 */
function unverifiedChild(
  claim: ClaimHandle,
  child: { pid: number; processToken?: string | null },
  reason: string,
): Error {
  const { pid, processToken } = child;
  const known = GROUPS && pid > 0 && processToken ? { pid, processToken } : null;
  if (known) setClaimChild(claim, known);
  else markClaimChildPending(claim);
  return Object.assign(new Error(`${reason} Claim remains at ${claim.path}.`), {
    code: 'STIM_CLAIM_UNAVAILABLE',
    remedy: known
      ? `List the process group with \`pgrep -g ${pid}\` and stop it with \`kill -TERM -${pid}\`; the claim reads live while any member runs. Then run ${claimRemoveCommand(claim.path)}.`
      : `Verify ${pid ? `pid ${pid} and its descendants have` : 'the dev-server process tree has'} stopped, then run ${claimRemoveCommand(claim.path)}.`,
    reportCleanup: true,
    ...(known ? { reportChild: known } : {}),
  });
}

/**
 * Windows has no process groups: stops the dev server's tree by its own pid with `taskkill /T /F`, once its identity
 * reads `same`. The stop is confirmed by the leader's exit, not by taskkill's status, so a taskkill that fails because
 * the leader just exited still confirms.
 */
async function stopTree(child: MetroChild): Promise<void> {
  const unconfirmed = (detail: string) =>
    new Error(`Could not confirm shutdown of dev-server pid ${child.pid}: ${detail}.`);
  const identity = inspectProcessIdentity(child);
  if (identity === 'unknown') throw unconfirmed('its identity reads unknown');
  if (identity !== 'same') return;
  const taskkill = windowsSystemExecutable('taskkill.exe');
  const failed = await getExecutor()
    .runFileAsync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeoutMs: 30_000, killSignal: 'SIGKILL' })
    .then(
      () => null,
      (error: { status?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }) => error,
    );
  const alive = () => ['same', 'unknown'].includes(inspectProcessIdentity(child));
  if (!(await gone(alive, STOP_MS)))
    throw unconfirmed(
      failed
        ? `taskkill /T /F exited ${String(failed.status ?? failed.message)}: ${`${String(failed.stdout ?? '')} ${String(failed.stderr ?? '')}`.replace(/\s+/g, ' ').trim()}`
        : `its identity still reads ${inspectProcessIdentity(child)} ${STOP_MS / 1000} s after taskkill`,
    );
}

/** Stops what runs of the dev server's process group, checking the leader's identity before each signal. */
async function stopGroup(child: MetroChild): Promise<void> {
  if (!GROUPS) return stopTree(child);
  await stopProcessGroup(child, { termMs: STOP_MS });
}

async function stopChild(child: MetroChild, why: string): Promise<void> {
  if (child.stopping && cleanupFailure) throw cleanupFailure;
  if (!child.stopping && helperEnded(child)) return settleHelperEnded(child);
  child.stopping = true;
  await child.roots?.beforeClose();
  let selfExited = false;
  try {
    if (!GROUPS) {
      await stopTree(child);
      const helper = child.helper;
      if (helper && !(await gone(() => ['same', 'unknown'].includes(inspectProcessIdentity(helper)), STOP_MS)))
        throw new Error(
          `Could not confirm shutdown of dev-server helper pid ${helper.pid}: its identity still reads same or unknown ${STOP_MS / 1000} s after the dev server stopped.`,
        );
    } else {
      if (child.helper) {
        const leader = inspectProcessIdentity(child);
        selfExited = leader === 'gone' || leader === 'different';
        const helper = child.helper;
        if (selfExited) await gone(() => inspectProcessIdentity(helper) === 'same', STOP_MS);
        await stopHelperProcess(helper, {
          graceMs: 2 * STOP_MS + 3000,
          label: 'dev-server helper',
          stopGroup: () => stopGroup(child),
        });
      }
      await stopGroup(child);
    }
  } catch (error) {
    child.unverified = true;
    throw unverifiedChild(child.claim, child, error instanceof Error ? error.message : String(error));
  }
  await child.roots?.afterClose();
  const exit = selfExited ? exitOf(child.root, child) : null;
  if (exit) {
    const stop = stopRecord(
      child.root,
      child.processToken,
      { kind: 'server-exit', mode: child.mode, code: exit.code, signal: exit.signal },
      exit.exitedAt,
    );
    return forget(child, endedMessage(child.mode, child.pid, stop), stop ? devServerStopLevel(stop) : 'warn', stop);
  }
  const stop = stopRecord(child.root, child.processToken, null);
  forget(
    child,
    `stimd stopped the ${child.mode} dev server: ${stop ? describeDevServerStop(stop) : why}`,
    'info',
    stop,
  );
}

/** How a person checks that no dev server Stim lost track of still listens on `port`, then removes its claim. */
function portCheck(port: number | null | undefined, removeCommand: string): string {
  const listening = GROUPS ? `lsof -nP -iTCP:${port} -sTCP:LISTEN` : `netstat -ano | findstr :${port}`;
  return `${port ? `Check whether a dev server still listens on port ${port} with \`${listening}\` and stop it` : 'Check that no dev server of this workspace still runs'}, then run ${removeCommand}.`;
}

/** The refusal for a claim a helper left pending in this stimd, until a person removes the claim. */
function pendingRefusal(root: string): Answer | null {
  const held = pendingClaims.get(root);
  if (held && existsSync(held.path)) return held.refusal;
  pendingClaims.delete(root);
  return null;
}

/** Runs `work` after every earlier piece of work on `key`, so no two ensure, restart or stop of one child overlap. */
function serialize(key: string, work: () => Promise<Answer>): Promise<Answer> {
  if (closingChildren) return Promise.resolve({ op: 'error', code: 'metro', message: 'The Stim daemon is ending.' });
  queued.set(key, (queued.get(key) ?? 0) + 1);
  const run = (busy.get(key) ?? Promise.resolve({}))
    .catch(() => ({}))
    .then(work)
    .catch((error: unknown) => {
      if (error instanceof Error && 'reportCleanup' in error) failedCleanup(error);
      return {
        op: 'error',
        code: error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'metro',
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && 'remedy' in error && typeof error.remedy === 'string'
          ? { remedy: error.remedy }
          : {}),
      };
    });
  busy.set(key, run);
  void run.finally(() => {
    if (busy.get(key) === run) busy.delete(key);
    const left = (queued.get(key) ?? 1) - 1;
    if (left > 0) queued.set(key, left);
    else queued.delete(key);
  });
  return run;
}

/** Records a running child where `status`, `stop`, the idle stage, Desktop and `machine-usage` look for a dev server. */
function record(child: MetroChild, hmrUpdates: boolean): void {
  const entry = {
    pid: child.pid,
    processToken: child.processToken,
    port: child.port,
    mode: child.mode,
    startedAt: child.startedAt,
    ...(typeof child.claim.details.engineDir === 'string' ? { engineDir: child.claim.details.engineDir } : {}),
    ...(hmrUpdates ? { hmrUpdates } : {}),
    // @ref LLP 0023#project-plugin-dev-server -- status, stop and reload read the probe from this record, never the manifest
    ...(child.launch.server ? { probe: child.launch.server.probe } : {}),
  };
  writeWorkspaceState(child.root, { supervisor: entry });
  clearWorkspaceStateKeys(child.root, [IDLE_STOP_KEY]);
  setSupervisor(child.root, entry);
}

/** The bare React Native host, `metro-host.cjs` from this build's injected files, run with the project's Node. */
function hostLaunch(
  root: string,
  port: number,
  env: Record<string, string>,
  writer: NdjsonWriter,
  baseEnv: NodeJS.ProcessEnv,
  resetCache: boolean,
): ServerLaunch {
  const settings = resolveProjectSettings(root).settings;
  const storeRoot = resolveMetroSharedCache(settings) ? metroStoreRoot(root) : null;
  if (storeRoot) registerMetroStore(storeRoot);
  const runWithOwnNode = process.platform === 'win32';
  const node = withProjectNode(root, baseEnv, { top: repositoryRoot(root) ?? root });
  if (node.pinned)
    writer.write({
      src: 'metro',
      level: 'info',
      event: 'project_node',
      msg: devServerNodeLine('Metro', node.pinned, runWithOwnNode),
    });
  return {
    command: runWithOwnNode ? process.execPath : 'node',
    args: [
      join(injectedDir() ?? '', 'metro-host.cjs'),
      '--root',
      root,
      '--port',
      String(port),
      '--logs-dir',
      workspaceLogsDir(root),
      '--heartbeat',
      heartbeatFile(root),
      ...(storeRoot ? ['--store-root', storeRoot] : []),
      ...(resetCache ? ['--reset-cache'] : []),
    ],
    env: { ...node.env, FORCE_COLOR: '0', ...env },
    observesRequests: true,
  };
}

/** Opens the hosted Metro links (`device-host.metro.link`, reverse ports, agent relay) this workspace's sessions ask for. */
function serveLinks(child: MetroChild, log: Log): void {
  try {
    child.closeLinks = watchHostedMetro(child.root, child.port, child.processToken, (msg) =>
      child.writer.write({ src: 'metro', level: 'warn', event: 'hosted_metro_link_failed', msg }),
    );
  } catch (error) {
    log('warn', 'metro_links_failed', `${child.root}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function start(
  root: string,
  port: number,
  log: Log,
  operationEnv: NodeJS.ProcessEnv | undefined,
  launch: Launch,
  resetCache: boolean,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  if (launch.tunnel) {
    const stopped = await serialize(`tunnel:${root}`, () => stopTunnelFor(root, log));
    if (stopped.op === 'error' || stopped.state === 'failed')
      return {
        op: 'error',
        code: 'metro-start',
        message: `the managed tunnel could not be stopped before Expo's own tunnel: ${String(stopped.reason ?? stopped.message)}`,
      };
  }
  await checkStorage();
  ensureWorkspaceStorage(root);
  const logsDir = workspaceLogsDir(root);
  mkdirSync(logsDir, { recursive: true });
  const settings = resolveProjectSettings(root).settings;
  const baseEnv = operationEnv ?? invocations.get(root)?.forwarded.env ?? process.env;
  const command = runnableMetroCommand(settings);
  const detected = detectDevServer(root, command);
  const mode = launch.server ? MODE_COMMAND : detected.mode;
  // @ref LLP 0023#project-plugin-dev-server -- a restart runs the plugin's dev server Stim recorded, never the manifest again
  const plugin = launch.server ?? (detected.plugin ? resolvePluginServer(root, port, detected.plugin, baseEnv) : null);
  if (plugin && !('plugin' in plugin)) return { op: 'error', ...plugin };
  launch = { ...launch, server: plugin };
  const digest = injectedDigest();
  const details = { port, mode, digest, engineDir: ownStoreEngine()?.build ?? null, ...launch };
  let attempt: ReturnType<typeof tryAcquireClaim>;
  try {
    attempt = tryAcquireClaim({ root: claimRoot(root, 'metro'), mode: 'exclusive', label: 'Metro', details });
  } catch (error) {
    if (!isClaimRefusal(error)) throw error;
    return { op: 'error', code: error.code, message: error.message, remedy: portCheck(port, error.removeCommand) };
  }
  if (attempt.pending) releaseClaim(attempt.pending);
  if (!attempt.acquired)
    return { op: 'error', code: 'metro-claimed', message: `another process holds ${claimRoot(root, 'metro')}` };
  const claim = attempt.acquired;
  rmSync(heartbeatFile(root), { force: true });
  settleUnclaimedExit(root, log);
  const writer = metroWriter(root, digest, false);
  const env = {
    STIM_METRO_HEARTBEAT: heartbeatFile(root),
    STIM_METRO_PORT: String(port),
    ...(digest ? { STIM_INJECTED_DIGEST: digest } : {}),
    ...(launch.publicOrigin
      ? { [PUBLIC_METRO_ENV]: launch.publicOrigin, EXPO_PACKAGER_PROXY_URL: launch.publicOrigin }
      : {}),
  };
  clearExpoMetroTunnel(root);
  let created: MetroChild | undefined;
  let watched: MetroWatchState | undefined;
  const roots = trackMetroWatchRoots({
    workspaceRoot: root,
    writer,
    onChange: (watch) => (created ? saveWatch(created, watch) : (watched = watch)),
  });
  let server: ServerLaunch;
  try {
    server = launch.server
      ? commandServerLaunch({
          root,
          port,
          logsDir,
          command: launch.server.command,
          writer,
          extraEnv: { ...env, ...launch.server.env },
          baseEnv,
          source: `the plugin ${launch.server.plugin}`,
        })
      : command
        ? commandServerLaunch({ root, port, logsDir, command, writer, extraEnv: env, baseEnv })
        : mode === MODE_EXPO
          ? await expoServerLaunch({
              root,
              port,
              logsDir,
              writer,
              settings,
              extraEnv: env,
              baseEnv,
              tunnel: launch.tunnel,
              resetCache,
            })
          : mode === MODE_REPACK
            ? repackServerLaunch({ root, port, logsDir, writer, extraEnv: env, baseEnv, resetCache })
            : hostLaunch(root, port, env, writer, baseEnv, resetCache);
  } catch (error) {
    releaseClaim(claim);
    writer.close();
    const message = error instanceof Error ? error.message : String(error);
    const refusal =
      error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('STIM_')
        ? {
            code: error.code,
            ...('remedy' in error && typeof error.remedy === 'string' ? { remedy: error.remedy } : {}),
          }
        : { code: 'metro-start' };
    return { op: 'error', ...refusal, message };
  }
  const spawned = await spawnHelper(root, port, mode, server, launch.tunnel, claim);
  if ('refusal' in spawned) {
    writer.close();
    return spawned.refusal;
  }
  const { helper, helperProcess, pid, processToken } = spawned;
  const observesRequests = server.observesRequests;
  let observed = claim;
  try {
    observed =
      updateClaimDetails(claim, {
        ...claim.details,
        observesRequests,
        starting: true,
        helper: { ...helper, protocol: HELPER_PROTOCOL },
      }) ?? claim;
  } catch {}
  helperProcess.send(METRO_RUN_ACCEPT, () => {});
  if (GROUPS) helperProcess.unref();
  const child: MetroChild = {
    root,
    launch,
    port,
    mode,
    digest,
    pid,
    processToken,
    claim: observed,
    writer,
    helper,
    helperProcess,
    startedAt: new Date().toISOString(),
    tail: null,
    ready: false,
    ensuredAt: Date.now(),
    gone: false,
    closeLinks: null,
    roots,
    observesRequests,
  };
  children.set(root, child);
  created = child;
  if (watched) saveWatch(child, watched);
  record(child, observesRequests);
  recordForeignMetro(root, port, {});
  roots.started(pid);
  serveLinks(child, log);
  helperProcess.once('exit', () => {
    if (child.stopping || child.gone) return;
    void serialize(root, async () => {
      if (children.get(root) === child && !child.stopping) await settleHelperEnded(child);
      return {};
    });
  });
  writer.write({
    src: 'metro',
    level: 'info',
    event: 'supervisor_started',
    msg: `stimd started the ${mode} dev server pid ${pid} on port ${port} for ${root}, with helper pid ${helper.pid}`,
  });
  log('info', 'metro_started', `${root}: the ${mode} dev server pid ${pid} on port ${port}`);
  return awaitReady(child, outputFiles(root).stderr, signal);
}

/**
 * Starts the dev server's helper and waits for it to report the dev server it started, which then becomes the claim's
 * child. Until then the claim's child is pending. A helper that ends without reporting leaves it pending, since Stim
 * cannot tell whether a dev server it started still runs, and the refusal says how to check the port and remove the claim.
 * @ref LLP 0018#the-dev-servers-helper -- the claim child stays pending until the helper reports
 */
async function spawnHelper(
  root: string,
  port: number,
  mode: string,
  server: ServerLaunch,
  tunnel: boolean,
  claim: ClaimHandle,
): Promise<
  | { helper: { pid: number; processToken: string }; helperProcess: ChildProcess; pid: number; processToken: string }
  | { refusal: Answer }
> {
  markClaimChildPending(claim);
  const logFd = openSync(join(workspaceLogsDir(root), 'metro-run.log'), 'w', 0o600);
  let helperProcess: ChildProcess;
  try {
    helperProcess = getExecutor().spawn(
      process.execPath,
      [spawnEntry('metro-run'), root, mode, ...(tunnel ? ['--tunnel'] : []), '--', server.command, ...server.args],
      { cwd: root, env: server.env, detached: GROUPS, stdio: ['ignore', logFd, logFd, 'ipc'] },
    );
  } catch (error) {
    releaseClaim(claim);
    return {
      refusal: {
        op: 'error',
        code: 'metro-start',
        message: `the dev-server helper did not start: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  } finally {
    closeSync(logFd);
  }
  const helperPid = helperProcess.pid;
  const helperToken = helperPid === undefined ? null : captureProcessToken(helperPid);
  const ended = new Promise<void>((done) => {
    if (helperProcess.exitCode !== null || helperProcess.signalCode !== null) done();
    helperProcess.once('exit', () => done());
    helperProcess.once('error', () => done());
  });
  const outcome = await new Promise<MetroRunMessage | 'ended' | 'timeout'>((done) => {
    const timer = setTimeout(() => done('timeout'), HANDSHAKE_MS);
    helperProcess.on('message', (message: unknown) => {
      if (isJsonObject(message) && (message.type === 'registered' || message.type === 'failed')) {
        clearTimeout(timer);
        done(message as MetroRunMessage);
      }
    });
    const onEnd = () => {
      clearTimeout(timer);
      done('ended');
    };
    if (helperProcess.exitCode !== null || helperProcess.signalCode !== null) onEnd();
    helperProcess.once('exit', onEnd);
    helperProcess.once('error', onEnd);
  });
  if (typeof outcome === 'object' && outcome.type === 'registered' && helperPid !== undefined && helperToken) {
    setClaimChild(claim, { pid: outcome.pid, processToken: outcome.processToken });
    return {
      helper: { pid: helperPid, processToken: helperToken },
      helperProcess,
      pid: outcome.pid,
      processToken: outcome.processToken,
    };
  }
  if (outcome === 'timeout' || (typeof outcome === 'object' && outcome.type === 'registered')) {
    if (
      helperPid !== undefined &&
      helperToken &&
      inspectProcessIdentity({ pid: helperPid, processToken: helperToken }) === 'same'
    )
      helperProcess.kill('SIGTERM');
    await Promise.race([ended, new Promise((done) => setTimeout(done, STOP_MS + 3000))]);
  } else await ended;
  const exit = readMetroExit(root);
  const proven =
    (typeof outcome === 'object' && outcome.type === 'failed') || (exit !== null && exit.helperPid === helperPid);
  const still = helperProcess.exitCode === null && helperProcess.signalCode === null;
  if (proven && !still) {
    if (exit?.helperPid === helperPid) rmSync(metroExitFile(root), { force: true });
    releaseClaim(claim);
    return {
      refusal: {
        op: 'error',
        code: 'metro-start',
        message: `the dev server did not start: ${typeof outcome === 'object' && outcome.type === 'failed' ? outcome.message : 'its helper stopped it before reporting it'}`,
      },
    };
  }
  const refusal = {
    op: 'error',
    code: 'STIM_CLAIM_UNAVAILABLE',
    message: `The dev-server helper pid ${helperPid ?? 'unknown'} ${still ? 'did not report the dev server it started and still runs' : 'ended before it reported the dev server it started'}, so Stim cannot tell whether a dev server it started still runs. ${claim.path} stays held.`,
    remedy: `${still && helperPid !== undefined ? `Stop the helper with \`kill ${helperPid}\`. ` : ''}${portCheck(port, claimFilesRemoveCommand(claim.path))}`,
  };
  pendingClaims.set(root, { path: claim.path, refusal });
  return { refusal };
}

/** Records that `child` answered, so a stimd that adopts it later does not wait for it to start. */
function markReady(child: MetroChild): void {
  child.ready = true;
  child.startingWaiters = 0;
  if (child.claim.details.starting !== true) return;
  const { starting: _starting, ...details } = child.claim.details;
  try {
    child.claim = updateClaimDetails(child.claim, details) ?? child.claim;
  } catch {}
}

/**
 * Waits up to `READY_MS` for a child this stimd just started, or adopted while it was starting, to answer. A stop ends
 * the wait at once. When the command
 * that asked for it ends first, a child that still does not answer stops, unless another request for the workspace is
 * queued behind this one and will use it.
 */
async function awaitReady(child: MetroChild, stderr: string, signal: AbortSignal | undefined): Promise<Answer> {
  const readiness = new AbortController();
  child.readiness = readiness;
  child.startingWaiters = (child.startingWaiters ?? 0) + 1;
  let transferred = false;
  try {
    for (const deadline = Date.now() + READY_MS; Date.now() < deadline;) {
      if (readiness.signal.aborted || hasPendingStop(child))
        return { op: 'error', code: 'metro-stopping', message: 'a stop ended the dev server before it answered' };
      if (!running(child))
        return {
          op: 'error',
          code: 'metro-exited',
          message: lastLine(stderr) || 'the dev server exited before it answered',
        };
      if (await childAnswers(child)) {
        markReady(child);
        return answer(child, 'started');
      }
      if (signal?.aborted) {
        if ((child.startingWaiters ?? 0) <= 1 && (queued.get(child.root) ?? 0) <= 1)
          await stopChild(child, 'the command that started it ended before it answered');
        return { op: 'error', code: 'cancelled', message: 'the operation ended before the dev server answered' };
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    if (signal) {
      transferred = true;
      stopWhenOperationEnds(child, signal);
    }
    return answer(child, 'starting');
  } finally {
    if (!transferred && child.startingWaiters) child.startingWaiters -= 1;
    if (child.readiness === readiness) child.readiness = undefined;
  }
}

/** After `READY_MS`, a child that still does not answer stops when the requesting operation ends, as it does before. */
function stopWhenOperationEnds(child: MetroChild, signal: AbortSignal): void {
  let released = false;
  const stop = () =>
    void serialize(child.root, async () => {
      if (!released) {
        released = true;
        if (child.startingWaiters) child.startingWaiters -= 1;
      }
      if (children.get(child.root) !== child || child.ready || !running(child)) return answer(child, 'starting');
      if (await childAnswers(child)) {
        markReady(child);
        return answer(child, 'started');
      }
      if ((child.startingWaiters ?? 0) === 0 && (queued.get(child.root) ?? 0) <= 1)
        await stopChild(child, 'the command that started it ended before it answered');
      return answer(child, 'starting');
    });
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
}

async function stopUnreadyIfAbandoned(root: string): Promise<void> {
  const child = children.get(root);
  if (!child || child.ready || !running(child)) return;
  if ((child.startingWaiters ?? 0) !== 0 || (queued.get(root) ?? 0) > 1) return;
  if (await childAnswers(child)) {
    markReady(child);
    return;
  }
  await stopChild(child, 'the command that started it ended before it answered');
}

async function ensure(
  root: string,
  port: number,
  launch: boolean,
  log: Log,
  operationEnv?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  options: Launch & { resetCache?: boolean; attachOnly?: boolean } = { tunnel: false, publicOrigin: null },
): Promise<Answer> {
  const attachOnly = options.attachOnly === true;
  const pending = pendingRefusal(root);
  if (pending) return pending;
  await adoptFromPredecessor(root, log);
  await settleIfHelperEnded(root);
  if (signal?.aborted) {
    await stopUnreadyIfAbandoned(root);
    return { op: 'error', code: 'cancelled', message: 'the operation ended' };
  }
  const child = children.get(root);
  if (child?.stopping && cleanupFailure) throw cleanupFailure;
  if (child) child.ensuredAt = Date.now();
  // @ref LLP 0023#project-plugin-dev-server -- a same-port replacement runs the plugin's dev server Stim recorded
  const recorded = child && child.port === port ? (child.launch.server ?? null) : null;
  if (child && child.port === port && running(child)) {
    if (!child.ready && hasPendingStop(child))
      return { op: 'error', code: 'metro-stopping', message: 'a stop ended the dev server before it answered' };
    // compat C6 permanent
    if (!attachOnly && launch && child.digest !== injectedDigest() && !(await checkStorage()))
      await stopChild(child, 'a launch restarts a Metro of other injected files');
    // compat end
    // @ref LLP 0012#a-command-does-not-continue-across-a-stimd-restart -- an adopted or starting Metro is waited for, not restarted
    else if (!child.ready) return awaitReady(child, outputFiles(root).stderr, signal);
    else if (heartbeatFresh(child) || (await childAnswers(child))) {
      markReady(child);
      return answer(child);
    } else if (attachOnly) return { op: 'error', code: 'metro-exited', message: 'the dev server stopped answering' };
    else
      await stopChild(
        child,
        `no heartbeat for ${HEARTBEAT_FRESH_MS / 1000} s and ${child.launch.server?.probe.path ?? '/status'} did not answer`,
      );
  }
  if (attachOnly) return { op: 'error', code: 'metro-exited', message: 'the dev server exited before it answered' };
  if (child && (child.port !== port || !running(child)))
    await stopChild(child, child.port === port ? 'it no longer runs' : `the workspace now uses port ${port}`);
  const found = await resolveProjectMetro(port, root);
  if (found.metro) {
    recordForeignMetro(root, port, found);
    return { op: 'metro', state: found.metro.processToken ? 'supervisor' : 'foreign', pid: found.metro.pid, port };
  }
  if (found.notOurs) return { op: 'error', code: 'port-taken', message: found.notOurs };
  if (signal?.aborted) return { op: 'error', code: 'cancelled', message: 'the operation ended' };
  const { resetCache = false, attachOnly: _attachOnly, ...how } = options;
  return start(
    root,
    port,
    log,
    operationEnv,
    recorded && !how.server ? { ...how, server: recorded } : how,
    resetCache,
    signal,
  );
}

/**
 * `metro.ensure {root, port?, launch?, tunnel?, publicOrigin?, resetCache?}`: makes sure the workspace's Metro runs as
 * a child of this stimd and answers `{op: 'metro', state, pid, port, mode}`. A spawned child whose handle runs and
 * whose heartbeat is under 3 s old answers at once; a stale heartbeat probes `/status` for 500 ms and restarts Metro
 * when it fails. A Metro on the port that runs from the project and that Stim did not start is reused and recorded in
 * `metro.foreign.json`. With `launch`, a Metro of other injected files is restarted first. A Metro this call starts
 * runs Expo's own tunnel with `tunnel`, serves `publicOrigin` (a managed tunnel's URL) and, with `resetCache`, starts
 * with empty Metro caches; a restart keeps the first two.
 */
export function ensureMetro(
  params: unknown,
  log: Log,
  operationEnv?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Answer> {
  if (closingChildren) return Promise.resolve({ op: 'error', code: 'metro', message: 'The Stim daemon is ending.' });
  const fields = isJsonObject(params) ? params : {};
  let root: string;
  try {
    root = realpathSync(String(fields.root));
  } catch {
    return Promise.resolve({ op: 'error', code: 'bad-root', message: `no workspace at ${String(fields.root)}` });
  }
  const portEnv =
    process.platform === 'win32'
      ? Object.entries(operationEnv ?? {}).find(([name]) => name.toUpperCase() === 'STIM_METRO_PORT')?.[1]
      : operationEnv?.STIM_METRO_PORT;
  const override = portEnv
    ? metroPortSetting(resolveProjectSettings(root).settings, { STIM_METRO_PORT: portEnv })
    : null;
  if (override?.error) return Promise.resolve({ op: 'error', code: 'bad-port', message: override.error });
  const port = Number.isInteger(fields.port)
    ? Number(fields.port)
    : (override?.port ?? loadConfig()?.projects?.[root]?.metroPort);
  if (!port) return Promise.resolve({ op: 'error', code: 'no-port', message: `${root} has no Metro port` });
  const child = children.get(root);
  if (
    !busy.has(root) &&
    child?.helperProcess &&
    child.ready &&
    !child.stopping &&
    !hasPendingStop(child) &&
    child.port === port &&
    fields.launch !== true &&
    running(child) &&
    heartbeatFresh(child)
  ) {
    child.ensuredAt = Date.now();
    return Promise.resolve(answer(child));
  }
  const options = {
    tunnel: fields.tunnel === true,
    publicOrigin: typeof fields.publicOrigin === 'string' ? fields.publicOrigin : null,
    resetCache: fields.resetCache === true,
    attachOnly: fields.attachOnly === true,
  };
  return serialize(root, () => ensure(root, port, fields.launch === true, log, operationEnv, signal, options));
}

function stopRoot(requested: string): string | null {
  try {
    return realpathSync(requested);
  } catch {
    return isAbsolute(requested) && isAbsentPath(requested) ? requested : null;
  }
}

export function stopManagedMetro(params: unknown, log: Log): Promise<Answer> {
  const fields = isJsonObject(params) ? params : {};
  const root = stopRoot(String(fields.root));
  if (root === null)
    return Promise.resolve({ op: 'error', code: 'bad-root', message: 'The workspace is unavailable.' });
  const target = { pid: fields.pid, processToken: fields.processToken };
  const list = pendingStops.get(root) ?? [];
  list.push(target);
  pendingStops.set(root, list);
  const current = children.get(root);
  if (current && current.pid === fields.pid && current.processToken === fields.processToken) current.readiness?.abort();
  return serialize(root, async () => {
    const pending = pendingRefusal(root);
    if (pending) return pending;
    await adoptFromPredecessor(root, log);
    const ended = children.get(root);
    if ((await settleIfHelperEnded(root)) && ended?.pid === fields.pid && ended?.processToken === fields.processToken)
      return { op: 'metro.stopped', state: 'stopped' };
    const child = children.get(root);
    if (!child) {
      const unresolved = readClaimSet(claimRoot(root, 'metro')).unresolved[0];
      if (!unresolved) return { op: 'metro.stopped', state: 'not-owned' };
      const port = loadConfig()?.projects?.[root]?.metroPort;
      return {
        op: 'error',
        code: 'STIM_CLAIM_REFUSED',
        message: describeClaimProblem(unresolved),
        remedy: portCheck(port, claimFilesRemoveCommand(unresolved.path)),
      };
    }
    if (child.pid !== fields.pid || child.processToken !== fields.processToken)
      return { op: 'error', code: 'metro-changed', message: 'The managed dev server changed before it could stop.' };
    await stopChild(child, 'requested by a command');
    return { op: 'metro.stopped', state: 'stopped' };
  }).finally(() => {
    const active = pendingStops.get(root);
    if (!active) return;
    const index = active.indexOf(target);
    if (index >= 0) active.splice(index, 1);
    if (active.length === 0) pendingStops.delete(root);
  });
}

/** `op.begin {params: {workspace}}`'s flag: the workspace's Metro loaded other injected files, so it is foreign until a restart. */
export function metroOpFlags(params: unknown): Answer {
  let child: MetroChild | undefined;
  try {
    if (isJsonObject(params) && typeof params.workspace === 'string')
      child = children.get(realpathSync(params.workspace));
  } catch {}
  const digest = child ? child.digest : predecessorDigest(params);
  // compat C6 permanent
  return digest !== undefined && digest !== injectedDigest() ? { metroForeign: true } : {};
  // compat end
}

function predecessorDigest(params: unknown): string | null | undefined {
  try {
    if (!isJsonObject(params) || typeof params.workspace !== 'string') return undefined;
    const digest = predecessorClaim(realpathSync(params.workspace))?.details.digest;
    return digest === undefined ? undefined : typeof digest === 'string' ? digest : null;
  } catch {
    return undefined;
  }
}

/** The workspaces whose dev servers stop when this stimd exits: on Windows, every one it runs; elsewhere, none. */
export function metroRootsEndingWithStimd(): string[] {
  return GROUPS ? [] : [...new Set([...children.keys(), ...tunnels.keys()])];
}

/** Whether this stimd supervises any Metro or tunnel child, which keeps it running whatever `daemon.mode` says. */
export function metroChildrenRun(): boolean {
  return children.size > 0 || tunnels.size > 0 || busy.size > 0;
}

function offsetsOf(value: unknown): Record<'stdout' | 'stderr', number> | undefined {
  return isJsonObject(value) && typeof value.stdout === 'number' && typeof value.stderr === 'number'
    ? { stdout: value.stdout, stderr: value.stderr }
    : undefined;
}

/**
 * Takes over the Metro and tunnel children an earlier stimd of this home left running, by their claims: a claim whose
 * holder is gone and whose child runs. It runs at boot and on every tick, for a predecessor still exiting at boot.
 * Windows has no process groups, so there its children stop with their stimd and nothing is adopted.
 */
export function adoptMetroChildren(log: Log): void {
  if (!GROUPS) return;
  let paths: string[];
  try {
    paths = Object.keys(loadConfig()?.projects ?? {});
  } catch (error) {
    log(
      'warn',
      'metro_adopt_failed',
      `the config cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  for (const path of paths) {
    adoptAt(path, log);
    settleUnclaimedExit(path, log);
  }
}

function helperOf(value: unknown): { pid: number; processToken: string } | null {
  return isJsonObject(value) && typeof value.pid === 'number' && typeof value.processToken === 'string'
    ? { pid: value.pid, processToken: value.processToken }
    : null;
}

/**
 * Settles the exit a helper recorded when no claim of this home still holds its dev server: the stimd that ran it
 * ended before it. The stop goes to workspace state when the recorded dev server is the workspace's; any other exit
 * file is logged and removed.
 * @ref LLP 0018#the-dev-servers-helper -- an exit recorded while no stimd ran is settled by the next one
 */
function settleUnclaimedExit(root: string, log: Log): void {
  if (children.has(root)) return;
  const exit = readMetroExit(root);
  if (!exit) return;
  try {
    if (readClaimSet(claimRoot(root, 'metro')).live.some((holder) => holder.child?.pid === exit.pid)) return;
  } catch {
    return;
  }
  const supervisor = readWorkspaceState(root)?.supervisor;
  const writer = metroWriter(root, null, true);
  const ended = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code ?? 'unknown'}`;
  if (isJsonObject(supervisor) && supervisor.pid === exit.pid && supervisor.processToken === exit.processToken) {
    const mode = String(supervisor.mode);
    const stop = stopRecord(
      root,
      exit.processToken,
      { kind: 'server-exit', mode, code: exit.code, signal: exit.signal },
      exit.exitedAt,
    );
    recordEnded(
      root,
      exit,
      writer,
      () => {},
      endedMessage(mode, exit.pid, stop),
      stop ? devServerStopLevel(stop) : 'warn',
      stop,
    );
  } else {
    writer.write({
      src: 'metro',
      level: 'warn',
      event: 'dev_server_exit_unclaimed',
      msg: `dev server pid ${exit.pid} ended (${ended}) at ${exit.exitedAt}, after Stim stopped tracking it`,
    });
    rmSync(metroExitFile(root), { force: true });
  }
  writer.close();
  log('info', 'metro_exit_settled', `${root}: dev server pid ${exit.pid} ended (${ended}) while no stimd ran it`);
}

function adoptAt(path: string, log: Log): void {
  if (!GROUPS) return;
  for (const holder of children.has(path) ? [] : readClaimSet(claimRoot(path, 'metro')).live) {
    const claim = retakeClaim(holder, claimRoot(path, 'metro'), 'Metro');
    if (!claim || !holder.child) continue;
    const digest = typeof holder.details.digest === 'string' ? holder.details.digest : null;
    const mode = String(holder.details.mode);
    const helper = helperOf(holder.details.helper);
    const writer = metroWriter(path, digest, helper === null);
    const child: MetroChild = {
      root: path,
      launch: launchOf(holder.details),
      port: Number(holder.details.port),
      mode,
      digest,
      ...holder.child,
      startedAt: holder.startedAt,
      claim,
      writer,
      helper,
      helperProcess: null,
      // compat C30 until 2.1.0
      tail: helper
        ? null
        : tailChildOutput(
            outputFiles(path),
            childRecords({ log: writer, toRecord: outputRecord(mode) }).push,
            offsetsOf(holder.details.offsets),
          ),
      // compat end
      ready: holder.details.starting !== true,
      ensuredAt: 0,
      gone: false,
      closeLinks: null,
      roots: null,
      observesRequests: holder.details.observesRequests === true,
    };
    children.set(path, child);
    child.roots = trackMetroWatchRoots({
      workspaceRoot: path,
      writer,
      known: watchOf(holder.details.watch),
      onChange: (watch) => saveWatch(child, watch),
    });
    child.roots.started(child.pid);
    serveLinks(child, log);
    const supervisor = readWorkspaceState(path)?.supervisor;
    if (isJsonObject(supervisor) && typeof claim.details.engineDir === 'string')
      writeWorkspaceState(path, { supervisor: { ...supervisor, engineDir: claim.details.engineDir } });
    else if (!isJsonObject(supervisor)) record(child, child.observesRequests);
    log(
      'info',
      'metro_adopted',
      `${path}: adopted the ${child.mode} dev server pid ${child.pid}${child.digest !== injectedDigest() ? ', of other injected files' : ''}`,
    );
  }
  for (const holder of tunnels.has(path) ? [] : readClaimSet(claimRoot(path, 'tunnel')).live) {
    const claim = retakeClaim(holder, claimRoot(path, 'tunnel'), 'tunnel');
    if (!claim || !holder.child) continue;
    const tunnel: TunnelChild = {
      claim,
      ...holder.child,
      url: typeof holder.details.url === 'string' ? holder.details.url : '',
      startedAt: typeof holder.details.startedAt === 'string' ? holder.details.startedAt : holder.startedAt,
    };
    tunnels.set(path, tunnel);
    if (!tunnel.url)
      void serialize(`tunnel:${path}`, async () => {
        if (tunnels.get(path) === tunnel) await stopTunnel(path, tunnel);
        return {};
      });
  }
}

/** The live Metro claim of a workspace this stimd does not supervise yet: another stimd's that is still exiting. */
function predecessorClaim(root: string): ClaimHolder | undefined {
  if (children.has(root)) return undefined;
  return readClaimSet(claimRoot(root, 'metro')).live.find((holder) => holder.child && holder.owner.pid !== process.pid);
}

/** Waits up to `SUCCESSOR_WAIT_MS` for the stimd that holds the workspace's Metro claim to exit, then adopts its Metro. */
async function adoptFromPredecessor(root: string, log: Log): Promise<void> {
  const holder = predecessorClaim(root);
  if (!holder) return;
  await gone(() => inspectProcessIdentity(holder.owner) === 'same', SUCCESSOR_WAIT_MS);
  adoptAt(root, log);
}

/** Whether nothing used the child's workspace since `since`: no Metro request, no device use, no blocker. */
async function idlePoint(child: MetroChild, since: number): Promise<boolean> {
  const probe = workspaceIdleProbe(child.root);
  const metro = metroRequestAt(child.root, since, true);
  if (typeof metro !== 'number' || Date.parse(child.startedAt) > since) return false;
  return Math.max(probe.lastActivityAt(), metro > 0 ? metro : 0) <= since && (await probe.blocker()) === null;
}

/**
 * The tick's Metro hook: forgets children that exited, restarts a Metro of other injected files at its workspace's
 * next idle point, and, while no pass runs (`daemon.mode` off), stops a Metro that served no request and no Stim
 * command for the workspace's `idle.minutes`, with the workspace's devices idle as long, as the supervisor's own idle
 * timers did. Under `on` the idle stage does both, and `report` acts on nothing.
 */
export function metroTick(mode: DaemonMode, log: Log): Promise<void> {
  if (backgroundStopped || closingChildren) return Promise.resolve();
  if (tickWork) return tickWork;
  tickWork = (async () => {
    adoptMetroChildren(log);
    for (const child of children.values()) {
      if (busy.has(child.root)) continue;
      if (child.stopping) {
        if (child.unverified && inspectProcessIdentity(child) === 'gone' && !processGroupAlive(child.pid))
          forget(child, `the ${child.mode} dev server whose stop could not be verified has exited (pid ${child.pid})`);
        continue;
      }
      const decidedAt = Date.now();
      if (child.helper) {
        if (!helperEnded(child)) {
          if (inspectProcessIdentity(child.helper) === 'unknown') continue;
        } else {
          await serialize(child.root, async () => {
            if (children.get(child.root) === child && !child.stopping) await settleHelperEnded(child);
            return {};
          });
          continue;
        }
      } else if (!running(child)) {
        if (GROUPS && processGroupAlive(child.pid)) continue;
        settleExited(child, null, null);
        continue;
      }
      // compat C6 permanent
      if (child.digest !== injectedDigest() && (await idlePoint(child, Date.now() - IDLE_POINT_MS))) {
        if (backgroundStopped) break;
        await restartAt(child, decidedAt, 'it loaded other injected files; restarting it at an idle point', log, true);
        continue;
      }
      // compat end
      // compat C30 until 2.1.0
      if (!child.helper && (await idlePoint(child, Date.now() - IDLE_POINT_MS))) {
        if (backgroundStopped) break;
        await restartAt(child, decidedAt, 'it runs without a helper; restarting it at an idle point', log, true);
        continue;
      }
      // compat end
      if (mode !== 'off' || !child.observesRequests) continue;
      const settings = resolveProjectSettings(child.root).settings;
      const minutes = idleMinutesSetting(settings);
      if (minutes <= 0 || maintenanceKeepSetting(settings)) continue;
      const idleMs = minutes * 60_000;
      if (await idlePoint(child, Date.now() - idleMs)) {
        if (backgroundStopped) break;
        await restartAt(
          child,
          decidedAt,
          `no Metro request or Stim command for ${minutes} minutes (idle.minutes)`,
          log,
          false,
          {
            [IDLE_STOP_KEY]: { reason: 'idle', at: new Date().toISOString(), idleMinutes: minutes },
          },
          idleMs,
        );
      } else {
        const usedAt = workspaceDeviceLastUseAt(child.root);
        if (!Number.isFinite(usedAt) || Date.now() - usedAt >= idleMs) await shutDownIdle(child, idleMs, log);
      }
    }
    for (const [root, tunnel] of tunnels)
      if (
        !busy.has(`tunnel:${root}`) &&
        inspectProcessIdentity(tunnel) === 'gone' &&
        !(GROUPS && processGroupAlive(tunnel.pid))
      ) {
        forgetTunnel(root, tunnel);
      }
  })()
    .catch((error: unknown) => {
      if (error instanceof Error && 'reportCleanup' in error) failedCleanup(error);
      throw error;
    })
    .finally(() => {
      tickWork = null;
    });
  return tickWork;
}

/**
 * Shuts down, through centralized teardown, the workspace's owned devices idle for `idleMs` while the passes do not act
 * and no live share keeps them, under the workspace's native-run lock. Returns what it did and kept, for the log.
 */
async function shutDownIdle(
  child: MetroChild,
  idleMs: number,
  log: Log,
  reason?: typeof DEVICE_METRO_IDLE_STOP_REASON,
): Promise<string[]> {
  const lines: string[] = [];
  try {
    if (await liveShareKeepReason(child.root)) return lines;
    await withIdleWorkspace(
      child.root,
      () =>
        shutDownIdleDevices(
          child.root,
          idleMs,
          (entry) => {
            child.writer.write({ src: 'metro', ...entry });
            lines.push(entry.msg);
          },
          Date.now(),
          reason ? { reason, kept: (line) => lines.push(line) } : {},
        ),
      { purpose: 'device idle shutdown', supervisor: false, managedLocks: false },
    );
  } catch (error) {
    log(
      'warn',
      'device_idle_shutdown_failed',
      `${child.root}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return lines;
}

/**
 * Stops the child, unless an ensure took it over meanwhile, and starts it again when `again`, all in its root's turn.
 * An idle stop (`idleMs`) first shuts down the workspace's devices idle as long.
 */
function restartAt(
  child: MetroChild,
  decidedAt: number,
  why: string,
  log: Log,
  again: boolean,
  state: Record<string, unknown> = {},
  idleMs?: number,
): Promise<Answer> {
  return serialize(child.root, async () => {
    if (children.get(child.root) !== child || child.gone || child.ensuredAt >= decidedAt) return {};
    if (again && (await checkStorage())) return {};
    const devices = idleMs ? await shutDownIdle(child, idleMs, log, DEVICE_METRO_IDLE_STOP_REASON) : [];
    await stopChild(child, [why, ...devices].join('; '));
    writeWorkspaceState(child.root, state);
    if (!again) return {};
    const context = invocations.get(child.root);
    const restart = () => ensure(child.root, child.port, false, log, undefined, undefined, child.launch);
    const answered = context ? await withInvocation(context, new AbortController().signal, restart) : await restart();
    if (answered.op === 'error') log('warn', 'metro_restart_failed', `${child.root}: ${String(answered.message)}`);
    return answered;
  });
}

const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, '');

const providerOf = (tunnel: TunnelChild): ManagedProvider => tunnel.claim.details.provider as ManagedProvider;

const recordOf = (tunnel: TunnelChild): ManagedTunnelRecord => ({
  kind: 'managed',
  provider: providerOf(tunnel),
  pid: tunnel.pid,
  url: tunnel.url,
  port: Number(tunnel.claim.details.port),
  startedAt: tunnel.startedAt,
  processToken: tunnel.processToken,
  ...(typeof tunnel.claim.details.logFile === 'string' ? { logFile: tunnel.claim.details.logFile } : {}),
});

const tunnelAnswer = (tunnel: TunnelChild, reused: boolean): Answer => {
  const { kind: _kind, ...fields } = recordOf(tunnel);
  return { op: 'tunnel', reused, ...fields };
};

const unreachable = (message: string, remedy: string): Answer => ({
  op: 'error',
  code: 'STIM_REMOTE_METRO_UNREACHABLE',
  message,
  remedy,
});

function recordTunnel(root: string, tunnel: TunnelChild): void {
  const recorded = recordOf(tunnel);
  withWorkspaceStateLock(root, () => writeWorkspaceState(root, { metroTunnel: { ...recorded } }));
  const stored = readMetroTunnel(root);
  if (stored?.kind !== 'managed' || stored.pid !== recorded.pid || stored.processToken !== recorded.processToken)
    throw new Error('The workspace did not retain this tunnel ownership record.');
}

/**
 * `tunnel.ensure {root, port, mode, isExpo?, ngrokUrl?, requireReachable?}`: the workspace's managed tunnel as a child of
 * this stimd in its own process group with file stdio, claimed under `tunnel.claim`, recorded as the workspace's
 * `metroTunnel`, answering `{op: 'tunnel', url, pid, provider, reused}`. Which providers run and in what order is decided
 * here: with `auto`, ngrok then cloudflared, each tried until one prints a URL; a named provider alone. A running
 * tunnel of the same port and a provider this call would try is reused; another one refuses.
 * @ref LLP 0016#stimd-runs-the-managed-tunnel -- one owner for the tunnel, its provider order and its record
 */
export function ensureTunnel(
  params: unknown,
  log: Log,
  operationEnv?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Answer> {
  if (closingChildren) return Promise.resolve({ op: 'error', code: 'metro', message: 'The Stim daemon is ending.' });
  const fields = isJsonObject(params) ? params : {};
  let root: string;
  try {
    root = realpathSync(String(fields.root));
  } catch {
    return Promise.resolve({ op: 'error', code: 'bad-root', message: `no workspace at ${String(fields.root)}` });
  }
  const mode = TUNNEL_MODES.find((name) => name === fields.mode);
  if (!mode || mode === 'off')
    return Promise.resolve({ op: 'error', code: 'bad-mode', message: `no managed tunnel mode ${String(fields.mode)}` });
  const port = Number(fields.port);
  if (!Number.isInteger(port) || port <= 0)
    return Promise.resolve({ op: 'error', code: 'bad-port', message: `no port ${String(fields.port)}` });
  const env = operationEnv ?? invocations.get(root)?.forwarded.env;
  const available = detectProviders((bin) => {
    try {
      return Boolean(getExecutor().findExecutable(bin, env ? { env } : undefined));
    } catch {
      return false;
    }
  }, mode);
  const plan = planMetroReach({ mode, metroPort: port, isExpo: fields.isExpo === true, available });
  if ('failed' in plan) return Promise.resolve(unreachable(plan.failed, plan.remedy));
  if (!('start' in plan))
    return Promise.resolve({ op: 'error', code: 'bad-mode', message: `no managed tunnel for mode ${mode}` });
  const candidates: readonly ManagedProvider[] = mode === 'auto' ? available : [plan.start];
  const ngrokUrl = typeof fields.ngrokUrl === 'string' ? fields.ngrokUrl : null;
  const requireReachable = fields.requireReachable !== false;
  return serialize(`tunnel:${root}`, async () => {
    adoptAt(root, log);
    let known = tunnels.get(root);
    if (known && !known.url) {
      await stopTunnel(root, known);
      known = undefined;
    }
    if (known && inspectProcessIdentity(known) === 'same') {
      const reusable =
        known.claim.details.port === port &&
        candidates.includes(providerOf(known)) &&
        (!ngrokUrl || normalizeUrl(known.url) === normalizeUrl(ngrokUrl));
      if (!reusable)
        return {
          op: 'error',
          code: 'STIM_REMOTE_START_REQUIRED',
          message: 'A different managed Metro tunnel is already running for this workspace.',
          remedy: 'Run `stim stop`, then `stim start --remote`.',
        };
      const stored = readMetroTunnel(root);
      if (stored?.kind !== 'managed' || stored.pid !== known.pid || stored.processToken !== known.processToken)
        recordTunnel(root, known);
      return tunnelAnswer(known, true);
    }
    if (known) forgetTunnel(root, known);
    return startTunnelChild(root, port, candidates, ngrokUrl, requireReachable, env, signal);
  });
}

async function startTunnelChild(
  root: string,
  port: number,
  providers: readonly ManagedProvider[],
  ngrokUrl: string | null,
  requireReachable: boolean,
  env: NodeJS.ProcessEnv | undefined,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const attempt = tryAcquireClaim({
    root: claimRoot(root, 'tunnel'),
    mode: 'exclusive',
    label: 'tunnel',
    details: { port },
  });
  if (attempt.pending) releaseClaim(attempt.pending);
  if (!attempt.acquired)
    return { op: 'error', code: 'tunnel-claimed', message: `another process holds ${claimRoot(root, 'tunnel')}` };
  const claim = attempt.acquired;
  const { startTunnel, startTunnelSequence } = await import('../../engine/tunnel.ts');
  const startedAt = new Date().toISOString();
  const started = await startTunnelSequence({
    env,
    claims: [claim],
    signal,
    providers,
    port,
    ngrokUrl,
    requireReachable,
    start: (options) => {
      updateClaimDetails(claim, { port, provider: options.provider, startedAt });
      return startTunnel(options);
    },
  });
  if ('failed' in started) {
    if (started.cleanupFailed) throw unverifiedChild(claim, { pid: 0 }, started.reason);
    releaseClaim(claim);
    return unreachable(
      `Could not start a managed Metro tunnel for port ${port}.`,
      tunnelStartRemedy(started.reason, signal?.aborted === true),
    );
  }
  const tunnel: TunnelChild = {
    claim:
      updateClaimDetails(claim, {
        provider: started.provider,
        port,
        url: normalizeUrl(started.url),
        logFile: started.logFile,
        startedAt,
      }) ?? claim,
    pid: started.pid,
    processToken: started.processToken,
    url: normalizeUrl(started.url),
    startedAt,
  };
  try {
    recordTunnel(root, tunnel);
  } catch (error) {
    const message = `Could not record the managed Metro tunnel: ${error instanceof Error ? error.message : String(error)}`;
    const stopped = await started.cleanup();
    if (stopped.status === 'failed')
      throw unverifiedChild(claim, started, `${message} ${stopped.reason ?? 'Cleanup failed.'}`);
    releaseClaim(tunnel.claim);
    return unreachable(
      message,
      'The tunnel process was stopped. Fix the workspace write error, then retry `stim start --remote`.',
    );
  }
  tunnels.set(root, tunnel);
  return tunnelAnswer(tunnel, false);
}

/**
 * `tunnel.stop {root, pid?, processToken?}`: stops the workspace's managed tunnel by its claim, one this stimd runs or
 * one an earlier stimd left, whether or not the workspace records it, and clears its record. With `pid` and
 * `processToken` it stops only that tunnel. A record with no claim is cleared: no tunnel of it runs. Answers `{op: 'tunnel.stopped', state}` with `state` `stopped`, `missing` (nothing
 * runs) or `failed` and a `reason`.
 * @ref LLP 0016#stimd-runs-the-managed-tunnel -- the claim, not the record, says what runs
 */
export function stopManagedTunnel(params: unknown, log: Log): Promise<Answer> {
  const fields = isJsonObject(params) ? params : {};
  const root = stopRoot(String(fields.root));
  if (root === null)
    return Promise.resolve({ op: 'error', code: 'bad-root', message: 'The workspace is unavailable.' });
  return serialize(`tunnel:${root}`, () => stopTunnelFor(root, log, fields.pid, fields.processToken));
}

async function stopTunnelFor(root: string, log: Log, pid?: unknown, processToken?: unknown): Promise<Answer> {
  const changed = { op: 'error', code: 'tunnel-changed', message: 'The managed tunnel changed before it could stop.' };
  adoptAt(root, log);
  const owned = tunnels.get(root);
  if (owned) {
    if (pid !== undefined && (owned.pid !== pid || owned.processToken !== processToken)) return changed;
    await stopTunnel(root, owned);
    return { op: 'tunnel.stopped', state: 'stopped' };
  }
  const claims = readClaimSet(claimRoot(root, 'tunnel'));
  const other = claims.live[0];
  if (other)
    return {
      op: 'tunnel.stopped',
      state: 'failed',
      reason: `process ${other.owner.pid} still holds ${claimRoot(root, 'tunnel')}, which runs a tunnel; retry when it exits.`,
    };
  const unresolved = claims.unresolved[0];
  if (unresolved)
    return {
      op: 'tunnel.stopped',
      state: 'failed',
      reason: describeClaimProblem(unresolved),
    };
  const recorded = readMetroTunnel(root);
  if (recorded?.kind !== 'managed') return { op: 'tunnel.stopped', state: 'missing' };
  if (pid !== undefined && (recorded.pid !== pid || (recorded.processToken ?? undefined) !== processToken))
    return changed;
  const { removeRecordedTunnelLogFile } = await import('../../engine/tunnel.ts');
  removeRecordedTunnelLogFile(recorded.logFile);
  withWorkspaceStateLock(root, () => clearManagedMetroTunnel(root, recorded));
  return { op: 'tunnel.stopped', state: 'missing' };
}

async function stopTunnel(root: string, tunnel: TunnelChild): Promise<void> {
  if (!GROUPS) {
    let stopped = false;
    try {
      stopped =
        inspectProcessIdentity(tunnel) === 'same' &&
        (await signalProcessTreeAsync(tunnel.pid, 'SIGKILL', { platform: 'win32' })) &&
        (await gone(() => inspectProcessIdentity(tunnel) !== 'gone', STOP_MS));
    } catch {}
    if (!stopped)
      throw unverifiedChild(tunnel.claim, tunnel, `Could not confirm shutdown of tunnel pid ${tunnel.pid}.`);
    forgetTunnel(root, tunnel);
    return;
  }
  const alive = () => processGroupAlive(tunnel.pid);
  const verify = () => {
    if (inspectProcessIdentity(tunnel) !== 'same')
      throw unverifiedChild(tunnel.claim, tunnel, 'Could not verify the tunnel process group.');
  };
  if (!alive()) {
    forgetTunnel(root, tunnel);
    return;
  }
  verify();
  try {
    signalProcessTree(tunnel.pid, 'SIGTERM', { group: GROUPS });
  } catch {}
  if (!(await gone(alive, STOP_MS))) {
    verify();
    try {
      signalProcessTree(tunnel.pid, 'SIGKILL', { group: GROUPS });
    } catch {}
    if (!(await gone(alive, 1000)))
      throw unverifiedChild(tunnel.claim, tunnel, `Could not confirm shutdown of tunnel pid ${tunnel.pid}.`);
  }
  forgetTunnel(root, tunnel);
}

function forgetTunnel(root: string, tunnel: TunnelChild): void {
  tunnels.delete(root);
  try {
    withWorkspaceStateLock(root, () => clearManagedMetroTunnel(root, tunnel));
  } catch {}
  releaseClaim(tunnel.claim);
  if (typeof tunnel.claim.details.logFile === 'string') rmSync(tunnel.claim.details.logFile, { force: true });
}

/**
 * At stimd's exit: on Windows, where children cannot be re-adopted, stops them; elsewhere stops following them and
 * records how far it read their output in their claims, for the next stimd.
 */
export function closeMetroChildren(): Promise<void> {
  if (closeWork) return closeWork;
  backgroundStopped = true;
  closingChildren = true;
  closeWork = (async () => {
    await tickWork?.catch(() => {});
    await Promise.allSettled(busy.values());
    if (cleanupFailure) throw cleanupFailure;
    for (const child of children.values()) {
      if (!GROUPS) await stopChild(child, 'stimd exits');
      // compat C30 until 2.1.0
      else if (child.tail) {
        child.tail.stop();
        child.claim =
          updateClaimDetails(child.claim, { ...child.claim.details, offsets: child.tail.offsets() }) ?? child.claim;
      }
      // compat end
    }
    if (!GROUPS) for (const [root, tunnel] of tunnels) await stopTunnel(root, tunnel);
  })().catch((error: unknown) => {
    if (error instanceof Error && 'reportCleanup' in error) failedCleanup(error);
    throw error;
  });
  return closeWork;
}
