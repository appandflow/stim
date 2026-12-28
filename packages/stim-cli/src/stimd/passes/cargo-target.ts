import { existsSync } from 'node:fs';
import { lstat, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import type { StimContext } from '@stim-cli/core';
import {
  diskUsageCacheFile,
  loadConfig,
  readGcMark,
  readDiskUsage,
  readDiskUsagePartial,
  type GcMark,
  type GcMarkCandidate,
  type MaintenanceAction,
  type MaintenanceSize,
  type PressureLevel,
} from '@stim-cli/core/state';
import { refreshMeasure, unchangedSince } from '../../disk-usage.ts';
import { projectOutputMembers } from '../../integrations/project-outputs.ts';
import { RESERVE_RELEASED } from '../../disk-reserve.ts';
import { measureDisk } from '../../daemon/measure.ts';
import { diskPressure, diskThresholds } from '../../daemon/pressure.ts';
import { measuredDirectorySizeAsync } from '../../fs-util.ts';
import { canonicalPath, realpathAsync } from '../../commands/gc/paths.ts';
import { listedRoots } from '../../commands/gc/worktrees.ts';
import { discoverCheckouts } from '../../workspace/discovery.ts';
import { cargoTargetDirsAsync, cargoTargetProblem, regenerableDirProblem } from '../../workspace/regenerable-dirs.ts';
import { appRoots, artifactCheckoutsAsync } from './artifacts.ts';
import { readVolumeSpaceAsync } from './budget.ts';
import {
  admitCargoTarget,
  cargoProfileDirs,
  staleCargoTargetPaths,
  trimCargoTarget,
} from '../../workspace/cargo-target.ts';
import type { ActionOutcome } from './act.ts';
import type { FirstFreeObserver } from '../../daemon/pacer.ts';
import type { MaintenancePlan } from './plan.ts';
import { outputMarks, outputMark, keepMarkCandidate } from '../../daemon/marks.ts';
import { answered } from '../../workspace/bounded-read.ts';
import { resolveMaintenanceSettings, type MaintenanceSettings } from './settings.ts';

const GIB = 1024 ** 3;
const CARGO_TARGET_SIZE = 'Cargo target';
const SIZE_TIMEOUT_MS = 120_000;
const MAX_DISCOVERED_TARGETS = 6;

export interface CargoTargetCandidate {
  root: string;
  dir: string;
  identity: string;
  discovered: boolean;
  measuredAt: number | null;
}

/** Orders targets that were never measured, such as all of them after a restart, differently each hour, so the same few do not repeat. */
function tieBreak(dir: string, now: number): number {
  let hash = Math.floor(now / 3_600_000);
  for (const char of dir) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  return hash;
}

/**
 * The `target/` directories one size scan walks: each directory once (a registered one wins over a discovered one),
 * every registered one, and of the discovered ones the `limit` least recently measured (never measured first), so
 * successive scans rotate through all of them; the rest are returned as `unlisted` so the plan can say so.
 */
export function selectCargoTargets(
  candidates: readonly CargoTargetCandidate[],
  limit: number = MAX_DISCOVERED_TARGETS,
  now: number = Date.now(),
): { measured: CargoTargetCandidate[]; unlisted: CargoTargetCandidate[] } {
  const byDir = new Map<string, CargoTargetCandidate>();
  for (const candidate of candidates) {
    const seen = byDir.get(candidate.identity);
    if (!seen || (seen.discovered && !candidate.discovered)) byDir.set(candidate.identity, candidate);
  }
  const all = [...byDir.values()];
  const discovered = all
    .filter((entry) => entry.discovered)
    .toSorted(
      (a, b) =>
        (a.measuredAt ?? -Infinity) - (b.measuredAt ?? -Infinity) ||
        tieBreak(a.dir, now) - tieBreak(b.dir, now) ||
        a.dir.localeCompare(b.dir),
    );
  return {
    measured: [...all.filter((entry) => !entry.discovered), ...discovered.slice(0, limit)],
    unlisted: discovered.slice(limit),
  };
}

interface ScanState {
  unmeasured: Map<string, string>;
  refused: Map<string, { workspace: string; reason: string }>;
  unlisted: string[];
}

/**
 * What the last size scan found besides sizes. A `target/` it could not measure is no size entry: nothing is known of
 * its size, so the plan only trims its stale profiles and reports it as needing a person.
 */
let scan: ScanState = { unmeasured: new Map(), refused: new Map(), unlisted: [] };

const lastMeasured = new Map<string, number>();

const kept = (detail: string): ActionOutcome => ({ status: 'kept', bytes: 0, detail });

async function cargoTargetCandidates(
  registered: readonly string[],
  operation?: StimContext,
): Promise<CargoTargetCandidate[]> {
  const signal = operation?.signal ?? new AbortController().signal;
  const found: CargoTargetCandidate[] = [];
  const add = async (base: string, discovered: boolean) => {
    const root = canonicalPath(base);
    let targets: string[];
    try {
      targets = await cargoTargetDirsAsync(root, signal);
    } catch {
      signal.throwIfAborted();
      return;
    }
    for (const path of targets) {
      try {
        await lstat(path);
        // Windows 8.3 aliases need native realpath. If it fails, keep the path for the existing ownership checks.
        const identity = process.platform === 'win32' ? await realpath(path).catch(() => path) : path;
        found.push({
          root,
          dir: path,
          identity,
          discovered,
          measuredAt: lastMeasured.get(path) ?? null,
        });
      } catch {}
    }
  };
  for (const root of registered) await add(root, false);
  const checkouts = await artifactCheckoutsAsync(signal, operation);
  const discovered = new Set(
    (await discoverCheckouts(loadConfig(), listedRoots(), operation)).map(({ path }) => canonicalPath(path)),
  );
  for (const checkout of checkouts)
    for (const base of appRoots(checkout, 'build')) await add(base, discovered.has(canonicalPath(checkout.path)));
  return found;
}

/**
 * One walk of each Cargo `target/` the trims manage (`cargoTargetDirsAsync`) in a registered workspace or an in-scope
 * discovered checkout, and only of directories that exist and that git ignores whole; none when the cap is 0. A walk
 * that times out leaves no size and is planned from the scan state.
 */
export async function measureCargoTargets(
  now: number,
  operation?: StimContext,
  recorded: readonly MaintenanceSize[] = [],
  {
    lowPriority = false,
    between,
    pressure = 'normal',
  }: {
    lowPriority?: boolean;
    /** Runs before each walk: a unit boundary of the stim-daemon's disk owner. */
    between?: () => Promise<void>;
    /** Under high or critical pressure, lift the 6-per-scan cap on discovered targets. */
    pressure?: PressureLevel;
  } = {},
): Promise<MaintenanceSize[]> {
  const sizes: MaintenanceSize[] = [];
  for (const size of recorded)
    if (size.name === CARGO_TARGET_SIZE && !lastMeasured.has(size.dir)) lastMeasured.set(size.dir, size.measuredAt);
  scan = { unmeasured: new Map(), refused: new Map(), unlisted: [] };
  const cap = Math.floor(resolveMaintenanceSettings().cargoTargetMaxGb * GIB);
  if (cap === 0) return sizes;
  const registered = Object.keys(loadConfig()?.projects ?? {});
  const limit = pressure === 'normal' ? MAX_DISCOVERED_TARGETS : Infinity;
  const { measured, unlisted } = selectCargoTargets(await cargoTargetCandidates(registered, operation), limit, now);
  scan.unlisted = unlisted.map(({ dir }) => dir);
  for (const { root, dir } of measured) {
    lastMeasured.set(dir, now);
    const problem = await regenerableDirProblem(root, dir, operation?.signal, { processes: false });
    if (problem) {
      scan.refused.set(dir, { workspace: root, reason: problem });
      continue;
    }
    await between?.();
    const { measure, partial } = await refreshMeasure(dir, {
      timeoutMs: SIZE_TIMEOUT_MS,
      operation,
      maxAgeMs: 6 * 60 * 60_000,
      valid: (cached) => cached.bytes <= cap && !readDiskUsagePartial(dir) && unchangedSince(dir, cached),
      lowPriority,
      knownToExist: true,
    });
    if (!measure || partial) scan.unmeasured.set(dir, root);
    else
      sizes.push({
        name: CARGO_TARGET_SIZE,
        category: 'other',
        dir,
        bytes: measure.bytes,
        measuredAt: Date.parse(measure.measuredAt),
        workspace: root,
      });
  }
  return sizes;
}

async function bytesOf(
  paths: readonly string[],
  signal?: AbortSignal,
  lowPriority = false,
  throttleIo = false,
): Promise<number> {
  let total = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    total +=
      (await measuredDirectorySizeAsync(path, { timeoutMs: SIZE_TIMEOUT_MS, signal, lowPriority, throttleIo })) ?? 0;
  }
  return total;
}

// @ref LLP 0005#the-size-cap -- at normal the cap trims an idle target/ only
/**
 * What a trim of a Cargo `target/` removes at a disk level: normal covers the overage with stale profiles, then
 * `incremental` data, and only on a target no process or build uses; high and critical remove every stale profile and
 * all `incremental` data whatever the cap, keeping only the paths and profiles in use.
 */
function cargoTrimPolicy(level: PressureLevel): { incremental: 'toNeed' | 'all'; idleOnly: boolean } {
  return { incremental: level === 'normal' ? 'toNeed' : 'all', idleOnly: level === 'normal' };
}

const LEVELS = { normal: undefined, high: 2, critical: 3 } as const;

function profilesOutside(dir: string, gone: readonly string[]): string[] {
  return (cargoProfileDirs(dir) ?? []).filter(
    (profile) => !gone.some((path) => profile === path || profile.startsWith(`${path}/`)),
  );
}

export async function measuredDiskLevel(dir: string, signal?: AbortSignal): Promise<PressureLevel> {
  signal?.throwIfAborted();
  const target = await stat(dir).catch(() => null);
  signal?.throwIfAborted();
  if (!target) return 'normal';
  const config = loadConfig();
  const disk = await measureDisk(config, signal);
  return diskPressure(
    disk.filter((volume) => volume.device === target.dev),
    diskThresholds(config).thresholds,
  ).level;
}

/**
 * One trim per Cargo `target/` that is over `maintenance.cargoTargetMaxGb`, or at high or critical disk level every
 * recognised one. The level is `level` when given (an explicit `stim gc --pressure`, which applies everywhere) and else
 * the disk level of the volume the `target/` is on. Planned bytes are, at normal, the overage or what the steps can
 * free, whichever is less, and at high and critical what they free.
 */
export async function planCargoTargets({
  sizes,
  settings,
  pinned,
  now,
  signal,
  level,
  diskLevel = measuredDiskLevel,
  lowPriority = false,
}: {
  sizes: readonly MaintenanceSize[];
  settings: MaintenanceSettings;
  pinned: (workspace: string) => boolean;
  now: number;
  signal?: AbortSignal;
  level?: PressureLevel;
  diskLevel?: (dir: string, signal?: AbortSignal) => Promise<PressureLevel>;
  lowPriority?: boolean;
}): Promise<MaintenancePlan> {
  const plan: MaintenancePlan = { actions: [], blocked: [], skips: [] };
  const cap = Math.floor(settings.cargoTargetMaxGb * GIB);
  const targets = [
    ...sizes.flatMap((size) =>
      size.name === CARGO_TARGET_SIZE && size.workspace
        ? [{ dir: size.dir, workspace: size.workspace, bytes: size.bytes }]
        : [],
    ),
    ...[...scan.unmeasured].map(([dir, workspace]) => ({ dir, workspace, bytes: null })),
  ];
  for (const [dir, { workspace, reason }] of scan.refused) plan.skips.push({ target: dir, reason, workspace });
  if (scan.unlisted.length)
    plan.blocked.push(
      `${scan.unlisted.length} Cargo target/ of discovered checkouts were not measured this scan (at most ${MAX_DISCOVERED_TARGETS} are per scan, the least recently measured first): ${scan.unlisted.join(', ')}`,
    );
  for (const { dir, workspace, bytes } of targets) {
    signal?.throwIfAborted();
    const tightened = level ?? (await diskLevel(dir, signal));
    const capped = cap > 0 && (bytes === null || bytes > cap);
    if (!capped && tightened === 'normal') continue;
    const policy = cargoTrimPolicy(tightened);
    const overBytes = bytes === null || cap === 0 ? 0 : Math.max(0, bytes - cap);
    const why =
      tightened === 'normal'
        ? bytes === null
          ? `${dir} is too large to measure within ${SIZE_TIMEOUT_MS / 1000}s, so only its stale profiles are trimmed`
          : `${dir} is ${(bytes / GIB).toFixed(1)}G, over the ${settings.cargoTargetMaxGb}G cargo target cap`
        : `disk is at the ${tightened} level for ${dir}${bytes === null ? ', which is too large to measure' : ` (${(bytes / GIB).toFixed(1)}G)`}`;
    if (pinned(workspace)) {
      plan.skips.push({ target: dir, reason: 'pinned by maintenance.keep', workspace });
      continue;
    }
    if (bytes === null) plan.blocked.push(why);
    const stale = await staleCargoTargetPaths(dir, await projectOutputMembers(), now, undefined, signal);
    if ('refusal' in stale) {
      plan.skips.push({ target: dir, reason: stale.refusal, workspace });
      continue;
    }
    const gone = stale.paths.map((path) => join(dir, path));
    const throttleIo = !level && tightened === 'normal';
    let freeable = await bytesOf(gone, signal, lowPriority, throttleIo);
    if (policy.incremental === 'all' || freeable < overBytes) {
      freeable += await bytesOf(
        profilesOutside(dir, gone)
          .map((profile) => join(profile, 'incremental'))
          .filter(existsSync),
        signal,
        lowPriority,
        throttleIo,
      );
    }
    if (freeable === 0) {
      if (bytes !== null && tightened === 'normal')
        plan.blocked.push(`${why}; every profile was used in the last day and none has anything idle to remove`);
      continue;
    }
    const steps = `trims the profiles unused for a day, then the incremental caches${tightened === 'normal' ? ', while nothing uses the target' : ' (all of them)'}`;
    plan.actions.push({
      kind: 'would-clear-build-dirs',
      target: dir,
      workspace,
      bytes: tightened === 'normal' ? Math.min(overBytes, freeable) : freeable,
      overBytes,
      ...(LEVELS[tightened] ? { level: LEVELS[tightened] } : {}),
      ...(bytes === null ? { olderThanDays: 1 } : {}),
      reason: `${why}; ${steps}`,
    });
  }
  return plan;
}

const pressureMarks = new WeakMap<MaintenanceAction, { mark: GcMark; candidate: GcMarkCandidate }>();
const triedAt = new Map<string, number>();

function recordedBytes(dir: string): number | null {
  // @ref LLP 0001#pressure-acts-without-waiting-for-measurement-or-load -- ranking reads saved sizes only
  const recorded = readDiskUsage(dir);
  return recorded && Date.parse(recorded.measuredAt) > (triedAt.get(dir) ?? -Infinity) ? recorded.bytes : null;
}

export function keepCargoTarget(action: MaintenanceAction, reason: string): void {
  const saved = pressureMarks.get(action);
  if (saved) keepMarkCandidate(saved.mark, saved.candidate, reason);
}

async function markedTargetCurrent(
  mark: GcMark,
  candidate: GcMarkCandidate,
  operation?: StimContext,
  reauthorize = false,
): Promise<boolean> {
  const config = loadConfig();
  if (!config || candidate.kind !== 'cargo-target' || !candidate.path.startsWith(`${mark.root}${sep}`)) return false;
  const current = readGcMark(mark.root);
  if (current?.markedAt !== mark.markedAt) return false;
  const base = dirname(candidate.path);
  const parent = dirname(base);
  const standard = base === mark.root || parent === join(mark.root, 'apps') || parent === join(mark.root, 'packages');
  if (!standard && ![...Object.keys(config.projects), ...listedRoots()].some((root) => canonicalPath(root) === base))
    return false;
  try {
    for (const [path, device] of [
      [mark.root, mark.device],
      [candidate.path, candidate.device],
    ] as const) {
      if ((await answered(path, () => realpathAsync(path), 3_000, operation?.signal)) !== path) return false;
      if ((await answered(path, () => stat(path), 3_000, operation?.signal)).dev !== device) return false;
    }
    if (!reauthorize) return true;
    const allowed = await outputMark(config, mark.root, operation);
    return Boolean(allowed?.candidates.some((entry) => entry.kind === 'cargo-target' && entry.path === candidate.path));
  } catch (error) {
    if (isClaimUnavailable(error) && 'reportCleanup' in error) throw error;
    operation?.signal.throwIfAborted();
    return false;
  }
}

export async function planCargoTargetsAtPressure({
  settings,
  pinned,
  now,
  signal,
  operation,
  level,
  recordKeeps = false,
  diskLevel = measuredDiskLevel,
  skip,
}: {
  settings: MaintenanceSettings;
  pinned: (workspace: string) => boolean | Promise<boolean>;
  now: number;
  signal?: AbortSignal;
  operation?: StimContext;
  level?: PressureLevel;
  recordKeeps?: boolean;
  diskLevel?: (dir: string, signal?: AbortSignal) => Promise<PressureLevel>;
  /**
   * Whether the caller would leave the target `dir` of `workspace` anyway, checked before its use is dated, which may load
   * a project plugin: a reason keeps it, true leaves it out silently.
   */
  skip?: (dir: string, workspace: string) => string | boolean;
}): Promise<MaintenancePlan> {
  const plan: MaintenancePlan = { actions: [], blocked: [], skips: [] };
  if (settings.cargoTargetMaxGb === 0) return plan;
  const config = loadConfig();
  const candidates = config ? await outputMarks(config, operation) : [];
  const seen = new Set<string>();
  for (const mark of candidates)
    for (const candidate of mark.candidates) {
      if (candidate.kind !== 'cargo-target' || seen.has(candidate.path)) continue;
      seen.add(candidate.path);
      const dir = candidate.path;
      const workspace = dirname(dir);
      const refuse = (reason: string) => {
        plan.skips.push({ target: dir, workspace, reason });
        if (recordKeeps) {
          signal?.throwIfAborted();
          keepMarkCandidate(mark, candidate, reason);
        }
      };
      if (!(await markedTargetCurrent(mark, candidate, operation))) {
        refuse('its saved Cargo target or current checkout scope changed');
        continue;
      }
      signal?.throwIfAborted();
      const tightened = level ?? (await diskLevel(dir, signal));
      if (tightened === 'normal') continue;
      const problem = await regenerableDirProblem(workspace, dir, signal, { processes: false });
      if (problem) {
        refuse(problem);
        continue;
      }
      if (await pinned(workspace)) {
        refuse('pinned by maintenance.keep');
        continue;
      }
      // @ref LLP 0023#project-plugin-output-members -- a target the caller skips is never dated, so no plugin loads for it
      const skipped = skip?.(dir, workspace) ?? false;
      if (skipped !== false) {
        if (skipped !== true) refuse(skipped);
        continue;
      }
      const stale = await staleCargoTargetPaths(dir, await projectOutputMembers(), now, undefined, signal);
      if ('refusal' in stale) {
        refuse(stale.refusal);
        continue;
      }
      const gone = stale.paths.map((path) => join(dir, path));
      const worth =
        gone.length > 0 || profilesOutside(dir, gone).some((profile) => existsSync(join(profile, 'incremental')));
      if (!worth) continue;
      const action: MaintenanceAction = {
        kind: 'would-clear-build-dirs',
        target: dir,
        workspace,
        bytes: 0,
        overBytes: 0,
        ...(LEVELS[tightened] ? { level: LEVELS[tightened] } : {}),
        olderThanDays: 1,
        reason: `disk is at the ${tightened} level for ${dir}; trims the profiles unused for a day, then the incremental caches (all of them)`,
      };
      pressureMarks.set(action, { mark, candidate });
      plan.actions.push(action);
    }
  plan.actions = plan.actions
    .map((action) => ({
      action,
      bytes: recordedBytes(action.target),
      keep: Boolean(pressureMarks.get(action)?.candidate.keep),
    }))
    .toSorted((a, b) => Number(a.keep) - Number(b.keep) || (b.bytes ?? -1) - (a.bytes ?? -1))
    .map(({ action }) => action);
  return plan;
}

async function managed(root: string, operation?: StimContext): Promise<boolean> {
  const canonical = canonicalPath(root);
  if (listedRoots().some((listed) => canonicalPath(listed) === canonical)) return true;
  const checkouts = await artifactCheckoutsAsync(operation?.signal ?? new AbortController().signal, operation);
  return checkouts.some((entry) => appRoots(entry, 'build').some((base) => canonicalPath(base) === canonical));
}

async function targetVolume(target: string, signal?: AbortSignal): Promise<{ freeMb: number; device: number } | null> {
  const [volume] = await readVolumeSpaceAsync([target], signal);
  return volume?.device !== undefined && Number.isFinite(volume.freeMb)
    ? { freeMb: volume.freeMb, device: volume.device }
    : null;
}

export async function trimCargoTargetAction(
  action: MaintenanceAction,
  operation?: StimContext,
  lowPriority = false,
  stop?: AbortSignal,
  protectedRoot = '',
  firstFree?: FirstFreeObserver,
): Promise<ActionOutcome> {
  const saved = pressureMarks.get(action);
  if (saved) triedAt.set(action.target, Date.now());
  const refuse = (detail: string): ActionOutcome => {
    operation?.signal.throwIfAborted();
    if (!stop?.aborted) keepCargoTarget(action, detail);
    return kept(detail);
  };
  if (action.level !== undefined && action.bytes === 0 && action.overBytes === 0 && !saved)
    return refuse('its pressure mark proof is no longer available');
  if (
    saved &&
    protectedRoot &&
    (action.workspace === protectedRoot || action.target.startsWith(`${protectedRoot}${sep}`))
  )
    return refuse('the command that started this pass runs in it');
  const root = action.workspace;
  const unrecognised = await cargoTargetProblem(action.target, operation?.signal);
  if (!root || unrecognised) return refuse(unrecognised ?? 'its checkout is unknown');
  const admitted = await admitCargoTarget(action.target);
  if ('kept' in admitted) return refuse(admitted.kept);
  if (
    saved
      ? !(await markedTargetCurrent(saved.mark, saved.candidate, operation, true))
      : !(await managed(root, operation))
  )
    return refuse('its checkout is no longer in a workspace or discovery scope');
  const problem = await regenerableDirProblem(root, action.target, operation?.signal, { processes: false });
  if (problem) return refuse(problem);
  const measure = action.level === undefined;
  const before = measure ? null : await targetVolume(action.target, operation?.signal);
  const result = await trimCargoTarget(action.target, {
    admitted,
    needBytes: action.olderThanDays === undefined ? (action.overBytes ?? action.bytes) : 0,
    ...cargoTrimPolicy(action.level === 3 ? 'critical' : action.level === 2 ? 'high' : 'normal'),
    lowPriority,
    signal: operation?.signal,
    measure,
    ...(stop ? { stop } : {}),
  });
  if (!measure) {
    const after = before ? await targetVolume(action.target, operation?.signal) : null;
    const freed = after && after.device === before?.device ? after.freeMb - (before?.freeMb ?? 0) : 0;
    result.bytes = result.removed.length && freed > 0 ? Math.round(freed * 1024 * 1024) : 0;
    if (result.removed.length && freed > 0 && after && firstFree?.pending(after.device))
      firstFree.observed(after.device, Date.now());
  }
  if (result.removed.length) await rm(diskUsageCacheFile(action.target), { force: true }).catch(() => {});
  const detail = `${result.removed.length ? `removed ${result.removed.join(', ')}` : 'removed nothing'}${result.kept.length ? `; kept ${result.kept.join('; ')}` : ''}${result.reserveReleased ? `; ${RESERVE_RELEASED}` : ''}`;
  return result.removed.length
    ? { status: 'done', bytes: result.bytes, ...(result.partial ? { partial: result.partial } : {}), detail }
    : result.kept.length
      ? refuse(detail)
      : kept(detail);
}
