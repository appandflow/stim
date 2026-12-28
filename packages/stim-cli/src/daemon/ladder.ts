import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { existsSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { buildCacheRoot, configDir, isScopedHome, metroCacheRoot, withDirLock, type StimContext } from '@stim-cli/core';
import {
  fingerprintIndexDir,
  fingerprintIndexLock,
  readCleanupRests,
  readDiskUsagePartial,
  settingDefinition,
  sharedCompilationCache,
  type DaemonLadderAction,
  type DaemonPressure,
  type MaintenanceAction,
  type GcMark,
  type PressureLevel,
  ifStorage,
  storageBlocked,
} from '@stim-cli/core/state';
import { discoverCachesAsync, pruneCache, type CacheDescriptor } from '../cache/caches.ts';
import { machineNumber } from '../machine-number.ts';
import { recordCleanupRest } from '../cleanup-rests.ts';
import { deviceSweepIsScoped, SCOPED_PARKED_KEEP } from '../commands/gc/devices.ts';
import { readCreatedDevices } from '../devices/created-devices.ts';
import { canonicalPath } from '../commands/gc/paths.ts';
import type { OwnedDeviceActivity } from '../commands/gc/idle.ts';
import { ownedAvdDirectory } from '../devices/android.ts';
import { projectDeviceSlots } from '../devices/device-slots.ts';
import type { IosSimRecord } from '../devices/ios.ts';
import { readParked } from '../devices/sim-pool.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { leftoverNoindexCaches } from '../workspace/noindex-folders.ts';
import { formatBytes, formatSize, measuredDirectorySizeAsync } from '../fs-util.ts';
import { timedStep, type StepTally } from './step-timing.ts';
import { describeSizeFailure, lastSizeFailure } from '../size-failures.ts';
import { forgetGitReads } from '../workspace/git-reads.ts';
import { executeAction, type ActContext, type ActionOutcome } from '../stimd/passes/act.ts';
import { artifactWorktreesFor, clearArtifact } from '../stimd/passes/artifacts.ts';
import { cacheBlocked, cacheBytesFreed } from '../stimd/passes/measure.ts';
import { cacheEntryProtectionFor, maintenancePinnedReader } from '../stimd/passes/protect.ts';
import { readVolumeSpaceAsync } from '../stimd/passes/budget.ts';
import type { FirstFreeObserver } from './pacer.ts';
import { executedActionName } from '../maintenance-kind.ts';
import { measuredDiskLevel, planCargoTargetsAtPressure, keepCargoTarget } from '../stimd/passes/cargo-target.ts';
import { resolveMaintenanceSettings, type MaintenanceSettings } from '../stimd/passes/settings.ts';
import { planRung6 } from '../stimd/passes/sweep.ts';
import { planRuntimes } from '../stimd/passes/runtimes.ts';
import { planHistory } from '../stimd/passes/records.ts';
import { planCacheEmptying } from '../commands/gc/caches.ts';
import { isInsideWorkspaces } from '../commands/gc/workspaces.ts';
import { listedRoots } from '../commands/gc/worktrees.ts';
import { causesOf, dormantAction, rungDecision, rungsFrom, type Cause, type Rung } from '../policy/pressure.ts';
import {
  buildOutputStalenessMs,
  linkedDependencyStalenessMs,
  sourceDependencyStalenessMs,
} from '../policy/staleness.ts';
import { getProject, loadConfig, type Config, type ProjectRecord } from '../workspace/config.ts';
import { targetedCheckouts } from '../workspace/discovery.ts';
import { runBootedParkedPass } from './booted-parked.ts';
import { idleOwnedAvds, wipeIdleAvd } from './idle-avds.ts';
import { LADDER_CLOCK_SLOTS } from './disk-owner.ts';
import { measureDisk } from './measure.ts';
import { outputMark, outputMarks, refreshOutputMarks, refreshCargoHolderMarks, keepMarkCandidate } from './marks.ts';
import { diskThresholds, shortVolumeDevices } from './pressure.ts';
import { collectInventory } from '../commands/gc/inventory.ts';
import { surveySystemImages } from '../stimd/passes/system-images.ts';
import {
  cleanToolCache,
  onShortVolume,
  reportedBytes,
  reportedCaches,
  surveyToolCaches,
  type ToolCachePlan,
} from '../stimd/passes/unowned.ts';
import { surveyToolchains } from '../stimd/passes/toolchains.ts';
import { idleStageOutputs, PRESSURE_IDLE_MS, writeWorkspaceEvent, type IdlePassInput } from './idle.ts';
import {
  clearSourceDependencies,
  planCriticalDependencies,
  planCriticalSourceDependencies,
  SOURCE_RESTORE,
} from './dependencies.ts';
import { freshDependencyPrivateBytes } from '../disk-usage.ts';
import { answered, READ_TIMEOUT_MS } from '../workspace/bounded-read.ts';
import { recentTargetUse, removablePaths } from '../workspace/cargo-target.ts';
import { projectOutputMembers } from '../integrations/project-outputs.ts';
import { discoveredReads } from '../workspace/discovered-reads.ts';
import { checkoutOwnerOf } from '../workspace/checkout-role.ts';
import { regenerableDirProblem } from '../workspace/regenerable-dirs.ts';
import {
  clearStoppedOutputs,
  deviceDataDirs,
  dormantAfterMs,
  dormantCandidates,
  notIdleReason,
  sourceCheckoutIdle,
  sourceDormantAfterMs,
  stoppedOutputCandidates,
  stoppedOutputs,
} from './stages.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const GIB = 1024 ** 3;
const LAST_RUNG = 10;
const SIZE_TIMEOUT_MS = 120_000;
/** Under high pressure the dormant stage takes workspaces idle this long (ladder rung 4). */
const DORMANT_HIGH_IDLE_MS = 10 * MINUTE_MS;
const UNOWNED_EVERY_MS = 60 * MINUTE_MS;
/** A tool cache that grew this much since a clean that freed nothing is cleaned again before its day is over. */
const REST_GROWTH_BYTES = 256 * 1024 ** 2;

type ClockKey = keyof typeof LADDER_CLOCK_SLOTS;
const processClocks = new Map<string, number>();

/** When the step `key` last ran: from the stim-daemon's `clocks` when given, else this process's, per Stim home. */
function lastRanAt(context: Pick<LadderInput, 'clocks' | 'volume'>, key: ClockKey): number | undefined {
  if (!context.clocks) return processClocks.get(`${configDir()}\0${context.volume ?? ''}\0${key}`);
  const at = Number(Atomics.load(context.clocks, LADDER_CLOCK_SLOTS[key]));
  return at === 0 ? undefined : at;
}

function ranAt(context: Pick<LadderInput, 'clocks' | 'volume'>, key: ClockKey, at: number): void {
  if (context.clocks) Atomics.store(context.clocks, LADDER_CLOCK_SLOTS[key], BigInt(at));
  else processClocks.set(`${configDir()}\0${context.volume ?? ''}\0${key}`, at);
}

export interface LadderInput {
  firstFree?: FirstFreeObserver;
  target?: { device: number; freeMb: number; available: () => number | null };
  config: Config;
  /** False in `daemon.mode report`: plan and log each action, act on nothing. */
  act: boolean;
  log: IdlePassInput['log'];
  devices: OwnedDeviceActivity[];
  /** Whether the tick's `simctl list` failed, so no workspace that owns a simulator is touched. */
  simsFailed: boolean;
  /** Measures disk and memory again and classifies them. */
  remeasure: () => Promise<DaemonPressure>;
  /**
   * Whether the pass leaves alone what a cleanup in the last day failed on or freed nothing from. Absent for a cleanup
   * someone asked for, which tries everything.
   */
  restsCleanups?: () => Promise<boolean>;
  /** The first rung to run; a command with no daemon starts at 2, since rung 1 belongs to the activity pass. */
  fromRung?: number;
  /**
   * Runs every rung at this level whatever the machine measures, without stopping once the level clears: what
   * `stim gc` runs at high or critical, and what `stim gc --dry-run` previews.
   */
  force?: { level: 'high' | 'critical'; why: string; measured?: boolean };
  /** The last rung to run; an in-process command ladder stops before rung 9, whose Gradle caches its own build reads. */
  lastRung?: number;
  /** Measures what each action would free when it does not act, for `stim gc --dry-run`. */
  measure?: boolean;
  /** The tick's `simctl list`, whose data path sizes the preview reports for simulators. */
  sims?: readonly IosSimRecord[] | null;
  /** The command running the ladder in its own process, whose environment and cancellation its reads use. */
  operation?: StimContext;
  /** The workspace of the command that runs the ladder, which no rung takes. */
  protectedRoot?: string;
  /** Aborts at a build's headroom deadline; a Cargo target trim in flight stops between units. */
  stop?: AbortSignal;
  between?: () => Promise<void>;
  /** The device id of the one volume a build's headroom run frees; without it, the volumes under `disk.minFreeGb`. */
  volume?: number;
  headroom?: { lastFreeMb: number | null };
  /** Runs only what relieves this cause: the stim-daemon's tick relieves memory, its disk owner disk. */
  only?: Cause;
  /**
   * When each limited step last ran unforced, in epoch ms, by `LADDER_CLOCK_SLOTS`: the stim-daemon's clocks, which
   * outlive the thread that runs its ladder. Rung 9 hourly, the Cargo trims at high every 10 minutes, or sooner once
   * the short volumes fall 256 MB below their free MB before the last trim, also kept here.
   */
  clocks?: BigInt64Array;
}

interface RungContext extends LadderInput {
  rung: number;
  level: PressureLevel;
  pressure: DaemonPressure;
  settings: MaintenanceSettings;
  actions: DaemonLadderAction[];
  /** Measures again; true while the causes this rung relieves are still above normal. */
  stillShort: () => Promise<boolean>;
  why: string;
  /** The devices of the volumes a disk rung frees, measured at the rung's start; null treats every volume as short. */
  short: ReadonlySet<number> | null;
}

/** Logs one ladder action to `daemon.ndjson` and the workspace's `metro.ndjson`, and keeps it for the snapshot. */
function recordAction(
  context: Pick<RungContext, 'log' | 'actions' | 'force' | 'operation'>,
  action: DaemonLadderAction,
  reason: string,
): void {
  context.actions.push(action);
  if ((action.outcome === 'done' || action.outcome === 'failed') && action.bytes > 0) forgetGitReads(context.operation);
  const verb =
    action.outcome === 'would'
      ? 'would'
      : action.outcome === 'done'
        ? 'did'
        : action.outcome === 'kept'
          ? 'kept'
          : 'failed to';
  const msg = `rung ${action.rung}: ${verb} ${action.kind.replaceAll('-', ' ')} ${action.target} (${formatSize(action)} freed): ${action.detail}; ${reason}${action.restore ? `; restore with ${action.restore}` : ''}`;
  const level = action.outcome === 'failed' ? 'warn' : 'info';
  const fields = {
    rung: action.rung,
    kind: action.kind,
    target: action.target,
    outcome: action.outcome,
    bytes: action.bytes,
    ...(action.partial ? { partial: true } : {}),
    reason,
    ...(action.restore ? { restore: action.restore } : {}),
    ...(action.workspace ? { workspace: action.workspace } : {}),
  };
  if (action.outcome !== 'kept') context.log(level, 'pressure_action', msg, fields);
  if (action.workspace && action.outcome !== 'kept' && !(context.force && action.outcome === 'would'))
    try {
      writeWorkspaceEvent(action.workspace, level, 'pressure_action', msg, fields);
    } catch {}
}

/** The bytes of the regenerable build outputs the idle stage would delete in a workspace. */
export async function idleOutputBytes(
  path: string,
  config: Config,
  disk: IdlePassInput['disk'],
  operation?: StimContext,
): Promise<number> {
  return pathsBytes((await idleStageOutputs(path, config, disk, operation)).paths);
}

async function pathsBytes(paths: readonly string[]): Promise<number> {
  let total = 0;
  for (const path of paths) total += (await measuredDirectorySizeAsync(path, { timeoutMs: SIZE_TIMEOUT_MS })) ?? 0;
  return total;
}

/** The disk an owned simulator or AVD takes, from `simctl list`'s data path size or the AVD directory. */
async function deviceBytes(
  context: Pick<LadderInput, 'sims'>,
  platform: 'ios' | 'android',
  id: string,
): Promise<number> {
  if (platform === 'ios') return context.sims?.find((sim) => sim.udid === id)?.dataPathSize ?? 0;
  const dir = ownedAvdDirectory(id);
  return dir ? await pathsBytes([dir]) : 0;
}

/** The disk a workspace's owned simulators and emulators take. */
async function workspaceDeviceBytes(context: Pick<LadderInput, 'sims'>, project: ProjectRecord): Promise<number> {
  let total = 0;
  for (const { platforms } of projectDeviceSlots(project)) {
    if (platforms.ios?.owned && platforms.ios.deviceUdid)
      total += await deviceBytes(context, 'ios', platforms.ios.deviceUdid);
    if (platforms.android?.owned && platforms.android.avdName)
      total += await deviceBytes(context, 'android', platforms.android.avdName);
  }
  return total;
}

const actContext = (settings: MaintenanceSettings): ActContext => ({
  settings,
  protectedRoot: '',
  background: true,
});

async function actionBoundary(context: RungContext, level: 'high' | 'critical' = 'high'): Promise<void> {
  if (!context.act || !context.between) return;
  await context.between();
  context.stop?.throwIfAborted();
  context.operation?.signal.throwIfAborted();
  if (!context.force || context.force.measured)
    context.short = context.volume === undefined ? await shortDevices(context, level) : new Set([context.volume]);
}

async function run(
  context: RungContext,
  plan: MaintenanceAction,
  { restore, bytes }: { restore?: string; bytes?: () => Promise<number> } = {},
): Promise<void> {
  if (!context.act) {
    recordAction(
      context,
      {
        rung: context.rung,
        kind: executedActionName(plan),
        target: plan.target,
        ...(plan.workspace ? { workspace: plan.workspace } : {}),
        outcome: 'would',
        bytes: context.measure && bytes ? await bytes() : plan.bytes,
        detail: wouldDetail(context),
        ...(restore ? { restore } : {}),
      },
      context.why,
    );
    return;
  }
  context.stop?.throwIfAborted();
  context.operation?.signal.throwIfAborted();
  let outcome: ActionOutcome;
  try {
    outcome = await executeAction(plan, {
      ...actContext(context.settings),
      critical: context.level === 'critical',
      ...(plan.kind === 'would-delete-trash' && (!context.force || context.force.measured)
        ? {
            trashPriority: async () => {
              const { disk } = await context.remeasure();
              return disk === 'normal' ? null : disk !== 'critical';
            },
          }
        : {}),
      protectedRoot: context.protectedRoot ? (canonicalOrNull(context.protectedRoot) ?? '') : '',
      operation: context.operation,
      rests: (await context.restsCleanups?.()) ?? false,
      ...(context.firstFree ? { firstFree: context.firstFree } : {}),
      ...(context.stop ? { stop: context.stop } : {}),
      ...(context.rung === 4 && context.between ? { skipCompletedDormant: true } : {}),
      ...(context.short ? { deletable: deletable(context) } : {}),
    });
  } catch (error) {
    if (isClaimUnavailable(error)) throw error;
    context.operation?.signal.throwIfAborted();
    outcome = { status: 'failed' as const, bytes: 0, detail: error instanceof Error ? error.message : String(error) };
  }
  const restored = outcome.status === 'done' ? (outcome.restore ?? restore) : undefined;
  recordAction(
    context,
    {
      rung: context.rung,
      kind: executedActionName(plan),
      target: plan.target,
      ...(plan.workspace ? { workspace: plan.workspace } : {}),
      outcome: outcome.status,
      bytes: outcome.bytes,
      ...(outcome.status === 'failed' && outcome.partial ? { partial: true } : {}),
      detail: outcome.detail,
      ...(restored ? { restore: restored } : {}),
    },
    context.why,
  );
}

function wouldDetail(context: Pick<RungContext, 'force'>): string {
  return context.force ? 'stim gc would do this' : 'daemon.mode report acts on nothing';
}

/** Whether every path a step would delete, and at least one, lies on a volume this rung frees. */
function onShort(context: Pick<RungContext, 'short'>, paths: readonly string[]): boolean {
  return context.short === null || (paths.length > 0 && paths.every((path) => onShortVolume([path], context.short)));
}

function deletable(context: Pick<RungContext, 'short'>): ((path: string) => boolean) | undefined {
  return context.short === null ? undefined : (path) => onShort(context, [path]);
}

/** Rung 0, before the idle stage: the parked simulators kept booted for a later adoption, which hold memory for nothing in use. */
async function bootedParkedRung(context: RungContext): Promise<void> {
  context.actions.push(
    ...(await runBootedParkedPass({
      sims: context.sims ?? null,
      memory: context.level === 'critical' ? 'critical' : 'warning',
      act: context.act,
      log: context.log,
      operation: context.operation,
      all: true,
      ...(context.act && context.between
        ? {
            between: async () => {
              await context.between?.();
              context.stop?.throwIfAborted();
              context.operation?.signal.throwIfAborted();
            },
          }
        : {}),
    })),
  );
}

async function previewIdleOutputsRung(context: RungContext, idleMs: number): Promise<void> {
  for (const candidate of await stoppedOutputCandidates(context.config, context, idleMs)) {
    if (!(await context.stillShort())) return;
    let result: Awaited<ReturnType<typeof clearStoppedOutputs>>;
    if (context.act)
      result = await clearStoppedOutputs(
        candidate,
        context.config,
        idleMs,
        context.operation,
        deletable(context),
        undefined,
        undefined,
        false,
      );
    else {
      const recentMs = context.force?.measured && context.level === 'high' ? idleMs : undefined;
      const outputs = await stoppedOutputs(
        candidate,
        context.config,
        context.operation,
        deletable(context),
        undefined,
        recentMs,
      );
      if ('locked' in outputs) continue;
      let paths = outputs.paths.filter(
        (path) =>
          candidate.role !== 'linked' ||
          candidate.checkout !== candidate.path ||
          path !== join(candidate.path, 'target'),
      );
      if (recentMs)
        for (const target of outputs.targets)
          if (
            await recentTargetUse(target, await projectOutputMembers(), Date.now(), recentMs, context.operation?.signal)
          )
            paths = paths.filter((path) => path !== target);
      result = paths.length
        ? { outcome: 'would', bytes: context.measure ? await pathsBytes(paths) : 0, detail: wouldDetail(context) }
        : null;
    }
    if (!result) continue;
    recordAction(
      context,
      {
        rung: 1,
        kind: 'delete-build-outputs',
        target: candidate.path,
        workspace: candidate.path,
        ...result,
        ...(result.outcome === 'done'
          ? { restore: 'the next stim ios or stim android, from the build cache when nothing changed' }
          : {}),
      },
      `${context.why}; idle ${Math.floor(candidate.idleMs / MINUTE_MS)} minutes`,
    );
  }
}

function partTimes(tally?: StepTally) {
  const fields: Record<string, number | string> = tally ? (tally.fields = {}) : {};
  const time = async <T>(key: string, call: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    try {
      return await call();
    } finally {
      fields[key] = Number(fields[key] ?? 0) + Math.round(performance.now() - started);
    }
  };
  return { fields, time };
}

/** Whether the Cargo `target` holds nothing its delete would remove. False when it cannot be read in time. */
async function holdsNothing(target: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const removable = await answered(target, () => removablePaths(target), READ_TIMEOUT_MS, signal);
    return 'paths' in removable && !removable.paths.length;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function idleOutputsRung(context: RungContext, _causes: Cause[], tally?: StepTally): Promise<void> {
  const buildAge = buildOutputStalenessMs(context.level, context.settings.olderThanDays || 3);
  const idleMs = context.force && !context.force.measured ? PRESSURE_IDLE_MS : buildAge;
  const preview = !context.act && context.force;
  if (preview) {
    await previewIdleOutputsRung(context, idleMs);
  }
  const { fields, time } = partTimes(tally);
  const settled = new Set<string>();
  const sweep = async (marks: GcMark[]) => {
    const ranked = marks
      .flatMap((mark) =>
        [...mark.candidates, ...(mark.swiftBuilds ?? [])].flatMap((candidate) => {
          if (storageBlocked(candidate.path)) return [];
          const linkedBuild =
            !context.target &&
            (candidate.kind === 'swiftpm-build' ||
              (candidate.kind === 'cargo-target' && candidate.path === join(mark.root, 'target')));
          // @ref LLP 0001#predictive-disk-cleanup -- a forecast leaves a whole Cargo target/ to rung 3's trims
          const registeredCargo =
            candidate.kind === 'cargo-target' && !context.target && Object.hasOwn(context.config.projects, mark.root);
          return linkedBuild || (!preview && (candidate.kind === 'outputs' || registeredCargo))
            ? [{ mark, candidate, linkedBuild, registeredCargo }]
            : [];
        }),
      )
      .toSorted(
        (a, b) =>
          Number(Boolean(a.candidate.keep)) - Number(Boolean(b.candidate.keep)) ||
          (b.candidate.bytes ?? -1) - (a.candidate.bytes ?? -1),
      );
    for (const { mark, candidate, linkedBuild, registeredCargo } of ranked) {
      if (context.act && context.between) await time('queueMs', context.between);
      context.stop?.throwIfAborted();
      context.operation?.signal.throwIfAborted();
      const key = [mark.root, candidate.path, mark.device, candidate.device].join('\0');
      if (settled.has(key)) continue;
      if (
        context.act &&
        candidate.kind === 'cargo-target' &&
        (await time('emptyMs', () => holdsNothing(candidate.path, context.operation?.signal)))
      ) {
        fields.empty = Number(fields.empty ?? 0) + 1;
        settled.add(key);
        continue;
      }
      let linkedRoot = false;
      if (linkedBuild) {
        let hold: string | undefined;
        try {
          const owner = await time('ownerMs', () => checkoutOwnerOf(mark.root, context.operation));
          linkedRoot = owner.role === 'linked' && owner.checkout === mark.root;
          if (!linkedRoot && (preview || !registeredCargo)) continue;
          if (linkedRoot) {
            const current = loadConfig();
            const allowed =
              current && (await time('savedMarkMs', () => outputMark(current, mark.root, context.operation)));
            const entries = candidate.kind === 'swiftpm-build' ? allowed?.swiftBuilds : allowed?.candidates;
            if (
              allowed?.markedAt !== mark.markedAt ||
              !entries?.some((entry) => entry.kind === candidate.kind && entry.path === candidate.path)
            )
              hold = 'the saved output mark or its cleanup scope changed';
          }
        } catch (error) {
          if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
          context.operation?.signal.throwIfAborted();
          hold = `cannot verify the marked checkout: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (hold) {
          recordAction(
            context,
            {
              rung: 1,
              kind: 'delete-build-outputs',
              target: candidate.path,
              workspace: mark.root,
              outcome: 'kept',
              bytes: 0,
              detail: hold,
            },
            context.why,
          );
          continue;
        }
      }
      if (!linkedRoot && context.act && context.between) {
        const authorized = await time('authorizeMs', async () => {
          const config = loadConfig();
          // @ref LLP 0001#one-task-runs-every-gc-deletion -- a rewritten registry alias without current discovery proof stays kept
          return !(
            !config ||
            (!Object.hasOwn(config.projects, mark.root) &&
              !(await targetedCheckouts(config, listedRoots(), [mark.root], context.operation)).some(
                ({ path }) => path === mark.root,
              ))
          );
        });
        if (!authorized) continue;
      }
      if (!(await time('measureMs', () => context.stillShort()))) return;
      if (context.act && context.between && (!context.force || context.force.measured))
        context.short =
          context.volume === undefined
            ? await time('measureMs', () => shortDevices(context, 'high'))
            : new Set([context.volume]);
      if (!onShort(context, [candidate.path])) continue;
      const linkedBuildLevel = context.level === 'critical' ? 'critical' : 'high';
      const linkedBuildActive =
        linkedRoot &&
        ((context.force && !context.force.measured) ||
          (await time('measureMs', () => shortDevices(context, linkedBuildLevel))).has(candidate.device));
      if (linkedRoot && !linkedBuildActive && !registeredCargo) continue;
      const protectedRoot = context.protectedRoot && canonicalOrNull(context.protectedRoot);
      if (protectedRoot === mark.root || (linkedBuildActive && protectedRoot?.startsWith(`${mark.root}${sep}`))) {
        if (context.act) keepMarkCandidate(mark, candidate, 'the command that started this pass runs in it');
        continue;
      }
      const before = context.firstFree?.pending(candidate.device)
        ? (await time('measureMs', () => readVolumeSpaceAsync([candidate.path], context.operation?.signal)))[0]
        : undefined;
      fields.targets = Number(fields.targets ?? 0) + 1;
      const started = performance.now();
      const result = await time('clearMs', () =>
        clearStoppedOutputs(
          { path: mark.root, criticalBuild: linkedBuildActive ? candidate : undefined },
          context.config,
          linkedBuildActive ? buildAge : idleMs,
          context.operation,
          deletable(context),
          { ...mark, candidates: [candidate] },
          context,
          false,
        ),
      ).finally(() => {
        const elapsed = Math.round(performance.now() - started);
        if (fields.slowestTargetMs === undefined || elapsed > Number(fields.slowestTargetMs)) {
          fields.slowestTarget = candidate.path;
          fields.slowestTargetMs = elapsed;
        }
      });
      if (!result) continue;
      if (preview && result.outcome === 'would') {
        result.detail = wouldDetail(context);
      }
      if (context.act && result.outcome === 'kept') {
        settled.add(key);
        keepMarkCandidate(mark, candidate, result.detail ?? 'kept at sweep');
      }
      recordAction(
        context,
        {
          rung: 1,
          kind: 'delete-build-outputs',
          target: candidate.path,
          workspace: mark.root,
          ...result,
          ...(result.outcome === 'done'
            ? {
                restore: linkedBuildActive
                  ? 'rebuild the Cargo or Swift package'
                  : 'the next stim ios or stim android, from the build cache when nothing changed',
              }
            : {}),
        },
        context.why,
      );
      if (
        result.outcome === 'done' &&
        before?.device === candidate.device &&
        context.firstFree?.pending(candidate.device)
      ) {
        const after = (
          await time('measureMs', () => readVolumeSpaceAsync([candidate.path], context.operation?.signal))
        )[0];
        if (after?.device === candidate.device && after.freeMb > before.freeMb)
          context.firstFree.observed(candidate.device, Date.now());
      }
    }
  };
  const known = await time('marksMs', () => outputMarks(context.config, context.operation));
  await sweep(known);
  if (context.level === 'critical') {
    const marked = new Set(known.map(({ root }) => root));
    const missing = Object.keys(context.config.projects).filter((root) => !marked.has(root));
    if (missing.length)
      context.log('info', 'gc_marks_missing', 'critical sweep leaves unmarked checkout outputs alone', {
        roots: missing.length,
      });
    return;
  }
  if (!context.act || !(await time('measureMs', () => context.stillShort()))) return;
  if (!context.force && (await time('measureMs', () => context.remeasure())).disk !== 'high') return;
  await sweep(await refreshOutputMarks(context.config, context, fields));
}

/** Rung 2: parked devices, oldest first; at high until the level clears, at critical all of them. */
async function parkedRung(context: RungContext): Promise<void> {
  const ledger = deviceSweepIsScoped(context.operation?.env) ? readCreatedDevices() : null;
  const parked = [
    ...readParked('ios').map((record) => ({
      platform: 'ios' as const,
      id: record.udid,
      name: record.name,
      at: record.parkedAt,
    })),
    ...readParked('android').map((record) => ({
      platform: 'android' as const,
      id: record.name,
      name: record.name,
      at: record.parkedAt,
    })),
  ].toSorted((a, b) => String(a.at).localeCompare(String(b.at)));
  for (const device of parked) {
    await actionBoundary(context);
    if (!onShort(context, deviceDataDirs(context.sims, device.platform, device.id))) continue;
    if (context.level === 'high' && !(await context.stillShort())) return;
    if (ledger && !ledger[device.platform].has(device.id)) {
      recordAction(
        context,
        {
          rung: 2,
          kind: 'delete-parked-device',
          target: device.id,
          outcome: 'kept',
          bytes: 0,
          detail: SCOPED_PARKED_KEEP,
        },
        context.why,
      );
      continue;
    }
    await run(
      context,
      {
        kind: 'would-delete-parked-device',
        target: device.id,
        bytes: 0,
        reason: `parked device ${device.name}, parked ${device.at}`,
      },
      { bytes: () => deviceBytes(context, device.platform, device.id) },
    );
  }
}

function rootCache(name: string, dir: string, entriesDepth: number): CacheDescriptor {
  return { name, dir, prune: 'entries', entriesDepth, note: '' };
}

/** Evicts unprotected entries, least recently written first, until `evictBytes` are gone. */
async function trim(
  context: RungContext,
  cache: CacheDescriptor,
  evictBytes: number,
  recentDays: number,
): Promise<{ outcome: DaemonLadderAction['outcome']; bytes: number; detail: string }> {
  if (!context.act && (!context.measure || !Number.isFinite(evictBytes)))
    return {
      outcome: 'would',
      bytes: context.measure ? ((await measuredDirectorySizeAsync(cache.dir, { timeoutMs: SIZE_TIMEOUT_MS })) ?? 0) : 0,
      detail: wouldDetail(context),
    };
  const protect = await cacheEntryProtectionFor(context.config, context.operation);
  context.stop?.throwIfAborted();
  const signal = context.stop ?? context.operation?.signal;
  const [before] = context.act && context.level === 'critical' ? await readVolumeSpaceAsync([cache.dir], signal) : [];
  const result = await pruneCache(cache, {
    olderThanDays: recentDays,
    dryRun: !context.act,
    byMtime: true,
    protect,
    evictBytes,
    // @ref LLP 0001#pressure-acts-without-waiting-for-measurement-or-load -- at critical no entry is sized
    entrySizes: Number.isFinite(evictBytes) ? 'bounded' : 'none',
    ...(signal ? { signal } : {}),
  });
  if (context.act && context.level === 'critical')
    result.bytes = result.removed ? await cacheBytesFreed(cache.dir, before, signal) : 0;
  if (result.skipped) return { outcome: 'kept', bytes: 0, detail: result.skipped };
  const kept = result.protectedEntries ? `; ${result.protectedEntries} protected entries kept` : '';
  if (result.failed)
    return { outcome: 'failed', bytes: result.bytes, detail: `${result.failed} entries failed${kept}` };
  return result.removed
    ? {
        outcome: context.act ? 'done' : 'would',
        bytes: result.bytes,
        detail: context.act ? `${result.removed} entries${kept}` : wouldDetail(context),
      }
    : { outcome: 'kept', bytes: 0, detail: `no unprotected entry to evict${kept}` };
}

function unsizedDetail(dir: string): string {
  const failure = lastSizeFailure(dir);
  return `its size walk ${failure ? describeSizeFailure(failure) : 'failed'}, so it was left alone`;
}

const CARGO_TRIM_RETRY_MS = 10 * 60_000;
const CARGO_TRIM_NET_FILL_MB = 256;

async function shortFreeMb(context: RungContext): Promise<number> {
  if (context.headroom) return context.headroom.lastFreeMb ?? Infinity;
  const disk = await measureDisk(context.config, context.operation?.signal);
  const short = disk.filter(
    (volume) => !context.short || (volume.device !== undefined && context.short.has(volume.device)),
  );
  return Math.min(...short.map((volume) => volume.freeMb));
}

async function cargoTargetsStep(context: RungContext): Promise<void> {
  // @ref LLP 0001#pressure-acts-without-waiting-for-measurement-or-load -- the trim needs no size scan or load gate
  if ((context.force && context.level === 'critical') || context.stop?.aborted) return;
  const operation =
    context.operation && context.stop
      ? { ...context.operation, signal: AbortSignal.any([context.operation.signal, context.stop]) }
      : context.operation;
  const pressureSignal = operation?.signal ?? context.stop;
  const deadlineStopped = (error: unknown) =>
    !isClaimUnavailable(error) && context.stop?.aborted && !context.operation?.signal.aborted;
  if (!(await context.stillShort())) return;
  const now = Date.now();
  const last = lastRanAt(context, 'cargo high');
  const high = context.level === 'high';
  const freeMb = high ? await shortFreeMb(context) : Infinity;
  const before = lastRanAt(context, 'cargo high free mb');
  // @ref LLP 0001#pressure-acts-without-waiting-for-measurement-or-load -- high waits 10 minutes unless the volume filled
  if (
    !context.force &&
    high &&
    last !== undefined &&
    last <= now &&
    now - last < CARGO_TRIM_RETRY_MS &&
    (context.target !== undefined || before === undefined || freeMb > before - CARGO_TRIM_NET_FILL_MB)
  )
    return;
  const protectedRoot = context.protectedRoot ? (canonicalOrNull(context.protectedRoot) ?? '') : '';
  const isProtected = (target: string, workspace: string | null) =>
    protectedRoot !== '' && (workspace === protectedRoot || target.startsWith(`${protectedRoot}${sep}`));
  const sweep = async () => {
    let plan;
    try {
      plan = await planCargoTargetsAtPressure({
        settings: context.settings,
        recordKeeps: context.act,
        pinned: maintenancePinnedReader(operation),
        now,
        signal: pressureSignal,
        ...(context.force ? { level: context.level } : {}),
        ...(operation ? { operation } : {}),
        skip: (target, workspace) =>
          isProtected(target, canonicalOrNull(workspace))
            ? 'the command that started this pass runs in it'
            : !onShort(context, [target]),
        ...(context.volume === undefined
          ? {}
          : {
              diskLevel: async (dir: string, signal?: AbortSignal) => {
                const measured = await measuredDiskLevel(dir, signal);
                return measured === 'normal' ? context.level : measured;
              },
            }),
      });
    } catch (error) {
      if (deadlineStopped(error)) return;
      throw error;
    }
    for (const action of plan.actions) {
      if (context.act) await context.between?.();
      if (context.stop?.aborted) return;
      operation?.signal.throwIfAborted();
      const workspace = action.workspace ? canonicalOrNull(action.workspace) : null;
      if (isProtected(action.target, workspace)) {
        if (context.act) keepCargoTarget(action, 'the command that started this pass runs in it');
        continue;
      }
      if (!onShort(context, [action.target])) continue;
      if (!(await context.stillShort())) return;
      if (workspace && (await maintenancePinnedReader(operation)(workspace))) {
        if (context.act) keepCargoTarget(action, 'pinned by maintenance.keep');
        continue;
      }
      // @ref LLP 0001#the-ladder-runs-by-yield -- a larger target's trim may already have cleared this one's volume
      if (context.volume === undefined && context.short !== null) {
        const level = await measuredDiskLevel(action.target, pressureSignal);
        if (level === 'normal') continue;
        if (context.between && !context.force) action.level = level === 'critical' ? 3 : 2;
      }
      try {
        await run({ ...context, operation }, action);
      } catch (error) {
        if (deadlineStopped(error)) return;
        throw error;
      }
    }
  };
  if (!context.force) await sweep();
  if (
    context.act &&
    !context.stop?.aborted &&
    context.level === 'high' &&
    (await context.stillShort()) &&
    (context.force || (await context.remeasure()).disk === 'high')
  ) {
    try {
      await refreshCargoHolderMarks(context.config, { ...context, operation }, async () =>
        pressureSignal?.throwIfAborted(),
      );
    } catch (error) {
      if (deadlineStopped(error)) return;
      throw error;
    }
    if (!context.stop?.aborted) await sweep();
  }
  if (!high) return;
  ranAt(context, 'cargo high', now);
  ranAt(context, 'cargo high free mb', Number.isFinite(freeMb) ? Math.max(0, Math.floor(freeMb)) : 0);
}

/**
 * Rung 3: the shared caches, then the Cargo trims, which a failure of the caches does not stop.
 */
async function cachesRung(context: RungContext): Promise<void> {
  try {
    await sharedCachesStep(context);
  } catch (error) {
    if (!isClaimUnavailable(error) && !context.operation?.signal.aborted) await cargoTargetsStep(context);
    throw error;
  }
  await cargoTargetsStep(context);
}

const usable = (read: () => string): string[] => ifStorage(() => [read()]) ?? [];

/**
 * Rung 3's shared caches: at high, each trimmed least recently used first to half its cap (the compilation cache,
 * which can only be emptied whole, emptied once over half its cap); at critical, the Metro cache and the compilation
 * cache emptied, the build cache trimmed to its protected entries, the fingerprint index and memo emptied, and every
 * other registered cache emptied whole except those `emptyRegisteredCaches` keeps.
 */
async function sharedCachesStep(context: RungContext): Promise<void> {
  const critical = context.level === 'critical';
  const recentDays = critical ? 0 : context.settings.protectRecentHours / 24;
  const leftovers = leftoverNoindexCaches();
  const entries = [
    ...usable(buildCacheRoot).map((dir) => ({
      cache: rootCache('Build cache', dir, 2),
      capGb: context.settings.buildCacheMaxGb,
    })),
    ...[
      ...usable(metroCacheRoot),
      ...leftovers.filter((each) => each.category === 'metro-cache').map((each) => each.dir),
    ].map((dir) => ({ cache: rootCache('Metro transform caches', dir, 3), capGb: context.settings.metroCacheMaxGb })),
  ];
  for (const { cache, capGb } of entries) {
    await actionBoundary(context);
    if (!existsSync(cache.dir) || !onShort(context, [cache.dir]) || !(await context.stillShort())) continue;
    let evict = Infinity;
    if (!critical) {
      if (capGb === 0) continue;
      const bytes = await measuredDirectorySizeAsync(cache.dir, { timeoutMs: SIZE_TIMEOUT_MS });
      const target = (capGb * GIB) / 2;
      if (bytes === null) {
        recordAction(
          context,
          {
            rung: 3,
            kind: 'trim-cache',
            target: cache.dir,
            outcome: 'kept',
            bytes: 0,
            detail: unsizedDetail(cache.dir),
          },
          context.why,
        );
        continue;
      }
      if (bytes <= target) continue;
      evict = bytes - target;
    }
    const result = await trim(context, cache, evict, recentDays);
    recordAction(
      context,
      { rung: 3, kind: critical ? 'empty-cache' : 'trim-cache', target: cache.dir, ...result },
      critical
        ? `${context.why}; ${cache.name === 'Build cache' ? 'trimmed to the entries a workspace, parked device or build still uses' : 'emptied except what a running dev server uses'}`
        : `${context.why}; trimmed to half of its ${capGb} GB cap`,
    );
  }
  const compilations = [
    ...usable(sharedCompilationCache),
    ...leftovers.filter((each) => each.category === 'compilation-cache').map((each) => each.dir),
  ];
  for (const compilation of compilations) {
    await actionBoundary(context);
    if (existsSync(compilation) && onShort(context, [compilation]) && (await context.stillShort())) {
      const capGb = context.settings.swiftCompilationCacheMaxGb;
      const bytes = critical
        ? 0
        : capGb > 0
          ? await measuredDirectorySizeAsync(compilation, { timeoutMs: SIZE_TIMEOUT_MS })
          : 0;
      if (bytes === null)
        recordAction(
          context,
          {
            rung: 3,
            kind: 'empty-cache',
            target: compilation,
            outcome: 'kept',
            bytes: 0,
            detail: unsizedDetail(compilation),
          },
          context.why,
        );
      else if (critical || (capGb > 0 && bytes > (capGb * GIB) / 2)) {
        const blocked = cacheBlocked(
          { name: 'Swift compilation cache', dir: compilation, category: 'compilation-cache' },
          await discoverCachesAsync(),
        );
        if (blocked)
          recordAction(
            context,
            { rung: 3, kind: 'empty-cache', target: compilation, outcome: 'kept', bytes: 0, detail: blocked },
            context.why,
          );
        else {
          await run(context, {
            kind: 'would-empty-cache',
            target: compilation,
            dir: compilation,
            bytes,
            reason: 'it can only be emptied whole',
          });
        }
      }
    }
  }
  if (critical) await emptyRegisteredCaches(context, [...entries.map((entry) => entry.cache.dir), ...compilations]);
  for (const [directory, lock] of [
    [fingerprintIndexDir(), fingerprintIndexLock()],
    [join(configDir(), 'fingerprint-memo'), join(configDir(), 'fingerprint-memo.lock')],
  ] as const) {
    await actionBoundary(context);
    if (!critical || !existsSync(directory) || !onShort(context, [directory]) || !(await context.stillShort()))
      continue;
    let bytes = 0;
    if (context.act) {
      const signal = context.stop ?? context.operation?.signal;
      const [before] = await readVolumeSpaceAsync([directory], signal);
      withDirLock(lock, () => rmSync(directory, { recursive: true, force: true }));
      bytes = await cacheBytesFreed(directory, before, signal);
    } else if (context.measure) {
      bytes = (await measuredDirectorySizeAsync(directory, { timeoutMs: SIZE_TIMEOUT_MS })) ?? 0;
    }
    recordAction(
      context,
      {
        rung: 3,
        kind: 'empty-cache',
        target: directory,
        outcome: context.act ? 'done' : 'would',
        bytes,
        detail: 'the next build fingerprints its tree in full',
      },
      context.why,
    );
  }
}

/**
 * At critical, every other shared cache Stim registered emptied whole, as its own action: ccache, the macOS artifact
 * cache and the React Native and Android caches. A report-only cache, one outside a scoped home, one Stim does not own
 * and one inside a workspace stay; an atomic cache a build holds is kept when it runs.
 */
async function emptyRegisteredCaches(context: RungContext, handled: readonly string[]): Promise<void> {
  const roots = handled.map(canonicalOrNull).filter((root): root is string => root !== null);
  const inside = (dir: string) => {
    const path = canonicalOrNull(dir);
    return (
      path !== null &&
      roots.some((root) => path === root || path.startsWith(`${root}${sep}`) || root.startsWith(`${path}${sep}`))
    );
  };
  const caches = planCacheEmptying(
    (await discoverCachesAsync(context.operation?.env, context.operation?.cwd)).filter(
      (cache) => !inside(cache.dir) && !isInsideWorkspaces(cache.dir) && onShort(context, [cache.dir]),
    ),
    true,
    context.operation?.env,
  );
  for (const cache of caches) {
    await actionBoundary(context);
    if (!onShort(context, [cache.dir])) continue;
    if (!(await context.stillShort())) return;
    if (!cache.willEmpty) {
      if (cache.prune !== 'report-only')
        recordAction(
          context,
          {
            rung: 3,
            kind: 'empty-cache',
            target: cache.dir,
            outcome: 'kept',
            bytes: 0,
            detail: cache.emptySkipped ?? 'kept',
          },
          context.why,
        );
      continue;
    }
    await run(
      context,
      {
        kind: 'would-empty-cache',
        target: cache.dir,
        dir: cache.dir,
        bytes: 0,
        reason: `${cache.name}, emptied whole at critical`,
      },
      { bytes: async () => (await measuredDirectorySizeAsync(cache.dir, { timeoutMs: SIZE_TIMEOUT_MS })) ?? 0 },
    );
  }
}

/** Rung 4: the dormant stage now, longest-idle first: at high for workspaces idle 10 minutes, at critical every idle one. */
async function dormantRung(context: RungContext): Promise<void> {
  if (dormantAfterMs(context.config) <= 0) return;
  const idleMs = context.level === 'critical' ? PRESSURE_IDLE_MS : DORMANT_HIGH_IDLE_MS;
  for (const candidate of await dormantCandidates(context.config, context, idleMs)) {
    await actionBoundary(context);
    const project = context.act && context.between ? loadConfig()?.projects[candidate.path] : candidate.project;
    if (!project) continue;
    const devices: string[][] = [[workspaceDir(candidate.path)]];
    for (const { platforms } of projectDeviceSlots(project)) {
      if (platforms.ios?.owned && platforms.ios.deviceUdid)
        devices.push(deviceDataDirs(context.sims, 'ios', platforms.ios.deviceUdid));
      if (platforms.android?.owned && platforms.android.avdName)
        devices.push(deviceDataDirs(context.sims, 'android', platforms.android.avdName));
    }
    if (!devices.some((dirs) => onShort(context, dirs))) continue;
    if (!(await context.stillShort())) return;
    await run(
      { ...context, why: `${context.why}; idle ${Math.floor(candidate.idleMs / MINUTE_MS)} minutes` },
      dormantAction(
        candidate.path,
        context.act && context.between && !context.force && (await context.remeasure()).disk !== 'critical'
          ? DORMANT_HIGH_IDLE_MS
          : idleMs,
        context.why,
      ),
      { bytes: () => workspaceDeviceBytes(context, project) },
    );
  }
  await actionBoundary(context);
  await idleAvdDataStep(context);
}

/** Rung 4's last step: the user data of owned emulators not booted for `maintenance.olderThanDays`, oldest first. */
async function idleAvdDataStep(context: RungContext): Promise<void> {
  // @ref LLP 0013#wipe-owned-emulators-unused-for-days -- the AVD's own last boot, whatever its workspace records
  if (context.settings.olderThanDays <= 0) return;
  const booted = new Set(context.devices.filter((device) => device.kind === 'android').map((device) => device.id));
  const config = loadConfig() ?? context.config;
  for (const avd of idleOwnedAvds(config, context.settings.olderThanDays * DAY_MS, booted)) {
    await actionBoundary(context);
    if (!onShort(context, [avd.directory])) continue;
    if (!(await context.stillShort())) return;
    if (await maintenancePinnedReader(context.operation)(avd.project)) continue;
    const action = {
      rung: 4,
      kind: 'wipe-device-data',
      target: avd.avdName,
      workspace: avd.project,
    };
    const why = `${context.why}; not booted for ${Math.floor((Date.now() - avd.lastBootAt) / DAY_MS)} days`;
    if (!context.act) {
      recordAction(
        context,
        {
          ...action,
          outcome: 'would',
          bytes: context.measure ? await pathsBytes(avd.paths) : 0,
          detail: wouldDetail(context),
        },
        why,
      );
      continue;
    }
    const before = await pathsBytes(avd.paths);
    const result = await wipeIdleAvd(avd, context.operation);
    const after = result.status === 'kept' ? before : await pathsBytes(avd.paths);
    recordAction(
      context,
      { ...action, outcome: result.status, bytes: Math.max(0, before - after), detail: result.detail },
      why,
    );
  }
}

function canonicalOrNull(path: string): string | null {
  try {
    return canonicalPath(path);
  } catch {
    return null;
  }
}

/**
 * Rung 6 now: idle Gradle and Kotlin daemons, an unused watchman over its threshold, and for disk the unpinned Gradle versions, TMPDIR leftovers,
 * the worktree trash and unused simulator runtimes, including those simctl records no use of. At normal the daily sweep runs the same plan.
 */
async function sweepRung(context: RungContext, causes: readonly Cause[]): Promise<void> {
  const dormantMs = dormantAfterMs(context.config, context.operation?.env);
  const pressureIdleDays =
    dormantMs > 0 ? buildOutputStalenessMs(context.level, context.settings.olderThanDays || 3) / 86_400_000 : 0;
  const rests = (await context.restsCleanups?.()) ?? false;
  const plan = await timedStep(
    context.log,
    'plan_rung6',
    () =>
      planRung6(context.settings, {
        disk: causes.includes('disk'),
        memory: causes.includes('memory'),
        everyGradleVersion: context.level === 'critical',
        critical: context.level === 'critical',
        pressureIdleDays,
        rests,
        operation: context.operation,
      }),
    { signal: context.operation?.signal, items: (planned) => planned?.actions.length },
  );
  const runtimes = causes.includes('disk')
    ? await timedStep(
        context.log,
        'plan_runtimes',
        () => planRuntimes(context.operation, { pressure: context.level === 'critical' ? 3 : 2 }),
        { signal: context.operation?.signal, items: (planned) => planned?.actions.length },
      )
    : null;
  for (const action of [...plan.actions, ...(runtimes?.actions ?? [])]) {
    await actionBoundary(context);
    const memory = action.kind === 'would-stop-gradle-daemons' || action.kind === 'would-stop-watchman';
    if (!memory && !onShort(context, [action.dir ?? action.target])) continue;
    if (!(await context.stillShort())) return;
    await run(context, action);
  }
}

/** Rung 8, at critical only: every device recording not being written, and the logs, recordings and agent actions of every archive. */
async function historyRung(context: RungContext): Promise<void> {
  if (context.level !== 'critical') return;
  const critical = context.force && !context.force.measured ? null : await shortDevices(context, 'critical');
  if (!onShortVolume([configDir()], critical)) return;
  const history = await timedStep(context.log, 'plan_history', () => planHistory(context.operation), {
    signal: context.operation?.signal,
    items: (planned) => planned?.length,
  });
  for (const action of history) {
    await actionBoundary(context, 'critical');
    if (context.act && context.between && !onShort(context, [configDir()])) return;
    if (!(await context.stillShort())) return;
    await run(context, action);
  }
}

/** Why a pass leaves the tool cache `target` of `bytes` alone: a clean in the last day failed or freed nothing. */
function restingCache(target: string, bytes: number | null): string | null {
  const rest = readCleanupRests()[target];
  if (!rest || (bytes !== null && typeof rest.mark === 'number' && bytes - rest.mark >= REST_GROWTH_BYTES)) return null;
  return `cleaning it failed or freed nothing ${Math.round((Date.now() - rest.at) / MINUTE_MS)} minutes ago; Stim tries again after a day or once it grows by ${formatBytes(REST_GROWTH_BYTES)}`;
}

/** Runs one rung 9 plan when its volume is among `short`, and records the outcome with its size before and after. */
async function cleanOnShortVolume(
  context: RungContext,
  plan: ToolCachePlan,
  short: ReadonlySet<number> | null,
  level: 'high' | 'critical',
): Promise<void> {
  const target = `${plan.cache.label} (${plan.cache.where ?? plan.cache.folder ?? plan.cache.paths.join(', ')})`;
  // @ref LLP 0003#only-on-the-short-volume -- a full external disk must not empty another volume
  const keep = !onShortVolume(plan.cache.paths, short)
    ? `its volume is not under the ${level} level`
    : !plan.kept && context.act && (await context.restsCleanups?.())
      ? restingCache(target, plan.bytes)
      : null;
  const result = keep
    ? { outcome: 'kept' as const, before: plan.bytes, after: plan.bytes, detail: keep }
    : await cleanToolCache(plan, context.act, context.operation);
  const freed =
    result.before !== null && result.after !== null
      ? Math.max(0, result.before - result.after)
      : result.outcome === 'would'
        ? (result.before ?? 0)
        : 0;
  if (result.outcome === 'failed' || (result.outcome === 'done' && result.before !== null && result.after !== null))
    recordCleanupRest(target, result.outcome === 'done' && freed > 0 ? undefined : result.after);
  recordAction(
    context,
    {
      rung: 9,
      kind: 'clean-tool-cache',
      target,
      outcome: result.outcome,
      bytes: result.outcome === 'kept' ? 0 : freed,
      detail:
        result.outcome === 'kept' && result.before !== null
          ? `${formatBytes(result.before)} kept: ${result.detail}`
          : result.detail,
    },
    context.why,
  );
}

/**
 * Rung 9 at high and critical: the Node versions, rustup toolchains and Android NDKs no known project uses, each
 * removed while its volume is still short, until the level clears. The stim-daemon runs it at most hourly.
 */
async function toolchainsStep(context: RungContext): Promise<void> {
  // @ref LLP 0003#toolchains-no-known-project-uses -- at high, once nothing cheaper is left
  const last = lastRanAt(context, 'toolchains');
  if (!context.force && last !== undefined && Date.now() - last < UNOWNED_EVERY_MS) return;
  const high = context.force && !context.force.measured ? null : await shortDevices(context, 'high');
  if (high?.size === 0) return;
  if (!context.force) ranAt(context, 'toolchains', Date.now());
  for (const plan of await surveyToolchains(context.operation)) {
    await actionBoundary(context);
    if (!(await context.stillShort())) return;
    await cleanOnShortVolume(context, plan, context.act && context.between ? context.short : high, 'high');
  }
}

/**
 * Rung 9: the toolchains no known project uses, then the caches of tools Stim does not own and unused Android system
 * images (filtered by pressure-scaled staleness: high 3d, critical 1d), at high and critical when their volume is
 * short; Exact's cache is reported at critical. Never from a home STIM_HOME scopes, since those caches are
 * machine-wide. The stim-daemon runs each level's cache sweep at most hourly on its own clock so a high run does not
 * block an immediate critical escalation.
 */
async function unownedRung(context: RungContext): Promise<void> {
  if (isScopedHome(context.operation?.env ?? process.env)) return;
  await toolchainsStep(context);
  if (context.level === 'normal') return;
  const targetLevel: 'high' | 'critical' = context.level;
  const clockSlot: ClockKey = targetLevel === 'critical' ? 'unowned' : 'unowned high';
  const last = lastRanAt(context, clockSlot);
  if (!context.force && last !== undefined && Date.now() - last < UNOWNED_EVERY_MS) return;
  const short = context.force && !context.force.measured ? null : await shortDevices(context, targetLevel);
  if (short?.size === 0) return;
  if (!context.force) ranAt(context, clockSlot, Date.now());
  for (const plan of await surveyToolCaches(context.operation)) {
    await actionBoundary(context, targetLevel);
    if (targetLevel === 'high' && !(await context.stillShort())) return;
    await cleanOnShortVolume(context, plan, context.act && context.between ? context.short : short, targetLevel);
  }
  await actionBoundary(context, targetLevel);
  if (targetLevel === 'high' && !(await context.stillShort())) return;
  const env = context.operation?.env ?? process.env;
  const inventory = await collectInventory(context.config, [], env, context.operation).catch(() => null);
  for (const plan of inventory ? await surveySystemImages(inventory, context.operation, { level: targetLevel }) : []) {
    await actionBoundary(context, targetLevel);
    if (targetLevel === 'high' && !(await context.stillShort())) return;
    await cleanOnShortVolume(context, plan, context.act && context.between ? context.short : short, targetLevel);
  }
  if (targetLevel !== 'critical') return;
  await actionBoundary(context, 'critical');
  const reported = reportedCaches(env, Object.keys(context.config.projects));
  for (const entry of reported) {
    const bytes = await reportedBytes(entry.path, context.operation?.signal);
    recordAction(
      context,
      {
        rung: 9,
        kind: 'report-tool-cache',
        target: `${entry.label} (${entry.path})`,
        outcome: 'kept',
        bytes: 0,
        detail: `${bytes === null ? 'size unknown' : formatBytes(bytes)}; Stim only reports it${entry.note ? `; clear it ${entry.note} with` : ''}: ${entry.command}`,
      },
      context.why,
    );
  }
}

/** The device ids of the volumes Stim uses whose free disk is under `level`, measured now, per device. */
async function shortDevices(
  context: Pick<LadderInput, 'config' | 'operation'>,
  level: 'high' | 'critical',
): Promise<Set<number>> {
  const { thresholds } = diskThresholds(context.config, context.operation?.env);
  return shortVolumeDevices(await measureDisk(context.config, context.operation?.signal), thresholds, level);
}

async function criticalDependenciesRung(context: RungContext, _causes: Cause[], tally?: StepTally): Promise<void> {
  if (context.level === 'normal') return;
  const targetLevel: 'high' | 'critical' = context.level;
  const { act, config, operation, protectedRoot = '' } = context;
  const afterMs = dormantAfterMs(config, operation?.env);
  if (afterMs <= 0) return;
  const setting = 'disk.criticalDependencyMinGb';
  const { value, error: settingError } = machineNumber(setting, config, operation?.env ?? process.env);
  const minGb = value ?? Number(settingDefinition(setting)?.default);
  if (settingError) context.log('warn', 'pressure_settings_invalid', `${settingError} Using ${minGb} GiB.`);
  const minBytes = minGb * GIB;
  const onShortPath = (path: string) => onShort(context, [path]);
  const forced = context.force && !context.force.measured;
  const stillShortAtLevel = async () => {
    if (!(await context.stillShort())) return false;
    context.short = forced ? null : await shortDevices(context, targetLevel);
    return context.short === null || context.short.size > 0;
  };
  const between = async () => {
    if (act) await context.between?.();
    context.stop?.throwIfAborted();
    operation?.signal.throwIfAborted();
  };
  if (!(await stillShortAtLevel())) return;
  const pressureIdleMs = linkedDependencyStalenessMs(targetLevel, afterMs);
  const { time } = partTimes(tally);
  const { take, problem } = await time('planMs', () =>
    planCriticalDependencies(context, afterMs, minBytes, onShortPath, between, {
      idleMs: pressureIdleMs,
      refresh: act,
    }),
  );
  const dormantTrees = new Set<string>();
  const reads = discoveredReads(operation?.signal);
  const dormantByPath = new Map<string, boolean>();
  const isDormant = async (path: string): Promise<boolean> => {
    const key = canonicalOrNull(path) ?? path;
    const cached = dormantByPath.get(key);
    if (cached !== undefined) return cached;
    const verdict = !('kept' in (await sourceCheckoutIdle(path, afterMs, 'idle.dormantDays', { operation, reads })));
    dormantByPath.set(key, verdict);
    return verdict;
  };
  for (const { candidate, idleMs } of take) {
    if (idleMs < afterMs) continue;
    await between();
    let dormant = true;
    for (const key of new Set([candidate.worktree, ...candidate.keys.filter((entry) => getProject(entry))])) {
      if (!(await isDormant(key))) {
        dormant = false;
        break;
      }
    }
    if (dormant) dormantTrees.add(candidate.path);
  }
  const ordered = take.toSorted(
    (a, b) =>
      Number(!dormantTrees.has(a.candidate.path)) - Number(!dormantTrees.has(b.candidate.path)) ||
      b.privateBytes - a.privateBytes,
  );
  const worktrees = act && ordered.length ? await artifactWorktreesFor(operation, between) : [];
  for (const { candidate, workspace, privateBytes, idleMs } of ordered) {
    await between();
    if (!(await stillShortAtLevel())) return;
    const target = candidate.path;
    if (!onShortPath(target)) continue;
    const dormant = dormantTrees.has(target);
    const tierIdleMs = dormant ? afterMs : pressureIdleMs;
    const tierSetting = dormant ? 'idle.dormantDays' : undefined;
    const reason = dormant
      ? `${context.why}; dormant for idle.dormantDays; ${formatBytes(privateBytes)} private`
      : `${context.why}; idle ${Math.floor(idleMs / MINUTE_MS)} minutes, not yet dormant; ${formatBytes(privateBytes)} private`;
    let result: { status: DaemonLadderAction['outcome']; bytes: number; detail: string; restorable?: boolean } = {
      status: 'would',
      bytes: privateBytes,
      detail: 'estimated from measured private bytes',
    };
    if (act) {
      try {
        result = await clearArtifact(
          { kind: 'would-delete-dependencies', target, workspace, bytes: 0, reason },
          'dependencies',
          {
            windowMs: 0,
            protectedRoot,
            pinned: maintenancePinnedReader(operation),
            operation,
            worktrees,
            criticalDependency: true,
            recheck: async (keys, worktree) => {
              const saved = await problem({ ...candidate, keys: [...keys], worktree }, true);
              if (saved) return saved;
              for (const key of keys) {
                const why = await notIdleReason(key, tierIdleMs, {
                  operation,
                  full: true,
                  ...(tierSetting ? { setting: tierSetting } : {}),
                });
                if (why) return `${key} is no longer idle: ${why}`;
              }
              const directory = await regenerableDirProblem(worktree, target, operation?.signal);
              if (directory) return directory;
              if (((await freshDependencyPrivateBytes(target, operation?.signal)) ?? 0) <= minBytes)
                return 'its measured private size no longer qualifies';
              return (await stillShortAtLevel()) && onShortPath(target)
                ? null
                : `its volume is not under the ${targetLevel} level`;
            },
          },
        );
      } catch (error) {
        if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
        operation?.signal.throwIfAborted();
        result = { status: 'failed', bytes: 0, detail: error instanceof Error ? error.message : String(error) };
      }
    }
    recordAction(
      context,
      {
        rung: 10,
        kind: 'delete-dependencies',
        target,
        workspace,
        outcome: result.status,
        bytes: result.bytes,
        ...(result.status === 'would' && readDiskUsagePartial(target) ? { partial: true } : {}),
        detail: result.detail,
        ...(result.status === 'done'
          ? { restore: result.restorable === false ? 'the project install (network)' : 'stim worktree warm' }
          : {}),
      },
      reason,
    );
  }
  await time('sourceMs', () => criticalSourceDependencies(context, minBytes, onShortPath, between, stillShortAtLevel));
}

/** Rung 10's last tier: the trees of idle source checkouts, one checkout at a time, largest first. */
async function criticalSourceDependencies(
  context: RungContext,
  minBytes: number,
  onShortPath: (path: string) => boolean,
  between: () => Promise<void>,
  stillShortAtLevel: () => Promise<boolean>,
): Promise<void> {
  const { act, config, operation, protectedRoot = '' } = context;
  const sourceMs = sourceDormantAfterMs(config, operation?.env);
  if (sourceMs <= 0 || !(await stillShortAtLevel())) return;
  const idleMs = sourceDependencyStalenessMs(context.level, sourceMs);
  const groups = new Map<string, Awaited<ReturnType<typeof planCriticalSourceDependencies>>>();
  for (const entry of await planCriticalSourceDependencies(context, idleMs, minBytes, onShortPath, between)) {
    const checkout = entry.dependency.candidate.worktree;
    groups.set(checkout, [...(groups.get(checkout) ?? []), entry]);
  }
  const worktrees = act && groups.size ? await artifactWorktreesFor(operation, between) : [];
  for (const group of groups.values()) {
    await between();
    if (!(await stillShortAtLevel())) return;
    const trees = group.filter(({ dependency }) => onShortPath(dependency.candidate.path));
    if (!trees.length) continue;
    const results = act
      ? await clearSourceDependencies(
          trees.map(({ dependency }) => dependency),
          idleMs,
          protectedRoot,
          worktrees,
          operation,
        )
      : trees.map(({ privateBytes }) => ({
          status: 'would' as const,
          bytes: privateBytes,
          detail: 'estimated from measured private bytes',
        }));
    trees.forEach(({ dependency, privateBytes }, index) => {
      const result = results[index] ?? { status: 'kept' as const, bytes: 0, detail: 'it was not processed' };
      recordAction(
        context,
        {
          rung: 10,
          kind: 'delete-dependencies',
          target: dependency.candidate.path,
          workspace: dependency.workspace,
          outcome: result.status,
          bytes: result.bytes,
          detail: result.detail,
          ...(result.status === 'done' ? { restore: SOURCE_RESTORE } : {}),
        },
        `${context.why}; main checkout idle ${Math.floor(idleMs / MINUTE_MS)} minutes; ${formatBytes(privateBytes)} private`,
      );
    });
  }
}

const RUNG_ACTS: Record<Rung, (context: RungContext, causes: Cause[], tally?: StepTally) => Promise<void>> = {
  0: bootedParkedRung,
  1: idleOutputsRung,
  2: parkedRung,
  3: cachesRung,
  4: dormantRung,
  6: sweepRung,
  8: historyRung,
  9: unownedRung,
  10: criticalDependenciesRung,
};

/**
 * The pressure ladder after the activity pass, whose idle stage at 2 minutes under memory pressure is rung 1: the rungs
 * in the order `rungsFrom` gives while the level stays above normal, each measuring again before it acts and running
 * only for the causes it relieves (a memory level runs the Gradle daemons of rung 6; the devices of rung 1 are the
 * activity pass's). Each rung skips every workspace with a blocker and takes the longest-idle first. Returns the
 * actions and the last measurement.
 */
export async function runLadder(
  input: LadderInput,
  pressure: DaemonPressure,
): Promise<{ actions: DaemonLadderAction[]; pressure: DaemonPressure }> {
  const actions: DaemonLadderAction[] = [];
  const settings = resolveMaintenanceSettings(input.config);
  const { force } = input;
  if (input.act) forgetGitReads(input.operation);
  const runRung = async (rung: Rung, context: RungContext, causes: Cause[]) => {
    const before = actions.length;
    try {
      await timedStep(input.log, 'rung', (tally) => RUNG_ACTS[rung](context, causes, tally), {
        signal: input.operation?.signal,
        fields: { rung, pressureLevel: context.level },
        items: () => actions.length - before,
      });
    } catch (error) {
      if (isClaimUnavailable(error)) throw error;
      input.operation?.signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      input.log('warn', 'pressure_rung_failed', `rung ${rung} failed: ${message}`);
      actions.push({
        rung,
        kind: 'rung',
        target: `rung ${rung}`,
        outcome: 'failed',
        bytes: 0,
        detail: message,
      });
    }
  };
  if (force) {
    for (const { rung } of rungsFrom(input.fromRung).filter((entry) => entry.rung <= (input.lastRung ?? LAST_RUNG))) {
      const context: RungContext = {
        ...input,
        rung,
        level: force.level,
        pressure,
        settings,
        actions,
        stillShort: async () => true,
        why: force.why,
        short: force.measured ? await shortDevices(input, 'high') : null,
      };
      await runRung(rung, context, ['disk', 'memory']);
    }
    return { actions, pressure };
  }
  if (pressure.level === 'normal' && !input.target) return { actions, pressure };
  let current = pressure;
  let freedSinceMeasured = false;
  let ranBelowCritical = false;
  let restarted = false;
  const rungs = rungsFrom(input.fromRung).filter(
    (entry) =>
      entry.rung <= (input.lastRung ?? LAST_RUNG) &&
      // @ref LLP 0001#predictive-disk-cleanup -- a forecast runs no dormant stage
      !(input.target && entry.rung === 4),
  );
  for (let index = 0; index < rungs.length; index++) {
    const entry = rungs[index];
    if (!entry) break;
    const { rung, relieves: rungRelieves } = entry;
    const relieves = input.only ? rungRelieves.filter((cause) => cause === input.only) : rungRelieves;
    if (!relieves.length) continue;
    current = await input.remeasure();
    freedSinceMeasured = false;
    if (input.target && current.level !== 'normal') break;
    const available = input.target?.available();
    if (input.target && (available === null || available === undefined || available >= input.target.freeMb)) break;
    const decision = input.target
      ? { level: 'high' as const, causes: ['disk' as const] }
      : rungDecision(current, relieves);
    if (decision === 'stop') break;
    // @ref LLP 0001#the-ladder-runs-by-yield -- a rise to critical mid-pass restarts the pass once
    const relievesDisk = relieves.includes('disk');
    if (!input.target && !restarted && ranBelowCritical && relievesDisk && current.disk === 'critical') {
      restarted = true;
      index = -1;
      continue;
    }
    if (decision === 'skip') continue;
    if (relievesDisk && current.disk !== 'critical') ranBelowCritical = true;
    let rose = false;
    const stillShort = async () => {
      current = await input.remeasure();
      // @ref LLP 0001#the-ladder-runs-by-yield -- rung 9 finishes, since its hourly clocks already moved
      rose =
        rung !== 9 &&
        !input.target &&
        !restarted &&
        relievesDisk &&
        decision.level === 'high' &&
        current.disk === 'critical';
      if (rose) return false;
      if (input.target) {
        const currentFreeMb = input.target.available();
        return current.level === 'normal' && currentFreeMb !== null && currentFreeMb < input.target.freeMb;
      }
      return causesOf(current, relieves).length > 0;
    };
    const context: RungContext = {
      ...input,
      rung,
      level: decision.level,
      pressure: current,
      settings,
      actions,
      stillShort,
      why: input.target
        ? `predictive cleanup toward ${(input.target.freeMb / 1024).toFixed(1)} GB free on device ${input.target.device}; measured pressure ${current.level}`
        : `pressure level ${current.level}: ${current.reasons.join('; ')}`,
      // @ref LLP 0001#each-rung-frees-only-the-volumes-under-pressure -- a healthy volume gains nothing
      ...(input.target ? { volume: input.target.device } : {}),
      short: input.target
        ? new Set([input.target.device])
        : input.volume === undefined
          ? await shortDevices(input, 'high')
          : new Set([input.volume]),
    };
    const before = actions.length;
    await runRung(rung, context, decision.causes);
    if (actions.slice(before).some((action) => action.outcome === 'done')) freedSinceMeasured = true;
    if (rose) {
      restarted = true;
      index = -1;
    }
  }
  if (freedSinceMeasured) current = await input.remeasure();
  return { actions, pressure: current };
}
