import { readFile, readlink, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { WebSocket } from 'ws';
import {
  automaticMachineEnabled,
  requireAutomaticMachine,
  isJsonObject,
  runId,
  mayRunHere,
  placementWord,
  saturation,
  stimBuildId,
  type BuildMachineCredential,
  type MachineCapacity,
  parseHostScreen,
  type HostScreen,
} from '@stim-cli/core/state';
import type { CcacheActivity, CompilationCacheActivity } from '../engine/build-facts.ts';
import { CCACHE_NOT_RUN, CCACHE_UNAVAILABLE } from '../engine/ccache.ts';
import { COMPILATION_CACHE_NOT_RUN, COMPILATION_CACHE_UNAVAILABLE } from '../engine/xcode.ts';
import { COMPILATION_CACHE_CORRUPT } from '../cache/compilation-cache-corruption.ts';
import { debugLog } from '../debug-log.ts';
import { reportRemoteFailure } from '../remote-log.ts';
import { getExecutor } from '../exec.ts';
import { git, gitAsync } from '../workspace/git.ts';
import { reportSignal } from '../report-runtime.ts';
import { readRubyVersion } from '../engine/deps.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { throwIfCancelled } from '../cancellation.ts';
import { operationState } from '../engine/operation-state.ts';
import { loadConfig } from '../workspace/config.ts';
import { recordBuildArea } from './build-areas.ts';
import { pairedMachines, resolveEndpoint, type Endpoint } from './build-machines.ts';
import { openAuthenticated, sayHello, type ConnectFailure } from './tailnet.ts';
import { MAX_CLIENT_MESSAGE_BYTES, type NoiseSocket } from '@stim-cli/core/noise-session';
import { manifestDigest } from './manifest.ts';
import {
  checkNativeTransferMembership,
  gitVisiblePaths,
  nativeTransferManifest,
  sourceManifest,
  type NativeTransferFile,
} from './native-source.ts';
import { SwiftpmDescriptionError, swiftpmSourceManifest } from '../integrations/swiftpm-source.ts';
import { nativeGradleTransfer, type GradleTransfer } from '../integrations/native-gradle-inputs.ts';
import type { NativeInputSnapshot } from '../integrations/native-inputs.ts';
import { configuredProjectPlugins } from '../integrations/projects.ts';
import { allowsSwiftpmPrefixMapping, type Optimizations } from '../optimizations.ts';
import type { Uncertain } from '../fingerprint/key.ts';
import type { FingerprintInputs } from '../fingerprint/operation.ts';
import { STIM_VERSION } from '../stim-version.ts';
import { spawnEntry, stimBuild } from '../spawn-entry.ts';
import { isReleaseConfiguration } from '../commands/ios/support.ts';
import { archiveMembersContained, listArchiveMembers, reactNativeBuildQuery } from './react-native-artifact.ts';
import { formatElapsed } from '../command-output.ts';
import { ABSOLUTE_WAIT_CEILING_MS, timeLeft, waitedOut, type WaitLimit } from '../engine/wait-queue.ts';
import { namedBuildMachine, OffloadRefusal, workerFailureReason } from '../build-placement.ts';
import type { PlacementCandidate } from '../placement-log.ts';
import { toolchainMismatches, toolchainNotes, cocoapodsDifference, type OffloadProblem } from './toolchain.ts';
import { OUTPUT_SILENCE_MS, heartbeatPhase, outputLine, silenceText } from './output-silence.ts';
import { buildsOnlyOnWorker, type BuildTarget, type WorkerToolchain } from '../engine/toolchain.ts';
import {
  ambientContext,
  artifactLinksContained,
  dependencyLockfile,
  swiftpmArtifactQuery,
  type StimContext,
} from '@stim-cli/core';
import {
  PEER,
  peerTooOld,
  type OffloadJobKind,
  type BuildRefusalReason,
  type BuildArtifactIdentity,
  type BuildOfferParams,
  type BuildOfferResult,
  type BuildPluginPins,
  type BuildStartParams,
  type BuildFingerprintParams,
  type BuildGradleArtifactQuery,
  type BuildReactNativeArtifactQuery,
  type BuildSwiftpmArtifactQuery,
  type BuildWarmth,
  type CachedBuildArtifact,
  type HostCapability,
} from '@stim-cli/core/protocol';

export const CONNECT_TIMEOUT_MS = 10_000;
export const OFFER_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 120_000;
const JOB_TIMEOUT_MS = 65 * 60_000;
const JOB_INSTALL_TIMEOUT_MS = 10 * 60_000;
const PACK_TIMEOUT_MS = 120_000;
const PING_MS = 15_000;
const SILENT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 2000;
const CLOSE_ABNORMAL = 1006;
const TURNED_AWAY = new Set(['unauthorized', 'forbidden', 'protocol-unsupported', 'server-key-mismatch']);
const RESUME_WINDOW_MS = 3 * 60_000;
const RESUME_DELAY_MS = 2000;
const RESUME_MAX_DELAY_MS = 15_000;
/** What `build.attach` answers for a job its stim-server does not hold, which is the case after the server restarted. */
const BUILD_JOB_UNKNOWN = /No such build job/;
const MAX_WORKER_RESTARTS = 2;
const MAX_REASON_CHARS = 2000;
const PAGE_BYTES = 48 * 1024;
const CHUNK_BYTES = 60 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024;
const DIGEST_BYTES = 32;

export function buildPlacementCandidates(
  selected: string,
  hostBuilds = true,
): {
  machines: BuildMachineCredential[];
  localEnabled: boolean;
} {
  const config = loadConfig();
  const word = placementWord(selected);
  return {
    localEnabled:
      word === null ||
      word === 'local' ||
      (hostBuilds && mayRunHere(word) && automaticMachineEnabled('build', 'local', config)),
    machines:
      word === 'local'
        ? []
        : word === null
          ? pairedMachines([selected]).slice(0, 1)
          : pairedMachines().filter((entry) => automaticMachineEnabled('build', entry.machine, config)),
  };
}

export function remotePhaseText(name: string, msg: string, machine: string): string {
  const text = msg.trim();
  return `${text.startsWith(`${name} `) ? text.slice(name.length).trimStart() : text} (on ${machine})`;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function capacityText(capacity: Pick<MachineCapacity, 'loadPerCore' | 'builds' | 'maxBuilds'>): string {
  const builds =
    capacity.maxBuilds > 0
      ? `${capacity.builds} of ${capacity.maxBuilds} build slots busy`
      : plural(capacity.builds, 'build');
  return `load ${capacity.loadPerCore}/core, ${builds}`;
}

type Warmth = NonNullable<PlacementCandidate['warmth']>;

function offerWarmth(offer: BuildOffer): Exclude<Warmth, 'artifact'> | null {
  return offer.warm.build
    ? 'checkout'
    : offer.warm.dependencies
      ? 'dependencies'
      : offer.warm.project
        ? 'project'
        : null;
}

const WARMTH_RANK: Record<Warmth, number> = { artifact: 5, checkout: 3, dependencies: 1, project: 1 };

function warmthText(warmth: Warmth, platform: BuildTarget['platform']): string {
  return warmth === 'artifact'
    ? 'it has the exact completed artifact'
    : warmth === 'checkout'
      ? `this checkout last built ${platform} there`
      : warmth === 'dependencies'
        ? "this checkout's dependency install is reusable there"
        : `another checkout of this project built ${platform} there`;
}

/** What the machine that took the build was ranked by and how loaded it was, appended to the placement reason. */
export function placementDetail(choice: Pick<OffloadChoice, 'offer' | 'target' | 'warmth'>): string {
  const { warmth } = choice;
  const { loadPerCore, builds, maxBuilds } = choice.offer.capacity;
  return [
    ...(warmth ? [warmthText(warmth, choice.target.platform)] : []),
    ...(typeof loadPerCore === 'number' && typeof builds === 'number'
      ? [`${capacityText({ loadPerCore, builds, maxBuilds: maxBuilds ?? 0 })} there`]
      : []),
  ]
    .map((part) => `; ${part}`)
    .join('');
}

const UNSUPPORTED_OFFLOAD_REMEDY =
  'This build cannot leave this machine. Build it here with --remote-build local or auto where this machine can build it; stim guide settings lists what keeps a build here.';

/**
 * Whether a build may go to a remote machine at all, before any machine is asked. `auto` keeps the build here while
 * this machine has a free `concurrency.maxBuilds` slot and its load per core is under `server.maxLoadPerCore`.
 * `remote` always tries the remote machines first and `remote-only` never builds here. A named selection ignores
 * local capacity, and refuses an unsupported build or missing pairing.
 */
export function offloadPlacement({
  machines,
  here,
  unsupported,
  localEnabled = true,
  localDisabled = 'local is disabled in remote.buildPoolDisabled',
  selected = 'auto',
}: {
  selected?: string;
  machines: number;
  here: MachineCapacity;
  unsupported: string | null;
  localEnabled?: boolean;
  localDisabled?: string;
}): { offload: boolean; code: string; reason: string } {
  const word = placementWord(selected);
  if (word === null) {
    if (unsupported)
      throw new OffloadRefusal(
        selected,
        `${unsupported}, so a named remote machine cannot take it`,
        UNSUPPORTED_OFFLOAD_REMEDY,
      );
    if (machines === 0) throw new OffloadRefusal(selected, 'no remote machine is paired');
    return { offload: true, code: 'named', reason: `selected with --remote-build ${selected}` };
  }
  if (word === 'local') return { offload: false, code: 'local-selected', reason: '--remote-build local' };
  if (!localEnabled || !mayRunHere(word)) {
    const why = word === 'remote-only' ? 'remote-only never builds here' : localDisabled;
    if (unsupported) throw new OffloadRefusal(selected, `${unsupported}; ${why}`, UNSUPPORTED_OFFLOAD_REMEDY);
    if (machines === 0) throw new OffloadRefusal(selected, `no enabled remote machine is paired; ${why}`);
    return { offload: true, code: word === 'remote-only' ? 'remote-only' : 'local-disabled', reason: why };
  }
  if (machines === 0) return { offload: false, code: 'no-remote-mac', reason: 'no remote machine is paired' };
  if (unsupported) return { offload: false, code: 'unsupported', reason: unsupported };
  if (word === 'remote') return { offload: true, code: 'remote', reason: 'remote machines come first' };
  const busy = saturation(here);
  return busy
    ? { offload: true, code: 'this-mac-busy', reason: `this machine is busy: ${busy} (${capacityText(here)})` }
    : { offload: false, code: 'this-mac-free', reason: `${capacityText(here)} here` };
}

export interface BuildOffer {
  area?: BuildOfferResult['area'];
  waits?: BuildOfferResult['waits'];
  toolchain: WorkerToolchain;
  capacity: {
    running: number;
    max: number;
    diskFreeBytes: number | null;
    minDiskFreeBytes: number;
    cpus?: number;
    loadPerCore?: number;
    builds?: number;
    maxBuilds?: number;
    maxLoadPerCore?: number;
    memoryUsedBytes?: number;
    memoryTotalBytes?: number;
    declined?: string | null;
  };
  warm: { checkout: boolean; dependencies: boolean; build: boolean; project?: boolean };
  artifact?: CachedBuildArtifact | null;
  /** What of the plugin's toolchain the machine lacks, when the offer asked for a plugin's pins. */
  plugin?: BuildOfferResult['plugin'];
}

type ArtifactLookup = BuildArtifactIdentity | 'swiftpm' | 'native-gradle' | 'react-native-ios' | 'react-native-android';

function matchingArtifact(
  offer: BuildOffer,
  identity?: ArtifactLookup,
  allowSwiftpmPrefixMapping = true,
): CachedBuildArtifact | null {
  const cached = offer.artifact;
  if (
    !identity ||
    !cached ||
    typeof cached.name !== 'string' ||
    basename(cached.name) !== cached.name ||
    !Number.isSafeInteger(cached.size) ||
    cached.size <= 0 ||
    typeof cached.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(cached.sha256)
  )
    return null;
  if (identity === 'react-native-ios' || identity === 'react-native-android') {
    const platform = identity === 'react-native-ios' ? 'ios' : 'android';
    return ARTIFACT_NAME[platform].test(cached.name) &&
      /^[a-f0-9]{64}$/.test(cached.fingerprint) &&
      cached.cacheKey === `react-native-${platform}-${cached.fingerprint}` &&
      (platform === 'ios' || ANDROID_PACKAGE.test(String(cached.androidPackage ?? '')))
      ? cached
      : null;
  }
  if (identity === 'swiftpm')
    return cached.name.endsWith('.app') &&
      typeof cached.fingerprint === 'string' &&
      /^[a-f0-9]{64}$/.test(cached.fingerprint) &&
      cached.cacheKey === `swiftpm-peer-${cached.fingerprint}` &&
      (allowSwiftpmPrefixMapping || cached.prefixMapped !== true)
      ? cached
      : null;
  if (identity === 'native-gradle')
    return cached.name.endsWith('.apk') &&
      typeof cached.fingerprint === 'string' &&
      /^[a-f0-9]{64}$/.test(cached.fingerprint) &&
      typeof cached.cacheKey === 'string' &&
      cached.cacheKey.length > 0 &&
      cached.cacheKey.length <= 1024 &&
      typeof cached.androidPackage === 'string' &&
      ANDROID_PACKAGE.test(cached.androidPackage)
      ? cached
      : null;
  return cached.name.endsWith('.app') &&
    cached.cacheKey === identity.cacheKey &&
    cached.fingerprint === identity.fingerprint
    ? cached
    : null;
}

const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

/** Every reason a machine's offer cannot take this build, in either mode; empty when it can. */
export function offerProblems(offer: BuildOffer, target: BuildTarget, named = false): OffloadProblem[] {
  const problems = toolchainMismatches(target, offer.toolchain);
  if (target.platform === 'ios' && target.plugin && offer.plugin) {
    const { id } = target.plugin;
    const name = configuredProjectPlugins().find(({ project }) => project?.id === id)?.project?.name;
    const owner = name ? `${name}'s` : `the ${id} plugin's`;
    problems.push(
      ...offer.plugin.missing.map(({ reason, commands, fix }) => ({
        code: 'plugin' as const,
        reason:
          fix === undefined
            ? `${reason} there (install: ${commands.join(' && ')})`
            : `the build machine ${reason} (${fix}: ${commands.join(' && ')})`,
        commands,
        lead: fix ?? `install ${owner} ${reason.replace(/^no /, '')}`,
      })),
    );
  }
  const pods =
    !named && target.platform === 'ios' && !problems.some(({ code }) => code === 'platform')
      ? cocoapodsDifference(target, offer.toolchain)
      : null;
  if (pods) problems.push(pods);
  const capacity = offer.capacity;
  const { running, max, diskFreeBytes, minDiskFreeBytes, declined } = capacity;
  if (diskFreeBytes !== null && diskFreeBytes < minDiskFreeBytes) {
    problems.push({ code: 'disk', reason: `${gb(diskFreeBytes)} GB free, needs ${gb(minDiskFreeBytes)} GB` });
  } else if (declined || (declined === undefined && running >= max)) {
    const why = declined ?? `already running ${running} offloaded build(s), its limit`;
    const known = typeof capacity.loadPerCore === 'number' && typeof capacity.builds === 'number';
    const load = known
      ? `; ${capacityText({ loadPerCore: capacity.loadPerCore!, builds: capacity.builds!, maxBuilds: capacity.maxBuilds ?? 0 })}`
      : '';
    problems.push({ code: 'busy', reason: `busy (${why}${load})` });
  }
  return problems;
}

/**
 * The asked machines that can take the build, in the order they should be tried, and one reason per machine that
 * cannot. A machine with any `offerProblems` never takes it, nor does one whose load per core is at or above its own
 * `server.maxLoadPerCore` (this machine's setting stands in for a stim-server that does not report it). Machines that
 * can take it rank by the exact artifact, a job using this checkout, a build of this checkout for the platform,
 * a copy of the checkout, then a dependency install or another checkout's build of the project; `remote.machines` order
 * breaks ties. A named selection considers only that machine. In `auto` a machine that reports no load (a stim-server
 * older than capacity) takes the build only while every local slot is busy.
 */
export function pickOffer({
  here,
  offers,
  target,
  localEnabled = true,
  selected = 'auto',
  artifact,
  allowSwiftpmPrefixMapping = true,
  cacheOnly = false,
}: {
  here: MachineCapacity;
  selected?: string;
  localEnabled?: boolean;
  offers: Array<{ machine: string; offer: BuildOffer | null; failure?: string; refusalReason?: BuildRefusalReason }>;
  target: BuildTarget;
  artifact?: ArtifactLookup;
  allowSwiftpmPrefixMapping?: boolean;
  cacheOnly?: boolean;
}): { order: number[]; reasons: string[]; candidates: PlacementCandidate[] } {
  const slotsFull = here.maxBuilds > 0 && here.builds >= here.maxBuilds;
  const reasons: string[] = [];
  const candidates: PlacementCandidate[] = [];
  const skip = (machine: string, code: string, msg: string, detail?: string[], refusalReason?: BuildRefusalReason) => {
    reasons.push(`${machine}: ${msg}`);
    candidates.push({ machine, code, msg, ...(detail ? { detail } : {}), ...(refusalReason ? { refusalReason } : {}) });
  };
  const ranked: Array<{ index: number; rank: number }> = [];
  offers.forEach(({ machine, offer, failure, refusalReason }, index) => {
    if (namedBuildMachine(selected) && machine !== selected) return;
    if (!offer) return skip(machine, 'unreachable', failure ?? 'no offer', undefined, refusalReason);
    if (
      matchingArtifact(offer, artifact, allowSwiftpmPrefixMapping) &&
      (artifact !== 'swiftpm' || toolchainMismatches(target, offer.toolchain).length === 0)
    ) {
      ranked.push({ index, rank: WARMTH_RANK.artifact });
      candidates.push({ machine, code: 'artifact-hit', msg: 'has the exact completed artifact', warmth: 'artifact' });
      return;
    }
    if (cacheOnly) return skip(machine, 'artifact-miss', 'no matching completed artifact');
    const problems = offerProblems(offer, target, namedBuildMachine(selected));
    // @ref LLP 0009#placement-and-fallback -- a build that cannot run here waits for a busy machine instead of refusing
    if (
      offer.waits &&
      problems.length &&
      problems.every(({ code }) => code === 'busy') &&
      (namedBuildMachine(selected) || !localEnabled)
    ) {
      ranked.push({ index, rank: -1 });
      candidates.push({ machine, code: 'accepted', msg: `takes the build once it has room: ${problems[0]?.reason}` });
      return;
    }
    if (problems.length) {
      return skip(
        machine,
        problemCode(problems[0]!),
        problems.map((problem) => problem.reason).join('; '),
        problems.map((problem) => problem.code),
      );
    }
    const { loadPerCore: load, maxLoadPerCore } = offer.capacity;
    const ceiling = maxLoadPerCore ?? here.maxLoadPerCore;
    if (offer.area !== 'busy' && typeof load === 'number' && !namedBuildMachine(selected) && load >= ceiling) {
      return skip(machine, 'load', `saturated: load ${load}/core there, at or above ${ceiling}/core`);
    }
    if (selected === 'auto' && localEnabled && !slotsFull && typeof load !== 'number') {
      return skip(machine, 'load', 'capacity unknown (older stim-server) while this machine has a free slot');
    }
    const warmth = offerWarmth(offer);
    ranked.push({
      index,
      rank: offer.area === 'busy' ? 4 : Math.max(offer.area === 'warm' ? 2 : 0, warmth ? WARMTH_RANK[warmth] : 0),
    });
    const notes = toolchainNotes(target, offer.toolchain).map((each) => each.reason);
    candidates.push({
      machine,
      code: 'accepted',
      msg: [
        typeof load === 'number' ? `can take the build (load ${load}/core there)` : 'can take the build',
        ...(warmth ? [warmthText(warmth, target.platform)] : []),
        ...notes,
      ].join('; '),
      ...(warmth ? { warmth } : {}),
    });
  });
  // @ref LLP 0009#placement-and-fallback -- warmth outranks remote.machines order
  ranked.sort((a, b) => b.rank - a.rank);
  return { order: ranked.map((each) => each.index), reasons, candidates };
}

function problemCode({ code }: OffloadProblem): string {
  return code === 'disk' || code === 'busy' || code === 'unreachable'
    ? code
    : code === 'runtime'
      ? 'no-matching-device'
      : code === 'exact'
        ? 'exact-tools'
        : code === 'plugin'
          ? 'plugin-tools'
          : 'version-mismatch';
}

export type Reply = { result: unknown } | { error: { code: string; message: string; reason?: BuildRefusalReason } };

type WorkerOutcome = Record<string, unknown> & { refusalReason?: BuildRefusalReason };

type ProgressEvent = {
  job: string;
  phase?: string;
  msg?: string;
  record?: Record<string, unknown>;
  outcome?: WorkerOutcome;
};

function closeOnExit(socket: NoiseSocket, context: StimContext | undefined): (() => void) | undefined {
  if (!context) return;
  const state = operationState(context);
  if (!state.takesSignals) return;
  const close = () => socket.close(1000);
  const unregister = () => state.exitCleanups.delete(close);
  state.exitCleanups.add(close);
  socket.once('close', unregister);
  return unregister;
}

/** This Stim's package directory, its build id, and whether a worker can fetch it from npm by version. */
function ownBuild(): { root: string; build: string | null; published: boolean } {
  const root = dirname(dirname(spawnEntry('cli')));
  return { root, build: stimBuildId(join(root, 'dist')), published: stimBuild().installed };
}

let packed: Promise<{ bytes: Buffer; package: { name: string; size: number; sha256: string } }> | null = null;

/** Packs this Stim's package with `npm pack` once per process, for a worker that runs only builds it is sent. */
function packOwnBuild(root: string): NonNullable<typeof packed> {
  packed ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stim-pack-'));
    try {
      const out = await getExecutor().runFileAsync('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], {
        cwd: root,
        timeoutMs: PACK_TIMEOUT_MS,
      });
      const name = out.trim().split('\n').at(-1)!.trim();
      const bytes = await readFile(join(dir, name));
      return { bytes, package: { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  packed.catch(() => (packed = null));
  return packed;
}

/**
 * One authenticated connection to another machine's stim-server, for build offload or device hosting. Closing it cancels
 * its build jobs there; a connection that drops, or that stays silent for `SILENT_MS` after `watch()`, leaves them
 * running for a while so a new connection can `build.attach` to them.
 */
export class BuildConnection {
  private nextId = 2;
  private readonly pending = new Map<number, (reply: Reply) => void>();
  private readonly writeWaiters = new Set<() => void>();
  private progress: ((event: ProgressEvent) => void) | null = null;
  private binary: ((frame: Buffer) => void) | null = null;
  private event: ((event: Record<string, unknown>) => void) | null = null;
  private dropped: ((code: number) => void) | null = null;
  private closed: string | null = null;
  private lastWrite: Promise<void> = Promise.resolve();
  private heard = Date.now();
  private watched = false;
  private ended = false;
  private readonly keepalive: NodeJS.Timeout;
  private readonly socket: NoiseSocket;
  private readonly host: readonly string[];
  private readonly appChunkEncodings: readonly unknown[];
  /** The machine's screen as its `hello` reported it. */
  readonly screen: HostScreen;
  private readonly context: StimContext | undefined;
  private readonly unregisterExitCleanup: (() => void) | undefined;
  /** The machine's id for the job this connection talks to, which a new connection takes over after a drop. */
  job: string | null = null;

  private constructor(
    socket: NoiseSocket,
    host: readonly string[],
    appChunkEncodings: readonly unknown[],
    screen: HostScreen,
    context: StimContext | undefined,
  ) {
    this.socket = socket;
    this.host = host;
    this.appChunkEncodings = appChunkEncodings;
    this.screen = screen;
    this.context = context;
    this.unregisterExitCleanup = closeOnExit(socket, context);
    this.keepalive = setInterval(() => {
      if (this.watched && Date.now() - this.heard > SILENT_MS) return void socket.terminate();
      socket.ping();
    }, PING_MS);
    this.keepalive.unref();
    socket.on('pong', () => (this.heard = Date.now()));
    socket.on('message', (data, isBinary) => {
      this.heard = Date.now();
      const frame = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
      if (isBinary) return this.binary?.(frame);
      let message: unknown;
      try {
        message = JSON.parse(frame.toString('utf8'));
      } catch {
        return;
      }
      if (!isJsonObject(message)) return;
      if (message.event === 'build.progress') return this.progress?.(message as unknown as ProgressEvent);
      if (typeof message.event === 'string') return this.event?.(message);
      const resolve = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (resolve) {
        this.pending.delete(message.id as number);
        resolve(message as unknown as Reply);
      }
    });
    socket.on('close', (code, reason) => {
      clearInterval(this.keepalive);
      this.closed = `the connection closed (${code}${reason.length ? ` ${reason.toString()}` : ''})`;
      for (const wake of this.writeWaiters) wake();
      for (const resolve of this.pending.values()) resolve({ error: { code: 'closed', message: this.closed } });
      this.pending.clear();
      const dropped = code === CLOSE_ABNORMAL;
      this.progress?.({ job: '', outcome: { ok: false, code: dropped ? 'dropped' : 'closed', message: this.closed } });
      this.dropped?.(code);
    });
    socket.on('error', () => {});
  }

  /** Resolves why it could not connect; `refused` when the machine answered and turned this machine away. */
  static async open(
    target: Endpoint,
    serverKey: string,
    timeoutMs: number,
    capability: 'build' | 'device-host' | 'test' = 'build',
    signal?: AbortSignal,
  ): Promise<BuildConnection | ConnectFailure> {
    const context = ambientContext();
    const started = performance.now();
    const result = await BuildConnection.connect(target, serverKey, timeoutMs, capability, signal, context);
    const ms = Math.round(performance.now() - started);
    debugLog.log('remote_connect', {
      host: target.host,
      capability,
      ms,
      timeoutMs,
      ...(result instanceof BuildConnection ? { ok: true } : { ok: false, failure: result.failure, code: result.code }),
    });
    if (!(result instanceof BuildConnection))
      reportRemoteFailure(context, 'remote_connect_failed', {
        host: target.host,
        capability,
        ms,
        timeoutMs,
        msg: result.failure,
        code: result.code,
      });
    return result;
  }

  private static async connect(
    target: Endpoint,
    serverKey: string,
    timeoutMs: number,
    capability: 'build' | 'device-host' | 'test',
    signal?: AbortSignal,
    context?: StimContext,
  ): Promise<BuildConnection | ConnectFailure> {
    const started = Date.now();
    const socket = await openAuthenticated(target, { access: capability, serverKey }, timeoutMs, signal, context);
    if (!('send' in socket)) return socket;
    const reply = await sayHello(
      socket,
      { client: { name: 'stim', version: '1', runId: runId(), peer: PEER }, access: capability },
      Math.max(1, timeoutMs - (Date.now() - started)),
      signal,
    );
    if ('error' in reply) {
      socket.terminate();
      return { failure: reply.error.message, refused: TURNED_AWAY.has(reply.error.code), code: reply.error.code };
    }
    const capabilities = reply.result.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes(capability)) {
      socket.terminate();
      return {
        failure: `it has not granted this machine ${capability === 'device-host' ? 'hosting' : capability} access`,
        refused: true,
        code: 'forbidden',
      };
    }
    // compat C12 permanent
    const { peer, server, host, appChunkEncodings } = reply.result;
    if (typeof peer !== 'number' || peer < PEER) {
      socket.terminate();
      const named = isJsonObject(server) ? server : {};
      const machine = String(named.name ?? target.host);
      const failure = peerTooOld(machine, String(named.stim ?? 'an older stim'), Number(peer ?? 0), STIM_VERSION);
      return { failure, refused: true, code: 'protocol-unsupported' };
    }
    // compat end
    const listed = isJsonObject(host) && Array.isArray(host.capabilities) ? host.capabilities : [];
    return new BuildConnection(
      socket,
      listed.filter((each): each is string => typeof each === 'string'),
      Array.isArray(appChunkEncodings) ? appChunkEncodings : [],
      parseHostScreen(host),
      context,
    );
  }

  /**
   * Starts the job that answers this connection's offload methods from this exact Stim build on the machine. A
   * build npm does not hold goes as this Stim's packed package, which the machine takes only while its
   * `server.acceptClientBuilds` is true. With `wait`, a machine that lacks the build installs it before answering.
   * Resolves why it could not.
   */
  async startJob(
    kind: OffloadJobKind,
    repo: string,
    install: boolean,
  ): Promise<{ failure: string; code: string; refusalReason?: BuildRefusalReason } | null> {
    const own = ownBuild();
    if (!own.build) return { failure: `${own.root} holds no built Stim for the machine to run`, code: 'job-refused' };
    const base = {
      kind,
      stim: STIM_VERSION,
      build: own.build,
      repo,
      wait: install,
      sharedArea: kind !== 'offload-probe',
    };
    const timeoutMs = install ? JOB_INSTALL_TIMEOUT_MS : OFFER_TIMEOUT_MS;
    let reply = await this.request('job.start', own.published ? base : { ...base, pack: true }, timeoutMs);
    if ('error' in reply && reply.error.code === 'job-needs-package') {
      let pack;
      try {
        pack = await packOwnBuild(own.root);
      } catch (error) {
        return { failure: `this Stim build could not be packed (${(error as Error).message})`, code: 'job-refused' };
      }
      const asked = await this.request('job.start', { ...base, package: pack.package });
      const upload = 'result' in asked && isJsonObject(asked.result) ? asked.result.upload : undefined;
      if (typeof upload !== 'string')
        return 'error' in asked
          ? {
              failure: `${asked.error.code}: ${asked.error.message}`,
              code: asked.error.code,
              refusalReason: asked.error.reason,
            }
          : { failure: 'the machine asked for no upload', code: 'job-refused' };
      for (let offset = 0; offset < pack.bytes.length; offset += CHUNK_BYTES)
        await this.sendBinary(pack.bytes.subarray(offset, offset + CHUNK_BYTES));
      await this.flushed();
      reply = await this.request('job.start', { ...base, upload }, JOB_INSTALL_TIMEOUT_MS);
    }
    if ('error' in reply)
      return {
        failure: `${reply.error.code}: ${reply.error.message}`,
        code: reply.error.code,
        refusalReason: reply.error.reason,
      };
    const job = isJsonObject(reply.result) ? reply.result.job : undefined;
    if (typeof job !== 'string') return { failure: 'the machine started no job', code: 'job-refused' };
    this.job = job;
    return null;
  }

  /**
   * Waits there until this connection's run may start: no other run uses the checkout and, with `slot`, a slot is free.
   * Resolves why it may not, `busy` when that is only for now: `limit` ran out, or the machine has no room for a run
   * that does not wait for a slot. An answer that comes after the limit admits nothing.
   */
  async waitForArea(
    repo: string,
    { machine, note, slot, limit }: Admission,
    signal?: AbortSignal,
  ): Promise<{ failure: string; refusalReason?: BuildRefusalReason; busy?: true } | null> {
    const cancel = () => this.close();
    signal?.addEventListener('abort', cancel, { once: true });
    let last: string | undefined;
    try {
      for (;;) {
        if (signal?.aborted) return { failure: 'cancelled' };
        const reply = waitedOut(limit)
          ? null
          : await this.request(
              'area.wait',
              { repo, ...(slot ? { slot } : {}) },
              Math.min(REQUEST_TIMEOUT_MS, timeLeft(limit)),
            );
        if (!reply || waitedOut(limit))
          return {
            failure: `waited ${formatElapsed(limit.ceilingMs - timeLeft(limit))} for ${last ?? 'a turn'}`,
            refusalReason: 'capacity',
            busy: true,
          };
        if ('error' in reply)
          return {
            failure: reply.error.message,
            ...(reply.error.reason === 'capacity' ? { refusalReason: 'capacity', busy: true } : {}),
          };
        const waiting = isJsonObject(reply.result) ? reply.result.waiting : undefined;
        if (waiting === null) return null;
        if (typeof waiting !== 'string') return { failure: 'invalid checkout wait reply' };
        limit.deadline ??= Date.now() + limit.ceilingMs;
        if (last !== waiting) note(`waiting for ${waiting} on ${machine}`);
        last = waiting;
        await wait(Math.max(0, Math.min(300, timeLeft(limit))), undefined, { signal }).catch(() => {});
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** Takes over the job `job` a dropped connection left on the machine; resolves why it could not. */
  async attachJob(job: string): Promise<Reply> {
    const reply = await this.request('job.start', { attach: job }, OFFER_TIMEOUT_MS);
    if ('result' in reply) this.job = job;
    return reply;
  }

  /** Whether the machine lists `capability` in `hello.host`: what it can do because of what it is. */
  can(capability: HostCapability): boolean {
    return this.host.includes(capability);
  }

  /** Whether the machine takes brotli-compressed `device-host.app.chunk` data. */
  takesCompressedApps(): boolean {
    return this.appChunkEncodings.includes('br');
  }

  prepareRequest(method: string, params: unknown, timeoutMs: number = REQUEST_TIMEOUT_MS): PreparedRequest {
    const id = this.nextId++;
    const message = () => JSON.stringify({ id, method, params });
    return {
      get bytes() {
        return Buffer.byteLength(message());
      },
      send: (): Promise<Reply> => this.request(method, params, timeoutMs, id),
    };
  }

  request(
    method: string,
    params: unknown,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
    id: number = this.nextId++,
  ): Promise<Reply> {
    if (this.closed) return Promise.resolve({ error: { code: 'closed', message: this.closed } });
    const started = performance.now();
    const done = (reply: Reply): Reply => {
      const ms = Math.round(performance.now() - started);
      debugLog.log('remote_request', {
        method,
        ms,
        ...('error' in reply ? { ok: false, code: reply.error.code } : { ok: true }),
      });
      if ('error' in reply)
        reportRemoteFailure(this.context, 'remote_request_failed', {
          method,
          ms,
          code: reply.error.code,
          msg: reply.error.message,
        });
      return reply;
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(done({ error: { code: 'timeout', message: `${method} got no reply in ${timeoutMs / 1000} s` } }));
      }, timeoutMs);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(done(reply));
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async sendBinary(frame: Buffer): Promise<void> {
    if (this.closed) return;
    let completed = false;
    let resume: (() => void) | undefined;
    let written: (() => void) | undefined;
    this.lastWrite = new Promise((resolve) => (written = resolve));
    this.socket.send(frame, { binary: true }, () => {
      completed = true;
      written?.();
      resume?.();
    });
    if (completed || this.closed || this.socket.bufferedAmount <= MAX_BUFFERED) return;
    await new Promise<void>((resolve) => {
      const wake = () => {
        this.writeWaiters.delete(wake);
        resolve();
      };
      resume = wake;
      this.writeWaiters.add(wake);
    });
  }

  /** Resolves once the last binary frame left this process, or at once when the connection has ended. */
  flushed(): Promise<void> {
    return this.closed ? Promise.resolve() : this.lastWrite;
  }

  /** Stops reading frames from the machine until `resume()`, so the machine's sends wait on the network. */
  pause(): void {
    this.socket.pause();
  }

  resume(): void {
    this.socket.resume();
  }

  onProgress(listener: ((event: ProgressEvent) => void) | null): void {
    this.progress = listener;
  }

  onBinary(listener: ((frame: Buffer) => void) | null): void {
    this.binary = listener;
  }

  /** Server events other than `build.progress`, such as `device-host.metro.link.open`. */
  onEvent(listener: ((event: Record<string, unknown>) => void) | null): void {
    this.event = listener;
  }

  /** Called once with the close code when the machine or the network ends the connection; never after `close()` or `drop()`. */
  onDropped(listener: ((code: number) => void) | null): void {
    this.dropped = listener;
  }

  get failure(): string | null {
    return this.closed;
  }

  /**
   * Treats `SILENT_MS` without a frame as a dropped connection from now on. Only while waiting on a job: a long
   * upload or this process hashing the checkout can delay pongs without anything being wrong.
   */
  watch(): void {
    this.heard = Date.now();
    this.watched = true;
  }

  /** Stops treating silence as a dropped connection, as before `watch()`. */
  unwatch(): void {
    this.watched = false;
  }

  /** Closes with a close frame, which tells the machine to cancel this connection's jobs. */
  close(code = 1000): void {
    if (this.ended) return;
    this.forget();
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const timer = setTimeout(() => this.socket.terminate(), CLOSE_TIMEOUT_MS);
    this.socket.once('close', () => clearTimeout(timer));
    this.socket.close(code);
  }

  /** Ends the connection without a close frame, which leaves its jobs on the machine for a new connection. */
  drop(): void {
    if (this.ended) return;
    this.forget();
    this.socket.terminate();
  }

  private forget(): void {
    this.ended = true;
    this.closed ??= 'the connection was closed by this client';
    for (const wake of this.writeWaiters) wake();
    for (const resolve of this.pending.values()) resolve({ error: { code: 'closed', message: this.closed } });
    this.pending.clear();
    this.progress = null;
    this.binary = null;
    this.event = null;
    this.dropped = null;
    clearInterval(this.keepalive);
    this.socket.removeAllListeners('close');
    this.unregisterExitCleanup?.();
  }
}

function replyError(reply: Reply): string | null {
  return 'error' in reply ? `${reply.error.code}: ${reply.error.message}` : null;
}

export interface RepoIdentity {
  repoRoot: string;
  project: string;
  repo: string;
  lockfile: string | null;
  /**
   * A hash of the canonical git common directory and the app's path in the repository, equal across every worktree of
   * one repository, bare or not, that worker warmth is recorded under.
   */
  warmthProject: string;
}

export function repoIdentity(projectRoot: string): RepoIdentity {
  const repoRoot = realpathSync(git(projectRoot, ['rev-parse', '--show-toplevel']));
  const common = realpathSync(git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  return repositoryIdentity(projectRoot, repoRoot, common);
}

function repositoryIdentity(projectRoot: string, repoRoot: string, common: string): RepoIdentity {
  const digest = createHash('sha256').update(repoRoot).digest('hex').slice(0, 12);
  const name = (basename(dirname(common)) || 'repo').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  const project = relative(repoRoot, realpathSync(projectRoot));
  const lock = dependencyLockfile(repoRoot, project);
  return {
    repoRoot,
    project,
    repo: `${name.slice(0, 60) || 'repo'}-${digest}`,
    warmthProject: createHash('sha256')
      .update(`${common}\0${project.split(sep).join('/')}`)
      .digest('hex')
      .slice(0, 16),
    lockfile: lock
      ? createHash('sha256')
          .update(readFileSync(join(repoRoot, lock.dir, lock.file)))
          .digest('hex')
      : null,
  };
}

function dependencySelection(identity: RepoIdentity, target: BuildTarget): BuildOfferParams['dependencies'] {
  if (
    !identity.lockfile ||
    target.platform === 'macos' ||
    target.platform === 'windows' ||
    target.platform === 'linux' ||
    target.native ||
    (target.platform === 'ios' && target.plugin)
  )
    return undefined;
  return {
    project: identity.project.split(sep).join('/'),
    packageName: packageName(join(identity.repoRoot, identity.project)),
  };
}

type ManifestFile = NativeTransferFile;

/** Why the native inputs cannot be sent to a remote machine, such as an ignored file among them, or null when they can. */
export async function nativeTransferRefusal(
  repoRoot: string,
  snapshot: NativeInputSnapshot,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    checkNativeTransferMembership(snapshot, await gitVisiblePaths(repoRoot, signal));
    return null;
  } catch (error) {
    signal?.throwIfAborted();
    return (error as Error).message.split('\n')[0]!;
  }
}

async function* blobChunks(repoRoot: string, file: ManifestFile, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const absolute = join(repoRoot, file.path);
  if (file.kind === 'directory') yield Buffer.alloc(0);
  else if (file.kind === 'link') yield Buffer.from(await readlink(absolute));
  else if (file.size <= CHUNK_BYTES) yield await readFile(absolute, { signal });
  else yield* createReadStream(absolute, { highWaterMark: CHUNK_BYTES, signal });
}

interface OffloadTimings {
  offerMs: number;
  syncMs: number;
  workerMs: number;
  fetchMs: number;
  totalMs: number;
  worker: Record<string, number>;
  uploadedBytes: number;
  artifactBytes: number;
}

/** A native build the remote machine keeps for a while, which a hosted session on the same stim-server can take. */
export interface BuildHandoff {
  /** The pinned server key of the machine that built it. */
  serverKey: string;
  token: string;
  sha256: string;
}

export type OffloadOutcome =
  | {
      ok: true;
      machine: string;
      /** The `.app` directory or the `.apk` file, under the staging directory. */
      artifactPath: string;
      /** The pinned stim-server key of the machine that delivered the artifact. */
      serverKey: string;
      cacheHit?: boolean;
      /** The fingerprint the machine built under after its own pod install, when it differs from the requested one. */
      builtFingerprint?: string;
      /** The digest of the sources this offload synced, for an uncached offload to check the checkout still matches. */
      sourceDigest?: string;
      androidPackage?: string;
      compilationCache: CompilationCacheActivity;
      ccache: CcacheActivity;
      timings: OffloadTimings;
      handoff?: BuildHandoff;
    }
  | {
      ok: false;
      machine: string | null;
      reason: string;
      remedy?: string;
      refusalReason?: BuildRefusalReason;
      /** The worker's message when its build failed on a corrupt compilation cache. */
      compilationCacheCorrupt?: string;
    };

interface OfferingMachine {
  machine: string;
  credential: BuildMachineCredential;
  connection: BuildConnection;
  offer: BuildOffer;
  /** What `pickOffer` ranked this machine by, null when it held nothing for the build. */
  warmth: Warmth | null;
}

/**
 * The machine a build goes to, and the other machines that can take it, best first, whose connections stay open
 * until one of them starts the build. A strict choice has no runners up and never moves; otherwise, when a machine
 * refuses `build.start`, `offloadBuild` moves this choice to the next one in place.
 */
export interface OffloadChoice extends OfferingMachine {
  selected: string;
  here: MachineCapacity;
  target: BuildTarget;
  offerMs: number;
  identity: RepoIdentity;
  /** The workspace the build is for, which records each machine its checkout goes to. */
  workspace: string;
  runnersUp: OfferingMachine[];
  cacheOnly?: boolean;
  localEnabled?: boolean;
  waitLimit: WaitLimit;
  gradleArtifact?: BuildGradleArtifactQuery;
  reactNativeArtifact?: BuildReactNativeArtifactQuery;
  swiftpmArtifact?: BuildSwiftpmArtifactQuery;
}

/** Closes every connection the choice still holds. */
export function closeOffload(choice: OffloadChoice): void {
  choice.connection.close();
  for (let next = choice.runnersUp.shift(); next; next = choice.runnersUp.shift()) next.connection.close();
}

const XCODE_UNSUPPORTED = 'This worker does not support native Xcode builds.';

const ANDROID_PACKAGE = /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/;
const FINGERPRINT = /^[0-9a-f]{40,128}$/;

async function swiftpmPeerDigest(identity: RepoIdentity): Promise<string | null> {
  const context = ambientContext();
  try {
    const { files } = await swiftpmSourceManifest(identity.repoRoot, identity.project, {
      context,
      signal: runCancellationSignal(context) ?? context?.signal,
    });
    return manifestDigest(files);
  } catch (error) {
    if (error instanceof SwiftpmDescriptionError) return null;
    throw error;
  }
}

async function buildTransfer(
  request: BuildRequest,
  identity: RepoIdentity,
  note: (line: string) => void,
  signal?: AbortSignal,
) {
  if (request.platform === 'macos') {
    try {
      const { files } = await swiftpmSourceManifest(identity.repoRoot, identity.project, {
        context: ambientContext(),
        mode: 'sync',
        signal,
      });
      return { request, native: files };
    } catch (error) {
      if (!(error instanceof SwiftpmDescriptionError)) throw error;
      const lines = error.message.trim().split('\n');
      const reason = lines.find((line) => /error: (?!fatalError$|.*Invalid manifest)/.test(line)) ?? lines.at(-1);
      note(
        `SwiftPM ignored inputs were not sent because swift package describe failed here (${reason}). Sending only Git-visible files.`,
      );
      return { request: { ...request, cacheArtifact: false, artifactInputs: undefined } };
    }
  }
  const native = 'native' in request ? request.native : undefined;
  return { request, native: native?.provider === 'xcode' ? native.snapshot : native?.transfer };
}

type MachineProbe =
  | { credential: BuildMachineCredential; failure: string; refused?: boolean; refusalReason?: BuildRefusalReason }
  | { credential: BuildMachineCredential; connection: BuildConnection; offer: BuildOffer };

/** Connects to one paired machine and asks it for an offer; the caller closes the connection it returns. */
async function probeMachine(
  credential: BuildMachineCredential,
  identity: Pick<RepoIdentity, 'repo' | 'lockfile'> & {
    dependencies?: BuildOfferParams['dependencies'];
    rubyVersion?: string;
    native?: 'xcode' | 'gradle';
    artifact?: BuildArtifactIdentity;
    gradleArtifact?: BuildGradleArtifactQuery;
    reactNativeArtifact?: BuildReactNativeArtifactQuery;
    swiftpmArtifact?: BuildSwiftpmArtifactQuery;
    plugin?: BuildPluginPins;
    warmth?: BuildWarmth;
  },
  {
    connectMs = CONNECT_TIMEOUT_MS,
    offerMs = OFFER_TIMEOUT_MS,
    kind = 'offload-build',
    install = false,
    fresh = false,
  }: { connectMs?: number; offerMs?: number; kind?: OffloadJobKind; install?: boolean; fresh?: boolean } = {},
): Promise<MachineProbe> {
  const target = await resolveEndpoint(
    credential,
    undefined,
    reportSignal(ambientContext()),
    fresh ? { fresh: true } : undefined,
  );
  if (typeof target === 'string') return { credential, failure: target };
  const connection = await BuildConnection.open(
    target,
    credential.serverKey!,
    connectMs,
    'build',
    reportSignal(ambientContext()),
  );
  if (!(connection instanceof BuildConnection))
    return { credential, failure: connection.failure, refused: connection.refused };
  if (identity.native === 'xcode' && !connection.can('native-xcode-build')) {
    connection.close();
    return { credential, failure: XCODE_UNSUPPORTED };
  }
  const started = await connection.startJob(kind, identity.repo, install);
  if (started) {
    connection.close();
    return {
      credential,
      failure: started.failure,
      refused: TURNED_AWAY.has(started.code),
      refusalReason: started.refusalReason,
    };
  }
  const native = identity.native;
  const reply = await connection.request(
    'build.offer',
    {
      repo: identity.repo,
      ...(identity.lockfile ? { lockfile: identity.lockfile } : {}),
      ...(identity.dependencies ? { dependencies: identity.dependencies } : {}),
      ...(native ? { native } : identity.rubyVersion ? { rubyVersion: identity.rubyVersion } : {}),
      ...(native === 'xcode' && identity.artifact ? { artifact: identity.artifact } : {}),
      ...(identity.swiftpmArtifact ? { swiftpmArtifact: identity.swiftpmArtifact } : {}),
      ...(identity.reactNativeArtifact ? { reactNativeArtifact: identity.reactNativeArtifact } : {}),
      ...(native === 'gradle' && identity.gradleArtifact ? { gradleArtifact: identity.gradleArtifact } : {}),
      ...(identity.plugin ? { plugin: identity.plugin } : {}),
      ...(identity.warmth ? { warmth: identity.warmth } : {}),
    },
    offerMs,
  );
  const failure = replyError(reply);
  if (failure || !('result' in reply)) {
    connection.close();
    return {
      credential,
      failure: failure ?? 'no offer',
      refusalReason: 'error' in reply ? reply.error.reason : undefined,
    };
  }
  const reported = reply.result as BuildOffer;
  const offer = {
    ...reported,
    warm: {
      ...reported.warm,
      dependencies: identity.dependencies !== undefined && reported.warm.dependencies,
    },
  };
  return {
    credential,
    connection,
    offer: native === 'gradle' && !identity.gradleArtifact ? { ...offer, artifact: null } : offer,
  };
}

/**
 * Asks every paired machine for an offer in parallel and keeps the connection to the one `pickOffer` chooses, or
 * returns why none takes the build. A named selection probes only its credential and skips auto load gating.
 */
export async function chooseBuildMachine({
  projectRoot,
  target,
  here,
  note,
  machines = pairedMachines(),
  selected = 'auto',
  onCandidates,
  artifact,
  gradleArtifact,
  reactNativeArtifact,
  swiftpmArtifact,
  cacheOnly = false,
  localEnabled = buildPlacementCandidates(selected).localEnabled,
}: {
  projectRoot: string;
  target: BuildTarget;
  here: MachineCapacity;
  note: (line: string) => void;
  machines?: BuildMachineCredential[];
  selected?: string;
  localEnabled?: boolean;
  onCandidates?: (candidates: PlacementCandidate[]) => void;
  artifact?: BuildArtifactIdentity;
  gradleArtifact?: Omit<BuildGradleArtifactQuery, 'project'>;
  reactNativeArtifact?: { request: BuildRequest; fingerprint: string };
  swiftpmArtifact?: Extract<BuildRequest, { platform: 'macos' }>;
  cacheOnly?: boolean;
}): Promise<OffloadChoice | string> {
  const started = Date.now();
  let identity: RepoIdentity;
  try {
    identity = repoIdentity(projectRoot);
  } catch (error) {
    return `this app is not in a git checkout (${(error as Error).message.split('\n')[0]})`;
  }
  if (namedBuildMachine(selected)) machines = machines.filter((each) => each.machine === selected).slice(0, 1);
  else machines = machines.filter((each) => automaticMachineEnabled('build', each.machine));
  const rubyVersion = readRubyVersion(projectRoot) ?? undefined;
  const gradleQuery = gradleArtifact
    ? {
        ...gradleArtifact,
        project: identity.project,
        ...(target.platform === 'android' && target.local.jdk ? { jdk: target.local.jdk } : {}),
      }
    : undefined;
  const reactNativeQuery = reactNativeArtifact
    ? reactNativeBuildQuery(
        reactNativeArtifact.request,
        reactNativeArtifact.fingerprint,
        identity.project,
        target.local,
      )
    : null;
  const swiftpmDigest = swiftpmArtifact?.artifactInputs ? await swiftpmPeerDigest(identity) : null;
  const swiftpmQuery =
    swiftpmArtifact && swiftpmDigest
      ? swiftpmArtifactQuery({
          project: identity.project,
          sourceDigest: swiftpmDigest,
          compat: target.local.compat,
          inputs: swiftpmArtifact.artifactInputs,
          build: {
            product: swiftpmArtifact.product,
            infoPlist: swiftpmArtifact.infoPlist,
            resources: swiftpmArtifact.resources ?? {},
            assetCatalog: swiftpmArtifact.assetCatalog ?? null,
          },
        })
      : null;
  const asked = await Promise.all(
    machines.map((credential) =>
      probeMachine(
        credential,
        {
          ...identity,
          rubyVersion,
          dependencies: dependencySelection(identity, target),
          ...('native' in target ? { native: target.native } : {}),
          ...(target.platform === 'ios' && target.plugin ? { plugin: target.plugin } : {}),
          ...(artifact ? { artifact } : {}),
          ...(gradleQuery ? { gradleArtifact: gradleQuery } : {}),
          ...(reactNativeQuery ? { reactNativeArtifact: reactNativeQuery } : {}),
          ...(swiftpmQuery ? { swiftpmArtifact: swiftpmQuery } : {}),
          warmth: { platform: target.platform, project: identity.warmthProject },
        },
        { install: !localEnabled },
      ),
    ),
  );
  const { order, reasons, candidates } = pickOffer({
    localEnabled,
    selected,
    here,
    target,
    artifact: swiftpmQuery
      ? 'swiftpm'
      : reactNativeQuery
        ? `react-native-${reactNativeQuery.platform}`
        : gradleQuery
          ? 'native-gradle'
          : artifact,
    allowSwiftpmPrefixMapping: allowsSwiftpmPrefixMapping(swiftpmArtifact?.optimizations),
    cacheOnly,
    offers: asked.map((each) => ({
      machine: each.credential.machine,
      offer: 'offer' in each ? each.offer : null,
      ...('failure' in each ? { failure: each.failure, refusalReason: each.refusalReason } : {}),
    })),
  });
  asked.forEach((each, at) => {
    if (!order.includes(at) && 'connection' in each) each.connection.close();
  });
  onCandidates?.(candidates);
  if (order.length === 0) return reasons.length ? reasons.join('; ') : 'no remote machine is paired';
  for (const reason of reasons) note(reason);
  const [first, ...rest] = order.map((at) => {
    const pick = asked[at] as { credential: BuildMachineCredential; connection: BuildConnection; offer: BuildOffer };
    return {
      machine: pick.credential.machine,
      credential: pick.credential,
      connection: pick.connection,
      offer: pick.offer,
      warmth: candidates.find(({ machine }) => machine === pick.credential.machine)?.warmth ?? null,
    };
  });
  return {
    ...first!,
    selected,
    here,
    target,
    offerMs: Date.now() - started,
    identity,
    workspace: projectRoot,
    runnersUp: rest,
    waitLimit: { ceilingMs: ABSOLUTE_WAIT_CEILING_MS },
    cacheOnly,
    localEnabled,
    ...(gradleQuery ? { gradleArtifact: gradleQuery } : {}),
    ...(reactNativeQuery ? { reactNativeArtifact: reactNativeQuery } : {}),
    ...(swiftpmQuery ? { swiftpmArtifact: swiftpmQuery } : {}),
  };
}

/** The Gradle choices that shape the APK, so the machine builds what this machine's cache key describes. */
export interface AndroidBuildOptions {
  variant: string | null;
  abi: string | null;
  gradleBuildCache: boolean;
  pch: 'auto' | 'on' | 'off';
  compilerCache: 'ccache' | 'none';
  gradleRoot?: string | null;
  module?: string | null;
}

/** What `build.start` builds besides the synced checkout. */
export type BuildRequest =
  | {
      platform: 'windows';
      configuration: 'debug' | 'release';
      windows: Extract<BuildStartParams, { platform: 'windows' }>['windows'];
      executable: string;
    }
  | {
      platform: 'linux';
      configuration: 'debug' | 'release';
      linux: Extract<BuildStartParams, { platform: 'linux' }>['linux'];
      executable: string;
    }
  | {
      platform: 'ios';
      cacheArtifact?: boolean;
      reuseArtifact?: boolean;
      native?: { provider: 'xcode'; snapshot: NativeInputSnapshot; cacheKey: string; arch: 'arm64' | 'x86_64' | null };
      runtime: string;
      configuration: string | null;
      scheme: string | null;
      iosProjectPath?: string;
      isExpo: boolean;
      optimizations: unknown;
      plugin?: BuildStartParams['plugin'];
    }
  | {
      platform: 'android';
      cacheArtifact?: boolean;
      native?: {
        provider: 'gradle';
        transfer: GradleTransfer;
        cache?: { read: boolean; write: boolean; remote: boolean };
      };
      isExpo: boolean;
      android: AndroidBuildOptions;
    }
  | {
      platform: 'macos';
      configuration?: 'debug' | 'release';
      cacheArtifact?: boolean;
      optimizations?: Optimizations['ios'];
      artifactInputs?: BuildSwiftpmArtifactQuery['inputs'];
      product: string;
      infoPlist: string;
      bundleId: string;
      resources?: Record<string, string>;
      assetCatalog?: string | null;
    };

function startJdk(choice: OffloadChoice): { jdk?: string } {
  const { target } = choice;
  return target.platform === 'android' && target.local.jdk ? { jdk: target.local.jdk } : {};
}

function leavesPodsToWorker(choice: OffloadChoice, request: BuildRequest): boolean {
  const { target } = choice;
  return request.platform === 'ios' && !request.native && target.platform === 'ios' && buildsOnlyOnWorker(target.local);
}

function startPods(choice: OffloadChoice, request: BuildRequest): { podsOnWorker?: true; reuseArtifact?: true } {
  if (request.platform !== 'ios' || !leavesPodsToWorker(choice, request)) return {};
  return {
    podsOnWorker: true,
    ...(request.reuseArtifact === true && !isReleaseConfiguration(request.configuration)
      ? { reuseArtifact: true }
      : {}),
  };
}

/**
 * The fingerprint the machine built under after its own pod install, when it differs from the requested one; null
 * when it reports another fingerprint it may not.
 */
function rebuiltFingerprint(
  choice: OffloadChoice,
  request: BuildRequest,
  fingerprint: unknown,
  expected: string | null | undefined,
): string | null | undefined {
  if (request.platform === 'macos' || fingerprint === expected) return undefined;
  return leavesPodsToWorker(choice, request) && typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint)
    ? fingerprint
    : null;
}

function macosBuildParameters(request: Extract<BuildRequest, { platform: 'macos' }>) {
  return {
    ...(request.configuration ? { configuration: request.configuration } : {}),
    ...(request.cacheArtifact === true ? { cacheArtifact: true } : {}),
    ...(request.optimizations ? { optimizations: request.optimizations } : {}),
    macos: {
      ...(request.artifactInputs ? { artifactInputs: request.artifactInputs } : {}),
      product: request.product,
      infoPlist: request.infoPlist,
      bundleId: request.bundleId,
      ...(request.resources !== undefined ? { resources: request.resources } : {}),
      ...(request.assetCatalog !== undefined ? { assetCatalog: request.assetCatalog } : {}),
    },
  };
}

function startIdentity(request: BuildRequest, synced: string, expected: string | null | undefined) {
  if (request.platform === 'macos' || request.platform === 'windows' || request.platform === 'linux')
    return { fingerprint: synced };
  return request.platform === 'ios' && request.plugin
    ? { fingerprint: synced, plugin: request.plugin }
    : { fingerprint: expected };
}

function builtIdentity(request: BuildRequest, synced: string | null, expected: string | null | undefined) {
  return request.platform === 'windows' ||
    request.platform === 'linux' ||
    (request.platform === 'ios' && request.plugin)
    ? synced
    : expected;
}

function validArtifactIdentity(request: BuildRequest, fingerprint: string | null | undefined): boolean {
  if (request.platform === 'macos' || request.platform === 'windows' || request.platform === 'linux') return true;
  if (request.platform === 'ios' && request.plugin) return fingerprint === null;
  return request.native?.provider === 'gradle'
    ? fingerprint === null
    : typeof fingerprint === 'string' && fingerprint.length > 0;
}

const ARTIFACT_NAME = {
  windows: /^WindowsApp$/,
  linux: /^LinuxApp$/,
  ios: /^[^/]+\.app$/,
  android: /^[^/]+\.apk$/,
  macos: /^[^/]+\.app$/,
} as const;

function reportedArtifact(request: BuildRequest, value: unknown) {
  const artifact = value as { name?: unknown; size?: unknown; sha256?: unknown; prefixMapped?: unknown };
  if (
    request.platform === 'macos' &&
    artifact?.prefixMapped === true &&
    !allowsSwiftpmPrefixMapping(request.optimizations)
  )
    return 'The worker used SwiftPM prefix mapping, which this request disables.';
  const name = typeof artifact?.name === 'string' ? artifact.name : '';
  if (!ARTIFACT_NAME[request.platform].test(name) || typeof artifact.sha256 !== 'string')
    return `the machine reported no .${request.platform === 'android' ? 'apk' : 'app'} artifact`;
  return { name, size: artifact.size, sha256: artifact.sha256 };
}

async function peerArtifact(
  choice: OffloadChoice,
  request: BuildRequest,
  fingerprint: string | null | undefined,
): Promise<CachedBuildArtifact | null> {
  const swiftpm = choice.swiftpmArtifact;
  if (swiftpm) {
    if (
      request.platform !== 'macos' ||
      !isDeepStrictEqual(
        swiftpm,
        swiftpmArtifactQuery({
          ...swiftpm,
          inputs: request.artifactInputs,
          build: {
            product: request.product,
            infoPlist: request.infoPlist,
            resources: request.resources ?? {},
            assetCatalog: request.assetCatalog ?? null,
          },
        }),
      )
    )
      throw new Error('The SwiftPM artifact query does not match the build request.');
    const artifact = matchingArtifact(choice.offer, 'swiftpm', allowsSwiftpmPrefixMapping(request.optimizations));
    return artifact && (await swiftpmPeerDigest(choice.identity)) === swiftpm.sourceDigest ? artifact : null;
  }
  const reactNative = choice.reactNativeArtifact;
  if (reactNative) {
    if (
      typeof fingerprint !== 'string' ||
      !isDeepStrictEqual(
        reactNative,
        reactNativeBuildQuery(request, fingerprint, choice.identity.project, choice.target.local),
      )
    )
      throw new Error('The React Native artifact query does not match the build request.');
    return matchingArtifact(choice.offer, `react-native-${reactNative.platform}`);
  }
  const query = choice.gradleArtifact;
  if (query) {
    if (
      request.platform !== 'android' ||
      request.native?.provider !== 'gradle' ||
      !request.native.cache?.read ||
      !request.native.cache.remote ||
      query.project !== choice.identity.project ||
      query.sourceDigest !== request.native.transfer.digest ||
      !isDeepStrictEqual(query.inputs, request.native.transfer.declaration) ||
      !isDeepStrictEqual(query.android, request.android)
    )
      throw new Error('The Gradle artifact query does not match the build request.');
    return matchingArtifact(choice.offer, 'native-gradle');
  }
  if (request.platform === 'ios' && request.native && typeof fingerprint === 'string')
    return matchingArtifact(choice.offer, { fingerprint, cacheKey: request.native.cacheKey });
  return null;
}

/**
 * Reconnects to the machine whose offload job `spliced` runs `job`, takes the offload job over with `job.start
 * {attach}` and the build with `build.attach`, retrying until
 * `RESUME_WINDOW_MS`, shorter than the machine's grace for a dropped connection, has passed. Returns why it
 * could not.
 */
async function resumeJob(
  credential: BuildMachineCredential,
  spliced: string | null,
  job: string,
  abandoned: () => boolean,
  signal: AbortSignal | undefined,
  native?: 'xcode' | 'gradle',
): Promise<
  | { connection: BuildConnection; outcome: Record<string, unknown> | null; early: ProgressEvent[] }
  | { failure: string; refusalReason?: BuildRefusalReason }
  | { lost: string }
> {
  const deadline = Date.now() + RESUME_WINDOW_MS;
  let delay = RESUME_DELAY_MS;
  let last = 'no attempt';
  while (!abandoned()) {
    const target = await resolveEndpoint(credential, undefined, undefined, { fresh: true });
    const connection =
      typeof target === 'string'
        ? { failure: target, refused: false }
        : await BuildConnection.open(target, credential.serverKey!, CONNECT_TIMEOUT_MS);
    if (!(connection instanceof BuildConnection)) {
      if (connection.refused) return { failure: `it turned this machine away (${connection.failure})` };
      last = connection.failure;
    } else {
      if (abandoned()) {
        connection.close();
        break;
      }
      if (native === 'xcode' && !connection.can('native-xcode-build')) {
        connection.close();
        return { failure: XCODE_UNSUPPORTED };
      }
      const early: ProgressEvent[] = [];
      connection.onProgress((event) => early.push(event));
      const cancel = () => connection.close();
      signal?.addEventListener('abort', cancel, { once: true });
      const taken = spliced ? await connection.attachJob(spliced) : null;
      const reply =
        taken && 'error' in taken
          ? { error: { ...taken.error, message: `No such build job: ${taken.error.message}` } }
          : await connection.request('build.attach', { job }, OFFER_TIMEOUT_MS);
      signal?.removeEventListener('abort', cancel);
      if (abandoned()) {
        connection.close();
        break;
      }
      if ('result' in reply) {
        const outcome = isJsonObject(reply.result) ? reply.result.outcome : null;
        return { connection, outcome: isJsonObject(outcome) ? outcome : null, early };
      }
      last = replyError(reply)!;
      if (reply.error.code !== 'closed' && reply.error.code !== 'timeout') {
        connection.close();
        if (reply.error.code === 'bad-request' && BUILD_JOB_UNKNOWN.test(last)) return { lost: last };
        return { failure: `the machine did not hand the build back (${last})`, refusalReason: reply.error.reason };
      }
      connection.drop();
    }
    if (abandoned() || Date.now() + delay > deadline) break;
    await wait(delay, undefined, { signal }).catch(() => {});
    delay = Math.min(delay * 2, RESUME_MAX_DELAY_MS);
  }
  return { failure: `no connection to it within ${RESUME_WINDOW_MS / 60_000} min (${last})` };
}

const MACOS_RELEASE_COMPAT = 15;
const MACOS_RELEASE_UNSUPPORTED = 'update Stim on that Mac to offload macOS Release builds';

function unsupportedBuild(connection: BuildConnection, offer: BuildOffer, request: BuildRequest): string | null {
  if ('native' in request && request.native?.provider === 'xcode' && !connection.can('native-xcode-build'))
    return XCODE_UNSUPPORTED;
  if (
    request.platform === 'macos' &&
    request.configuration === 'release' &&
    (offer.toolchain.compat ?? 0) < MACOS_RELEASE_COMPAT
  )
    return MACOS_RELEASE_UNSUPPORTED;
  return null;
}

/** How a run waits its turn on `machine`: `slot` also for a free slot there. */
interface Admission {
  machine: string;
  note: (text: string) => void;
  slot: boolean;
  limit: WaitLimit;
}

/** Mirrors the checkout on the machine: the manifest in pages, then every blob it lacks. */
export async function syncSource(
  connection: BuildConnection,
  identity: RepoIdentity,
  onEnter: (phase: string) => void,
  native?: NativeInputSnapshot | GradleTransfer | NativeTransferFile[],
  signal?: AbortSignal,
  ignored: readonly string[] = [],
  admission?: Admission,
): Promise<
  | { files: number; uploaded: number; uploadedBytes: number; syncMs: number; digest: string }
  | { failure: string; refusalReason?: BuildRefusalReason; busy?: true }
> {
  onEnter('sync');
  const syncStarted = Date.now();
  let manifest: NativeTransferFile[];
  if (Array.isArray(native)) {
    manifest = native;
  } else if (native && 'declaration' in native) {
    manifest = (await nativeGradleTransfer(join(identity.repoRoot, identity.project), native.declaration, signal))
      .files;
    if (manifestDigest(manifest) !== native.digest)
      return { failure: 'The native Gradle source changed before upload.' };
  } else if (native) {
    manifest = await nativeTransferManifest(
      identity.repoRoot,
      native,
      await sourceManifest(identity.repoRoot, false, signal),
      signal,
    );
  } else {
    const ignoredPaths: string[] = [];
    for (const path of ignored) {
      const inRepo = relative(identity.repoRoot, join(await realpath(dirname(path)), basename(path)));
      if (inRepo && !isAbsolute(inRepo) && inRepo !== '..' && !inRepo.startsWith(`..${sep}`))
        ignoredPaths.push(inRepo.split(sep).join('/'));
    }
    manifest = await sourceManifest(identity.repoRoot, false, signal, ignoredPaths);
  }
  const bySha = new Map(manifest.map((file) => [file.sha256, file]));
  const missing: string[] = [];
  for (let index = 0; index < manifest.length || index === 0;) {
    const page: ManifestFile[] = [];
    let bytes = 0;
    while (index < manifest.length && (page.length === 0 || bytes < PAGE_BYTES)) {
      const file = manifest[index++]!;
      bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
      page.push(file);
    }
    const done = index >= manifest.length;
    const reply = await connection.request('build.sync', { repo: identity.repo, files: page, done });
    const failure = replyError(reply);
    if (failure || !('result' in reply))
      return {
        failure: `sync: ${failure ?? 'no reply'}`,
        refusalReason: 'error' in reply ? reply.error.reason : undefined,
      };
    missing.push(...((reply.result as { missing?: string[] }).missing ?? []));
    if (done) break;
  }
  let uploadedBytes = 0;
  for (const digest of missing) {
    const file = bySha.get(digest);
    if (!file) return { failure: `sync: the machine asked for an unknown blob ${digest}` };
    const hash = createHash('sha256');
    const header = Buffer.from(digest, 'hex');
    let size = 0;
    for await (const chunk of blobChunks(identity.repoRoot, file, signal)) {
      size += chunk.length;
      if (size > file.size) break;
      hash.update(chunk);
      await connection.sendBinary(Buffer.concat([header, chunk]));
    }
    if (size !== file.size || hash.digest('hex') !== digest)
      return { failure: `sync: ${file.path} changed while syncing` };
    uploadedBytes += size;
    if (connection.failure) return { failure: `sync: ${connection.failure}` };
  }
  const syncMs = Date.now() - syncStarted;
  if (admission) {
    const failed = await connection.waitForArea(identity.repo, admission, signal);
    if (failed) return failed;
  }
  return {
    files: manifest.length,
    uploaded: missing.length,
    uploadedBytes,
    syncMs,
    digest: manifestDigest(manifest),
  };
}

function stagedArtifactEscapes(stagingDir: string, artifactPath: string, hasContents: boolean): boolean {
  const paths = hasContents ? [artifactPath, join(artifactPath, 'Contents')] : [artifactPath];
  if (paths.some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) return true;
  if (!existsSync(artifactPath)) return false;
  const inside = relative(realpathSync(stagingDir), realpathSync(artifactPath));
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
}

async function fetchArtifact({
  connection,
  method,
  params,
  artifact,
  request,
  stagingDir,
  machine,
  cacheHit,
  checkCancelled,
}: {
  connection: BuildConnection;
  method: string;
  params: unknown;
  artifact: { name: string; size?: unknown; sha256: string };
  request: BuildRequest;
  stagingDir: string;
  machine: string;
  cacheHit: boolean;
  checkCancelled: () => void;
}): Promise<
  { artifactPath: string; digest: string; received: number; declared: { handoff?: unknown } } | { failure: string }
> {
  const name = artifact.name;
  const archive = join(stagingDir, 'app.tgz');
  const fd = openSync(archive, 'w');
  const hash = createHash('sha256');
  let received = 0;
  let badFrame = false;
  connection.onBinary((frame) => {
    if (frame.length < DIGEST_BYTES || frame.subarray(0, DIGEST_BYTES).toString('hex') !== artifact.sha256) {
      badFrame = true;
      return;
    }
    const data = frame.subarray(DIGEST_BYTES);
    if (cacheHit && received + data.length > Number(artifact.size)) {
      badFrame = true;
      return;
    }
    try {
      writeSync(fd, data);
    } catch {
      badFrame = true;
      return;
    }
    hash.update(data);
    received += data.length;
  });
  const fetched = await connection.request(method, params, 15 * 60_000);
  connection.onBinary(null);
  closeSync(fd);
  checkCancelled();
  const fetchFailure = replyError(fetched);
  if (fetchFailure || !('result' in fetched) || fetched.result === null) {
    const reason = `fetch: ${fetchFailure ?? 'the cached artifact was removed'}`;
    return { failure: reason };
  }
  const digest = hash.digest('hex');
  const declared = fetched.result as { size?: unknown; sha256?: unknown; handoff?: unknown };
  if (badFrame) {
    const reason = 'fetch: an artifact frame had another digest or could not be written here';
    return { failure: reason };
  }
  if (digest !== artifact.sha256 || declared.sha256 !== digest || declared.size !== received) {
    const reason = `fetch: the artifact's sha256 ${digest.slice(0, 12)} does not match ${String(artifact.sha256).slice(0, 12)}`;
    return { failure: reason };
  }
  const listing = await listArchiveMembers(archive);
  if (!archiveMembersContained(listing, name)) return { failure: 'fetch: the archive contains paths outside its app' };
  await getExecutor().runFileAsync('tar', ['-xf', archive, '-C', stagingDir], { timeoutMs: 600_000 });
  checkCancelled();
  rmSync(archive, { force: true });
  const artifactPath = join(stagingDir, name);
  if (stagedArtifactEscapes(stagingDir, artifactPath, request.platform === 'macos')) {
    return {
      failure: `fetch: ${machine} returned ${name} as or through a symbolic link or outside the staging directory`,
    };
  }
  if (!artifactLinksContained(artifactPath)) {
    return { failure: 'fetch: an app link resolves outside its bundle' };
  }
  if (request.platform === 'ios' && !existsSync(join(artifactPath, 'Info.plist'))) {
    return { failure: `fetch: ${name} has no Info.plist` };
  }
  if (request.platform === 'android' && !(lstatSync(artifactPath, { throwIfNoEntry: false })?.isFile() ?? false)) {
    return { failure: `fetch: ${name} is not a file` };
  }
  if (
    (request.platform === 'windows' || request.platform === 'linux') &&
    !lstatSync(join(artifactPath, request.executable), { throwIfNoEntry: false })?.isFile()
  )
    return { failure: `fetch: ${name} has no regular ${request.executable}` };
  if (request.platform === 'macos') {
    for (const segments of [
      ['Contents', 'Info.plist'],
      ['Contents', 'MacOS', request.product],
    ]) {
      if (!lstatSync(join(artifactPath, ...segments), { throwIfNoEntry: false })?.isFile())
        return { failure: `fetch: ${name} has no regular ${segments.join('/')}` };
    }
  }
  return { artifactPath, digest, received, declared };
}

function fingerprintParams(inputs: FingerprintInputs | null) {
  if (!inputs) return {};
  return {
    fingerprintSchema: inputs.schema,
    fingerprintNative: inputs.native,
    fingerprintLayout: inputs.layout,
    fingerprintRuntime: inputs.runtime,
  };
}

type PreparedRequest = { readonly bytes: number; send: () => Promise<Reply> };

function fingerprintChunks(
  connection: BuildConnection,
  repo: string,
  inputs: FingerprintInputs | null,
): PreparedRequest[] | string {
  if (!inputs) return [];
  const chunks: PreparedRequest[] = [];
  const page = <T>(values: readonly T[], params: (rows: T[]) => BuildFingerprintParams): string | null => {
    let index = 0;
    do {
      const rows: T[] = [];
      const chunkParams = params(rows);
      const chunk = connection.prepareRequest('build.fingerprint', chunkParams);
      for (const value of values.slice(index)) {
        rows.push(value);
        Object.assign(chunkParams, params(rows));
        if (chunk.bytes > MAX_CLIENT_MESSAGE_BYTES) {
          if (rows.length === 1)
            return `build.fingerprint row needs ${chunk.bytes} bytes; the limit is 64 KiB (${MAX_CLIENT_MESSAGE_BYTES} bytes). Reduce this fingerprint input or build locally.`;
          rows.pop();
          Object.assign(chunkParams, params(rows));
          break;
        }
        index++;
      }
      chunks.push(chunk);
    } while (index < values.length);
    return null;
  };
  const failure =
    page(inputs.sources, (rows) => ({
      repo,
      fingerprintSources: rows.map(({ name, kind, hash }) => ({ id: name, kind, hash })),
    })) ??
    page(Object.entries(inputs.env.set), (rows) => ({
      repo,
      fingerprintEnv: { set: Object.fromEntries(rows), absent: [] },
    })) ??
    page(inputs.env.absent, (rows) => ({ repo, fingerprintEnv: { set: {}, absent: rows } })) ??
    (inputs.fingerprintInputs === undefined
      ? null
      : page(inputs.fingerprintInputs, (rows) => ({ repo, fingerprintInputs: rows }))) ??
    (inputs.podspecs === undefined
      ? null
      : page(Object.entries(inputs.podspecs), (rows) => ({ repo, fingerprintPodspecs: Object.fromEntries(rows) })));
  return failure ?? chunks;
}

function buildStartParams(
  choice: OffloadChoice,
  request: BuildRequest,
  expectedFingerprint: string | null | undefined,
  digest: string,
  inputs: FingerprintInputs | null,
) {
  const { identity } = choice;
  const native = 'native' in request ? request.native : undefined;
  return {
    repo: identity.repo,
    project: identity.project.split(sep).join('/'),
    platform: request.platform,
    warmthProject: identity.warmthProject,
    ...startIdentity(request, digest, expectedFingerprint),
    ...fingerprintParams(inputs),
    ...(native
      ? {
          native: {
            provider: native.provider,
            sourceDigest: digest,
            ...(native.provider === 'xcode'
              ? { cacheKey: native.cacheKey, arch: native.arch, parameters: native.snapshot.parameters }
              : { inputs: native.transfer.declaration, cache: native.cache }),
          },
        }
      : {}),
    ...(request.platform === 'macos'
      ? macosBuildParameters(request)
      : request.platform === 'windows'
        ? { configuration: request.configuration, windows: request.windows }
        : request.platform === 'linux'
          ? { configuration: request.configuration, linux: request.linux }
          : {
              configuration: request.platform === 'ios' ? request.configuration : null,
              scheme: request.platform === 'ios' ? request.scheme : null,
              iosProjectPath: request.platform === 'ios' ? (request.iosProjectPath ?? null) : null,
              runtime: request.platform === 'ios' ? request.runtime : null,
              packageName: packageName(join(identity.repoRoot, identity.project)),
              isExpo: request.isExpo,
              ...(!native && request.cacheArtifact === true ? { cacheArtifact: true } : {}),
              optimizations:
                request.platform === 'ios' && isJsonObject(request.optimizations) ? request.optimizations : null,
              ...(request.platform === 'android' ? { android: request.android } : {}),
            }),
    stimBuild: choice.target.local.stimBuild,
    compat: choice.target.local.compat,
    ...startJdk(choice),
    ...startPods(choice, request),
  };
}

function prepareBuildStart(
  choice: OffloadChoice,
  request: BuildRequest,
  expectedFingerprint: string | null | undefined,
  inputs: FingerprintInputs | null,
): { send: (digest: string, checkCancelled: () => void) => Promise<Reply> } | string {
  const params = buildStartParams(choice, request, expectedFingerprint, '0'.repeat(64), inputs);
  const start = choice.connection.prepareRequest('build.start', params);
  if (start.bytes > MAX_CLIENT_MESSAGE_BYTES)
    return `build.start needs ${start.bytes} bytes; the limit is 64 KiB (${MAX_CLIENT_MESSAGE_BYTES} bytes). Reduce the build parameters or build locally.`;
  const chunks = fingerprintChunks(choice.connection, choice.identity.repo, inputs);
  if (typeof chunks === 'string') return chunks;
  return {
    send: async (digest, checkCancelled) => {
      for (const chunk of chunks) {
        const reply = await chunk.send();
        checkCancelled();
        if ('error' in reply) return reply;
      }
      Object.assign(params, startIdentity(request, digest, expectedFingerprint));
      if (params.native) params.native.sourceDigest = digest;
      return start.send();
    },
  };
}

function keepCorruptCacheMessage(
  failed: Extract<OffloadOutcome, { ok: false }>,
  result: Record<string, unknown>,
): Extract<OffloadOutcome, { ok: false }> {
  return result.code === COMPILATION_CACHE_CORRUPT
    ? { ...failed, compilationCacheCorrupt: String(result.message ?? '') }
    : failed;
}

/**
 * Builds on the chosen machine and brings the `.app` or `.apk` back into `stagingDir`, verified against the
 * sha256 the machine reports. The caller re-fingerprints and stores it.
 */
export async function offloadBuild(
  input: {
    choice: OffloadChoice;
    stagingDir: string;
    onPhase: (phase: string, msg: string) => void;
    onEnter: (phase: string) => void;
    onRecord: (record: Record<string, unknown>) => void;
    /** One line about where the build goes, such as the next machine after a refusal. */
    note: (line: string) => void;
    /** The fingerprint sources behind `expectedFingerprint` and the gitignored files they read, as absolute paths. */
    fingerprintInputs?: () => Promise<FingerprintInputs | Uncertain>;
    restarts?: number;
  } & (
    | { request: Extract<BuildRequest, { platform: 'macos' | 'windows' | 'linux' }>; expectedFingerprint?: never }
    | {
        request: Exclude<BuildRequest, { platform: 'macos' | 'windows' | 'linux' }>;
        expectedFingerprint: string | null;
      }
  ),
): Promise<OffloadOutcome> {
  const { choice, expectedFingerprint, request, stagingDir, onPhase, onEnter, onRecord, note } = input;
  let cacheHit = false;
  let keepStaging = false;
  const { identity } = choice;
  const native = 'native' in request ? request.native : undefined;
  let sourceDigest: string | null = null;
  const started = Date.now();
  const fail = (
    reason: string,
    refusalReason?: BuildRefusalReason,
    remedy?: string,
  ): Extract<OffloadOutcome, { ok: false }> => {
    closeOffload(choice);
    return {
      ok: false,
      machine: choice.machine,
      reason: reason.replace(/\s*\n\s*/g, ' ').slice(0, MAX_REASON_CHARS),
      ...(refusalReason ? { refusalReason } : {}),
      ...(remedy ? { remedy } : {}),
    };
  };
  const signal = runCancellationSignal(ambientContext());
  const checkCancelled = () => throwIfCancelled(signal, 'offloaded build');
  let settle!: (outcome: WorkerOutcome) => void;
  let settled = false;
  const outcome = new Promise<WorkerOutcome>((resolve) => {
    settle = (value) => {
      settled = true;
      resolve(value);
    };
  });
  const cancel = () => {
    settle({ ok: false, code: 'cancelled' });
    closeOffload(choice);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  let jobLost = false;
  const reprobe = async (patient = false): Promise<Extract<OffloadOutcome, { ok: false }> | null> => {
    choice.connection.close();
    const probeAgain = () =>
      probeMachine(
        choice.credential,
        {
          ...identity,
          dependencies: dependencySelection(identity, choice.target),
          ...(native ? { native: native.provider } : {}),
          ...(choice.target.platform === 'ios' && choice.target.plugin ? { plugin: choice.target.plugin } : {}),
          warmth: { platform: choice.target.platform, project: identity.warmthProject },
        },
        { fresh: true },
      );
    const deadline = Date.now() + RESUME_WINDOW_MS;
    let delay = RESUME_DELAY_MS;
    let probe = await probeAgain();
    while ('failure' in probe && !probe.refused && Date.now() + delay < deadline) {
      if (!patient) break;
      await wait(delay, undefined, { signal }).catch(() => {});
      checkCancelled();
      delay = Math.min(delay * 2, RESUME_MAX_DELAY_MS);
      probe = await probeAgain();
    }
    checkCancelled();
    if ('failure' in probe) return fail(probe.failure, probe.refusalReason);
    const placement = pickOffer({
      here: choice.here,
      target: choice.target,
      selected: choice.selected,
      localEnabled: choice.localEnabled ?? buildPlacementCandidates(choice.selected).localEnabled,
      offers: [{ machine: choice.machine, offer: probe.offer }],
    });
    if (placement.order.length === 0) {
      probe.connection.close();
      return fail(placement.reasons.join('; '));
    }
    Object.assign(choice, probe, { offer: { ...probe.offer, artifact: null }, warmth: offerWarmth(probe.offer) });
    return null;
  };
  const retryAfterLoss = async (reason: string, lost: string): Promise<OffloadOutcome> => {
    const restarts = input.restarts ?? 0;
    if (restarts >= MAX_WORKER_RESTARTS) return fail(reason);
    note(`offload: ${choice.machine} ${lost} (${reason}); starting the build again there`);
    const refused = await reprobe(true);
    if (refused) return refused;
    const retried = await offloadBuild({ ...input, restarts: restarts + 1 });
    keepStaging = retried.ok;
    return retried;
  };
  const syncFailed = async (failure: string, refusalReason?: BuildRefusalReason): Promise<OffloadOutcome> =>
    typeof choice.connection.failure === 'string'
      ? await retryAfterLoss(failure, 'dropped the connection')
      : fail(failure, refusalReason);
  const workerFailed = async (result: WorkerOutcome): Promise<OffloadOutcome> =>
    jobLost
      ? await retryAfterLoss(String(result.message), 'restarted and lost the build')
      : keepCorruptCacheMessage(fail(workerFailureReason(result.code, result.message), result.refusalReason), result);
  const retryCachedMiss = async (reason: string): Promise<OffloadOutcome> => {
    checkCancelled();
    note(`cache: ${choice.machine}: ${reason}`);
    const next = choice.runnersUp.shift();
    if (next) {
      choice.connection.close();
      Object.assign(choice, next);
    } else {
      if (choice.cacheOnly) return fail(reason);
      const refused = await reprobe();
      if (refused) return refused;
    }
    const retried = await offloadBuild(input);
    keepStaging = retried.ok;
    return retried;
  };
  try {
    checkCancelled();
    if (!validArtifactIdentity(request, expectedFingerprint))
      return fail('The build request has an invalid reusable artifact identity.');
    if (native?.provider === 'xcode' && native.snapshot.hash !== expectedFingerprint)
      return fail('The native source snapshot does not match the requested artifact identity.');
    let cached: CachedBuildArtifact | null = null;
    let job: string | null = null;
    let early: ProgressEvent[] = [];
    let resuming = false;
    const reattach = async (why: string) => {
      if (resuming || settled) return;
      resuming = true;
      note(`offload: the connection to ${choice.machine} dropped (${why}); reattaching to the build there`);
      const resumed = await resumeJob(
        choice.credential,
        choice.connection.job,
        job!,
        () => settled,
        signal,
        native?.provider,
      );
      resuming = false;
      if (settled) {
        if ('connection' in resumed) resumed.connection.close();
        return;
      }
      if ('failure' in resumed)
        return settle({
          ok: false,
          code: 'closed',
          message: `${why}; ${resumed.failure}`,
          refusalReason: resumed.refusalReason,
        });
      if ('lost' in resumed) {
        jobLost = true;
        return settle({ ok: false, code: 'closed', message: `${why}; ${resumed.lost}` });
      }
      choice.connection = resumed.connection;
      resumed.connection.watch();
      note(`offload: reattached to the build on ${choice.machine}`);
      resumed.connection.onProgress(handle);
      if (resumed.outcome) settle(resumed.outcome);
      for (const event of resumed.early.splice(0)) handle(event);
    };
    const handle = (event: ProgressEvent) => {
      if (event.job && event.job !== job) return;
      if (event.outcome?.code === 'dropped' && !event.job && job !== null) {
        return void reattach(String(event.outcome.message));
      }
      if (event.outcome) return settle(event.outcome);
      if (event.record) {
        lastOutput = { at: Date.now(), line: outputLine(event.record) ?? lastOutput.line };
        onRecord(event.record);
      }
      if (event.phase && typeof event.msg === 'string') {
        onEnter(event.phase);
        const silentMs = Date.now() - lastOutput.at;
        onPhase(
          event.phase,
          silentMs >= OUTPUT_SILENCE_MS && heartbeatPhase(event.phase, event.msg)
            ? `${event.msg.trimEnd()}; ${silenceText(silentMs, lastOutput.line)}`
            : event.msg,
        );
      }
    };
    let syncMs = 0;
    let uploadedBytes = 0;
    let workerStarted = 0;
    let lastOutput: { at: number; line: string | null } = { at: Date.now(), line: null };
    let fingerprintInputs: Promise<FingerprintInputs | Uncertain | null> | undefined;
    const keyedByFingerprint =
      !native &&
      request.platform !== 'macos' &&
      request.platform !== 'windows' &&
      request.platform !== 'linux' &&
      !(request.platform === 'ios' && request.plugin);
    const readFingerprintInputs = () =>
      (fingerprintInputs ??=
        keyedByFingerprint && input.fingerprintInputs ? input.fingerprintInputs() : Promise.resolve(null));
    const moveOn = (why: string): boolean => {
      const next = waitedOut(choice.waitLimit) ? undefined : choice.runnersUp.shift();
      if (!next) return false;
      note(`placement: ${next.machine} (${choice.machine} could not take the build: ${why})`);
      choice.connection.close();
      Object.assign(choice, next);
      return true;
    };
    for (;;) {
      if (!namedBuildMachine(choice.selected) && !automaticMachineEnabled('build', choice.machine)) {
        const reason = `${choice.machine} is disabled in remote.buildPoolDisabled`;
        if (moveOn(reason)) continue;
        return fail(reason);
      }
      const unsupported = unsupportedBuild(choice.connection, choice.offer, request);
      if (unsupported) {
        if (moveOn(unsupported)) continue;
        return fail(unsupported);
      }
      const candidate = await readFingerprintInputs();
      if (keyedByFingerprint) {
        if (!candidate) return fail('The fingerprint cannot be safely reproduced on a build worker.');
        if ('uncertain' in candidate) return fail(candidate.uncertain, undefined, candidate.remedy);
      }
      const inputs = candidate && !('uncertain' in candidate) ? candidate : null;
      recordBuildArea(choice.workspace, { machine: choice.machine, repo: identity.repo, checkout: identity.repoRoot });
      cached = await peerArtifact(choice, request, expectedFingerprint);
      if (cached) {
        cacheHit = true;
        settle({
          ok: true,
          artifact: cached,
          fingerprint: expectedFingerprint,
          androidPackage: cached.androidPackage,
        });
        break;
      }
      if (choice.cacheOnly) return fail('The exact artifact is no longer available.');
      const transfer = await buildTransfer(request, identity, note, signal);
      const start = prepareBuildStart(choice, transfer.request, expectedFingerprint, inputs);
      if (typeof start === 'string') {
        if (moveOn(start)) continue;
        return fail(start);
      }
      const synced = await syncSource(
        choice.connection,
        identity,
        onEnter,
        transfer.native,
        signal,
        inputs?.ignored,
        choice.offer.area
          ? {
              machine: choice.machine,
              note: (text) => onPhase('wait', text),
              slot: namedBuildMachine(choice.selected) || choice.localEnabled === false,
              limit: choice.waitLimit,
            }
          : undefined,
      );
      checkCancelled();
      if ('failure' in synced) {
        if (moveOn(synced.failure)) continue;
        return await syncFailed(synced.failure, synced.refusalReason);
      }
      ({ syncMs, uploadedBytes } = synced);
      sourceDigest = synced.digest;
      onPhase(
        'sync',
        `${synced.files} files, uploaded ${synced.uploaded} (${mb(uploadedBytes)}) in ${seconds(syncMs)}`,
      );
      workerStarted = Date.now();
      lastOutput = { at: workerStarted, line: null };
      early = [];
      choice.connection.onProgress((event) => (job === null ? early.push(event) : handle(event)));
      if (!namedBuildMachine(choice.selected)) requireAutomaticMachine('build', choice.machine);
      checkCancelled();
      const reply = await start.send(synced.digest, checkCancelled);
      checkCancelled();
      if ('result' in reply) {
        job = (reply.result as { job: string }).job;
        break;
      }
      const refused = `start: ${replyError(reply)}`;
      if (reply.error.code === 'bad-request' || !moveOn(refused)) return fail(refused, reply.error.reason);
    }
    if (!cacheHit) for (const each of choice.runnersUp.splice(0)) each.connection.close();
    choice.connection.watch();
    for (const event of early.splice(0)) handle(event);
    const timer = setTimeout(
      () => settle({ ok: false, code: 'timeout', message: 'the build did not finish in time' }),
      JOB_TIMEOUT_MS,
    );
    const result = await outcome;
    clearTimeout(timer);
    checkCancelled();
    const { connection, machine } = choice;
    connection.onProgress(null);
    const workerMs = cacheHit ? 0 : Date.now() - workerStarted;
    if (result.ok !== true) return await workerFailed(result);
    if (!cacheHit && native && (result.sourceDigest !== sourceDigest || result.fingerprint !== expectedFingerprint))
      return fail('The worker returned a different native source or artifact identity.');
    const rebuilt = rebuiltFingerprint(
      choice,
      request,
      result.fingerprint,
      builtIdentity(request, sourceDigest, expectedFingerprint),
    );
    if (rebuilt === null) return fail('The worker returned a different fingerprint.');
    if (native?.provider === 'gradle' && !ANDROID_PACKAGE.test(String(result.androidPackage ?? '')))
      return fail('The worker returned no verified native APK package.');
    const artifact = reportedArtifact(request, result.artifact);
    if (typeof artifact === 'string') return fail(artifact);

    onEnter('fetch');
    checkCancelled();
    const fetchStarted = Date.now();
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    const downloaded = await fetchArtifact({
      connection,
      artifact,
      request,
      stagingDir,
      machine,
      cacheHit,
      checkCancelled,
      method: cacheHit ? 'build.cached-artifact' : 'build.artifact',
      params: cached
        ? {
            repo: identity.repo,
            artifact: {
              fingerprint: cached.fingerprint,
              cacheKey: cached.cacheKey,
            },
            ...(choice.gradleArtifact ? { gradleArtifact: choice.gradleArtifact } : {}),
            ...(choice.reactNativeArtifact ? { reactNativeArtifact: choice.reactNativeArtifact } : {}),
            ...(choice.swiftpmArtifact ? { swiftpmArtifact: choice.swiftpmArtifact } : {}),
          }
        : { job },
    });
    if ('failure' in downloaded) return cacheHit ? await retryCachedMiss(downloaded.failure) : fail(downloaded.failure);
    if (cacheHit && choice.swiftpmArtifact && !(await peerArtifact(choice, request, expectedFingerprint)))
      return await retryCachedMiss('The SwiftPM source changed during artifact transfer.');
    const { artifactPath, digest, received, declared } = downloaded;
    const fetchMs = Date.now() - fetchStarted;
    closeOffload(choice);
    keepStaging = true;
    const serverKey = choice.credential.serverKey!;
    return {
      ok: true,
      ...(rebuilt ? { builtFingerprint: rebuilt } : {}),
      machine,
      artifactPath,
      serverKey,
      ...(sourceDigest ? { sourceDigest } : {}),
      ...(typeof declared.handoff === 'string' && /^[0-9a-f]{64}$/.test(declared.handoff)
        ? { handoff: { serverKey, token: declared.handoff, sha256: digest } }
        : {}),
      ...offloadCacheActivity(request.platform, result.compilationCache, cacheHit || result.reused === true),
      ...(native?.provider === 'gradle' ? { androidPackage: result.androidPackage as string } : {}),
      timings: {
        offerMs: choice.offerMs,
        syncMs,
        workerMs,
        fetchMs,
        totalMs: Date.now() - started + choice.offerMs,
        worker: isJsonObject(result.timings) ? (result.timings as Record<string, number>) : {},
        uploadedBytes,
        artifactBytes: received,
      },
    };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'reportCleanup' in error) {
      keepStaging = true;
      try {
        closeOffload(choice);
      } catch {
        for (let next = choice.runnersUp.shift(); next; next = choice.runnersUp.shift()) {
          try {
            next.connection.close();
          } catch {}
        }
      }
      throw error;
    }
    checkCancelled();
    const reason = (error as Error).message.split('\n')[0] ?? String(error);
    return cacheHit ? await retryCachedMiss(reason) : fail(reason);
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!keepStaging) rmSync(stagingDir, { recursive: true, force: true });
  }
}

function offloadCacheActivity(
  platform: BuildRequest['platform'],
  activity: unknown,
  cacheHit: boolean,
): Pick<Extract<OffloadOutcome, { ok: true }>, 'cacheHit' | 'compilationCache' | 'ccache'> {
  if (cacheHit) return { cacheHit: true, compilationCache: COMPILATION_CACHE_NOT_RUN, ccache: CCACHE_NOT_RUN };
  return {
    compilationCache: platform === 'ios' ? compilationActivity(activity) : COMPILATION_CACHE_UNAVAILABLE,
    ccache: platform === 'android' ? ccacheActivity(activity) : CCACHE_UNAVAILABLE,
  };
}

function packageName(projectRoot: string): string | null {
  try {
    const name = (JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as { name?: unknown }).name;
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

const numberOrNull = (field: unknown): number | null => (typeof field === 'number' ? field : null);

function compilationActivity(value: unknown): CompilationCacheActivity {
  if (!isJsonObject(value) || value.status !== 'reported') return COMPILATION_CACHE_UNAVAILABLE;
  return {
    status: 'reported',
    hits: numberOrNull(value.hits),
    cacheableTasks: numberOrNull(value.cacheableTasks),
    hitRatePercent: numberOrNull(value.hitRatePercent),
  };
}

function ccacheActivity(value: unknown): CcacheActivity {
  if (!isJsonObject(value) || value.status !== 'reported') return CCACHE_UNAVAILABLE;
  return {
    status: 'reported',
    hits: numberOrNull(value.hits),
    misses: numberOrNull(value.misses),
    hitRatePercent: numberOrNull(value.hitRatePercent),
  };
}

const mb = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/**
 * Every reason a machine's offer would not take this app's builds, judged for each of `targets`. A target the machine
 * cannot build at all, such as iOS on Linux, is left out while it can build another of them. With several targets, a
 * reason only one platform has names it.
 */
export function machineProblems(offer: BuildOffer, targets: BuildTarget[]): OffloadProblem[] {
  const judged = targets.map((target) => ({ target, found: offerProblems(offer, target) }));
  const buildable = judged.filter(({ found }) => !found.some((problem) => problem.code === 'platform'));
  const problems: OffloadProblem[] = [];
  for (const { target, found } of buildable.length ? buildable : judged) {
    for (const problem of found) {
      const labeled =
        targets.length > 1 && !SHARED_PROBLEMS.has(problem.code)
          ? { ...problem, reason: `${PLATFORM_LABEL[target.platform]}: ${problem.reason}` }
          : problem;
      if (!problems.some((each) => each.code === labeled.code && each.reason === labeled.reason))
        problems.push(labeled);
    }
  }
  return problems;
}

/** What a build on a machine that would take it does beyond the match, for each of `targets`, labeled like `machineProblems`. */
export function machineNotes(offer: BuildOffer, targets: BuildTarget[]): OffloadProblem[] {
  const notes: OffloadProblem[] = [];
  if (machineProblems(offer, targets).length) return notes;
  for (const target of targets) {
    for (const note of toolchainNotes(target, offer.toolchain)) {
      notes.push(targets.length > 1 ? { ...note, reason: `${PLATFORM_LABEL[target.platform]}: ${note.reason}` } : note);
    }
  }
  return notes;
}

const DOCTOR_CONNECT_MS = 5000;
const DOCTOR_OFFER_MS = 8000;
const PLATFORM_LABEL = { linux: 'Linux', windows: 'Windows', ios: 'iOS', android: 'Android', macos: 'macOS' } as const;
const SHARED_PROBLEMS: ReadonlySet<OffloadProblem['code']> = new Set(['disk', 'busy']);

/**
 * Doctor's offload check for `projectRoot`: one bounded offer per machine, judged by `machineProblems` for the builds
 * `targets` returns. No build runs.
 */
export function offloadCheck(
  projectRoot: string,
  targets: () => Promise<BuildTarget[]>,
): (
  credential: BuildMachineCredential,
) => Promise<{ capacity: BuildOffer['capacity'] | null; problems: OffloadProblem[]; notes?: OffloadProblem[] }> {
  let identity: Promise<RepoIdentity | string> | undefined;
  const readIdentity = async (): Promise<RepoIdentity | string> => {
    try {
      const repoRoot = realpathSync(await gitAsync(projectRoot, ['rev-parse', '--show-toplevel']));
      const common = realpathSync(
        await gitAsync(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      );
      return repositoryIdentity(projectRoot, repoRoot, common);
    } catch (error) {
      reportSignal(ambientContext())?.throwIfAborted();
      return error instanceof Error ? (error.message.split('\n')[0] ?? 'git failed') : 'git failed';
    }
  };
  let resolved: Promise<BuildTarget[]> | null = null;
  return async (credential) => {
    const repository = await (identity ??= readIdentity());
    if (typeof repository === 'string') {
      return {
        capacity: null,
        problems: [{ code: 'checkout', reason: `this app is not in a git checkout (${repository})` }],
      };
    }
    resolved ??= targets();
    const judged = await resolved;
    const plugin = judged.find((target) => target.platform === 'ios' && target.plugin);
    const probe = await probeMachine(
      credential,
      {
        ...repository,
        rubyVersion: readRubyVersion(projectRoot) ?? undefined,
        ...(plugin?.platform === 'ios' && plugin.plugin ? { plugin: plugin.plugin } : {}),
      },
      { connectMs: DOCTOR_CONNECT_MS, offerMs: DOCTOR_OFFER_MS, kind: 'offload-probe' },
    );
    if ('failure' in probe) return { capacity: null, problems: [{ code: 'unreachable', reason: probe.failure }] };
    probe.connection.close();
    return {
      capacity: probe.offer.capacity,
      problems: machineProblems(probe.offer, judged),
      notes: machineNotes(probe.offer, judged),
    };
  };
}
