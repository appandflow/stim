import type { StimContext } from '@stim-cli/core';
import {
  readDaemonSnapshot,
  type DaemonPressure,
  type MaintenanceAction,
  type PressureLevel,
  storageStatus,
} from '@stim-cli/core/state';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { loadConfig } from '../../workspace/config.ts';
import { measureDisk, measureMemory } from '../../daemon/measure.ts';
import { classifyPressure, diskThresholds } from '../../daemon/pressure.ts';
import type { FreeDiskChange } from '../../daemon/free-disk.ts';
import { previewIdleStage, runDormantReduction, runForcedLadder } from '../../daemon/passes.ts';
import { discoveredKeepReason, dormantAfterMs } from '../../daemon/stages.ts';
import { buildOutputStalenessMs } from '../../policy/staleness.ts';
import { PRESSURE_IDLE_MS } from '../../daemon/idle.ts';
import { discoveredReads } from '../../workspace/discovered-reads.ts';
import { deviceSweepIsScoped } from '../../commands/gc/devices.ts';
import { executeAction, trimCache, type ActContext, type ActionOutcome } from './act.ts';
import { fromLadder, fromOutcome } from './ladder-run.ts';
import { measureCargoTargets, measuredDiskLevel, planCargoTargetsAtPressure, keepCargoTarget } from './cargo-target.ts';
import { maintenancePinnedReader } from './protect.ts';
import { measureSizes } from './measure.ts';
import { discoverCachesAsync } from '../../cache/caches.ts';
import { measureOwnedDevices } from './devices.ts';
import { plannedMaintenance } from './preview.ts';
import { executionRank } from './run.ts';
import { resolveMaintenanceSettings } from './settings.ts';
import { existsSync } from 'node:fs';
import { plural } from '../../command-output.ts';
import {
  broadDiscoverRoots,
  discoverCheckouts,
  discoveredOutside,
  type DiscoveredCheckout,
} from '../../workspace/discovery.ts';
import { listedRoots } from '../../commands/gc/worktrees.ts';
import { forgetGitReads } from '../../workspace/git-reads.ts';

/** One thing a maintenance run at a level did, would do, or kept, with what it freed or would free. */
export interface LevelRunAction {
  /** The pressure ladder rung that planned it, or null for the maintenance plan every level runs. */
  rung: number | null;
  kind: string;
  target: string;
  workspace?: string;
  outcome: 'would' | 'done' | 'kept' | 'failed';
  bytes: number;
  /** Set when a size walk timed out, so `bytes` is a lower bound. */
  partial?: true;
  /** Why the run took it, or why it kept it. */
  reason: string;
  detail: string;
  restore?: string;
}

export interface LevelRun {
  /** The level the machine measured; `level` is it unless the caller chose one. */
  pressure: DaemonPressure;
  level: PressureLevel;
  actions: LevelRunAction[];
  /** What the run could not decide or reach, each for a person to look at. */
  blocked: string[];
  /** Checkouts no stim command ran in that this run treats as workspaces, with the actions it took or would take in each. */
  discovered: (DiscoveredCheckout & { actions: LevelRunAction[]; kept?: string })[];
  /** Worktrees discovery reached outside the folders Stim manages, which no run acts on. */
  outside: { path: string; from: string }[];
  /** The largest things Stim keeps on disk and can reclaim, from the sizes the run measured, largest first. */
  usage: { name: string; dir: string; bytes: number }[];
  /** @internal Carries no compatibility: the folders and files of every cache the run discovered and measured. */
  cachePaths: string[];
  /** @internal Carries no compatibility: the folders and files of every cache the run discovered, did not measure, and sweeps by entry. */
  sweptCachePaths: string[];
  /** On an acting `stim gc` pass, each volume's free disk before and after it. */
  freeDisk?: FreeDiskChange[];
}

/** Measures disk and memory once and classifies them as the daemon would. */
export async function measureLevel(operation?: StimContext): Promise<DaemonPressure> {
  const config = loadConfig();
  const { thresholds } = diskThresholds(config, operation?.env);
  const [disk, memory] = await Promise.all([
    measureDisk(config, operation?.signal),
    measureMemory(operation?.signal, operation),
  ]);
  return classifyPressure({
    disk,
    memory,
    thresholds,
    previousWarningSince: readDaemonSnapshot()?.pressure?.memoryWarningSince ?? null,
    now: Date.now(),
  });
}

function discoveredIdleMs(level: PressureLevel, measured: boolean, env: NodeJS.ProcessEnv): number {
  if (level === 'normal') return dormantAfterMs(loadConfig(), env);
  return measured ? buildOutputStalenessMs(level) : PRESSURE_IDLE_MS;
}

const NO_PHASE = (_label: string, _text: string): void => {};

const broadRootsBlocked = (env: NodeJS.ProcessEnv): string[] =>
  broadDiscoverRoots(loadConfig(), env).map(
    (root) =>
      `maintenance.managedFolders entry ${root} is too broad (the home folder, a folder holding it or /), so nothing is discovered there`,
  );

/** The idle stage the next daemon tick runs at normal pressure, which a dry run at normal lists as kept; empty otherwise. */
async function idleStagePreview(
  level: PressureLevel,
  act: boolean,
  onPhase: (label: string, text: string) => void,
  operation: StimContext | undefined,
): Promise<LevelRunAction[]> {
  if (act || level !== 'normal') return [];
  onPhase('idle', 'previewing the idle stage of the next daemon pass');
  // @ref LLP 0001#stim-gc-deletes-by-default -- a dry run previews the idle stage the next daemon pass runs
  return (await previewIdleStage(operation)).map((action) =>
    Object.assign(
      fromLadder(action),
      action.outcome === 'would'
        ? {
            rung: null,
            outcome: 'kept' as const,
            reason: 'no activity for idle.minutes',
            detail: `the next daemon tick stops it and keeps its build outputs, not stim gc: ${action.detail}`,
          }
        : { rung: null, reason: 'idle stage preview' },
    ),
  );
}

/**
 * What the dry run reports for `action`: a trim selects its entries as the acting run would, so it reads `kept` with
 * the acting run's reason. An age sweep that would remove entries keeps its planned bytes, because a cap trim or the
 * pressure ladder may already count those entries.
 */
async function previewOutcome(action: MaintenanceAction, context: ActContext): Promise<ActionOutcome> {
  if (action.kind !== 'would-trim-cache')
    return { status: 'done', bytes: action.bytes, detail: 'stim gc would do this' };
  const outcome = await trimCache(action, context, true);
  return outcome.status === 'done' && action.olderThanDays !== undefined
    ? { ...outcome, bytes: action.bytes }
    : outcome;
}

/**
 * One maintenance run at `level`, the measured one by default: at every level the plan of automatic maintenance (cap
 * trims, the age sweep with unused simulator runtimes, the prune of stale records and the finished-worktree check) and
 * the dormant reduction of workspaces idle `idle.dormantDays`, then above normal the pressure ladder forced to that
 * level, every rung to its end. Without `act` it plans and measures and deletes nothing.
 * `onAction` sees each action once it is decided, `onLevel` the level once it is known, and `onPhase` each phase as it
 * starts, as a label and a line of text.
 */
export async function runMaintenanceAtLevel({
  level: chosen,
  act,
  operation,
  onAction,
  onLevel,
  onPhase: phaseOf,
  walkUnknown,
  between,
}: {
  level?: PressureLevel;
  act: boolean;
  operation?: StimContext;
  onAction?: (action: LevelRunAction) => void;
  onLevel?: (level: PressureLevel) => void;
  onPhase?: (label: string, text: string) => void;
  walkUnknown?: false;
  between?: () => Promise<void>;
}): Promise<LevelRun> {
  const env = operation?.env ?? process.env;
  const onPhase = phaseOf ?? NO_PHASE;
  onPhase('level', 'measuring disk and memory pressure');
  const pressure = await measureLevel(operation);
  const level = chosen ?? pressure.level;
  onLevel?.(level);
  onPhase('level', `running at ${level}`);
  const settings = resolveMaintenanceSettings(loadConfig(), env);
  const actions: LevelRunAction[] = [];
  const blocked: string[] = [];
  const take = (action: LevelRunAction) => {
    actions.push(action);
    if (action.outcome === 'done' || action.outcome === 'failed') forgetGitReads(operation);
    onAction?.(action);
  };
  onPhase('discover', 'finding checkouts under the managed folders');
  const found = await discoverCheckouts(loadConfig(), listedRoots(), operation);
  blocked.push(...broadRootsBlocked(env));
  const outside = await discoveredOutside(loadConfig(), listedRoots(), operation);
  const now = Date.now();
  if (act && level !== 'normal') {
    let early: Awaited<ReturnType<typeof planCargoTargetsAtPressure>> = { actions: [], blocked: [], skips: [] };
    try {
      early = await planCargoTargetsAtPressure({
        settings,
        recordKeeps: act,
        pinned: maintenancePinnedReader(operation),
        now,
        signal: operation?.signal,
        ...(operation ? { operation } : {}),
        ...(chosen ? { level: chosen } : {}),
      });
    } catch (error) {
      if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
      operation?.signal.throwIfAborted();
      blocked.push(`Cargo target trim could not be planned: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const action of early.actions) {
      await between?.();
      operation?.signal.throwIfAborted();
      if (between && chosen === undefined) {
        const current = await measuredDiskLevel(action.target, operation?.signal);
        if (current === 'normal') continue;
        action.level = current === 'critical' ? 3 : 2;
      }
      if (between && action.workspace && (await maintenancePinnedReader(operation)(action.workspace))) {
        keepCargoTarget(action, 'pinned by maintenance.keep');
        continue;
      }
      let outcome: ActionOutcome;
      try {
        outcome = await executeAction(action, {
          settings,
          background: false,
          critical: level === 'critical',
          throttleOutputs: false,
          protectedRoot: '',
          ...(operation ? { operation } : {}),
        });
      } catch (error) {
        if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
        operation?.signal.throwIfAborted();
        outcome = { status: 'failed', bytes: 0, detail: error instanceof Error ? error.message : String(error) };
      }
      take(fromOutcome(action, outcome));
    }
  }
  (await idleStagePreview(level, act, onPhase, operation)).forEach(take);
  const measureFailed = (target: string) => blocked.push(`Could not measure ${target}`);
  onPhase('measure', 'measuring caches, build outputs and owned devices');
  const caches = await discoverCachesAsync();
  const sizes = [
    ...(await measureSizes(now, measureFailed, operation, caches)),
    ...(await measureCargoTargets(now, operation, [], { pressure: level })),
    ...(deviceSweepIsScoped(env) ? [] : await measureOwnedDevices(now, measureFailed)),
  ];
  const plan = await plannedMaintenance(sizes, settings, {
    caps: true,
    sweep: true,
    worktrees: settings.removeFinishedWorktrees,
    refresh: act,
    operation,
    ...(act ? { cargoLevel: 'normal' as const } : chosen ? { cargoLevel: chosen } : {}),
  });
  blocked.push(...plan.blocked);
  onPhase('plan', `${plural(plan.actions.length, 'action')} planned`);
  for (const skip of plan.skips)
    take({ rung: null, kind: 'keep', target: skip.target, outcome: 'kept', bytes: 0, reason: '', detail: skip.reason });
  const context = {
    settings,
    background: false,
    critical: level === 'critical',
    throttleOutputs: level === 'normal',
    protectedRoot: '',
    ...(plan.worktreeSweep ? { worktreeSweep: plan.worktreeSweep } : {}),
    ...(operation ? { operation } : {}),
  };
  for (const action of plan.actions.toSorted((a, b) => executionRank(a) - executionRank(b))) {
    operation?.signal.throwIfAborted();
    if (!act) {
      const outcome = await previewOutcome(action, context);
      const row = fromOutcome(action, outcome);
      if (outcome.status === 'done') {
        row.outcome = 'would';
        row.detail = 'stim gc would do this';
      }
      take(row);
      continue;
    }
    if (action.kind === 'would-clear-outputs' || action.kind === 'would-clear-build-dirs') await between?.();
    operation?.signal.throwIfAborted();
    if (
      between &&
      action.kind === 'would-clear-build-dirs' &&
      action.workspace &&
      (await maintenancePinnedReader(operation)(action.workspace))
    )
      continue;
    let outcome: ActionOutcome;
    try {
      outcome = await executeAction(action, context);
    } catch (error) {
      if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
      operation?.signal.throwIfAborted();
      outcome = { status: 'failed', bytes: 0, detail: error instanceof Error ? error.message : String(error) };
    }
    take(fromOutcome(action, outcome));
  }
  onPhase('dormant', 'reducing workspaces idle past their dormant period');
  for (const action of await runDormantReduction({
    act,
    trigger: 'gc',
    ...(act && between ? { between } : {}),
    throttleOutputs: level === 'normal',
    ...(operation ? { operation } : {}),
    protectedRoot: context.protectedRoot,
    ...(walkUnknown === false ? { walkUnknown } : {}),
  }))
    take(fromLadder(action, true));
  if (level !== 'normal') {
    onPhase('ladder', `running the pressure ladder to ${level}`);
    const ladder = await runForcedLadder({
      levels: [level],
      act,
      why: `stim gc at ${level}`,
      trigger: 'gc',
      ...(between ? { between } : {}),
      operation,
      protectedRoot: context.protectedRoot,
      measured: chosen === undefined,
    });
    const once = new Set(['delete-dependencies', 'delete-runtime']);
    const previewed = new Set(
      actions.filter((row) => once.has(row.kind) && row.outcome === 'would').map((row) => row.target),
    );
    const ladderRows = ladder?.levels.flatMap((entry) =>
      entry.actions.filter((row) => !once.has(row.kind) || !previewed.has(row.target)),
    );
    for (const action of ladderRows ?? []) take(fromLadder(action));
  }
  const idleMs = discoveredIdleMs(level, chosen === undefined, env);
  const reads = discoveredReads(operation?.signal);
  const discovered: LevelRun['discovered'] = [];
  const ownerOf = (path: string) =>
    found
      .filter((entry) => path === entry.path || path.startsWith(`${entry.path}/`))
      .toSorted((a, b) => b.path.length - a.path.length)[0]?.path;
  for (const checkout of found) {
    const mine = actions.filter(
      (action) =>
        ownerOf(action.kind === 'delete-build-outputs' ? (action.workspace ?? action.target) : action.target) ===
        checkout.path,
    );
    const taken = mine.some((action) => action.outcome === 'would' || action.outcome === 'done');
    const kept =
      taken || idleMs <= 0 || !existsSync(checkout.path)
        ? null
        : await discoveredKeepReason(checkout.path, idleMs, operation, reads);
    if (kept && /every source entry within|cannot be read/.test(kept))
      blocked.push(
        `Discovered checkout ${checkout.path}: ${kept}, so it is kept this pass and checked again on a later one`,
      );
    discovered.push({ ...checkout, actions: mine, ...(kept ? { kept } : {}) });
  }
  const storage = storageStatus();
  if (storage?.problem)
    blocked.push(`Skipped the storage directory, so nothing in it was counted or deleted: ${storage.problem}`);
  const measuredCaches = caches.filter((cache) => sizes.some((size) => size.dir === cache.dir));
  const sweptCaches = caches.filter((cache) => cache.prune === 'entries' && !measuredCaches.includes(cache));
  const usage = sizes
    .filter((size) => size.bytes > 0)
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, 10)
    .map(({ name, dir, bytes }) => ({ name, dir, bytes }));
  return {
    pressure,
    level,
    actions,
    blocked,
    discovered,
    outside,
    usage,
    cachePaths: [...measuredCaches.map((cache) => cache.dir), ...measuredCaches.flatMap((cache) => cache.files ?? [])],
    sweptCachePaths: [...sweptCaches.map((cache) => cache.dir), ...sweptCaches.flatMap((cache) => cache.files ?? [])],
  };
}
