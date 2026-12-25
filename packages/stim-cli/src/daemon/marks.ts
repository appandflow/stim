import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { realpathAsync } from '../commands/gc/paths.ts';
import { readFile, readdir, stat } from 'node:fs/promises';
import {
  GC_MARK_VERSION,
  gcMarkFile,
  gcLogDir,
  parseGcMark,
  isJsonObject,
  readDiskUsage,
  readGcMark,
  type GcMark,
  type GcMarkCandidate,
  checkStorage,
  ifStorage,
  storedOutputsRoot,
} from '@stim-cli/core/state';
import { metroCacheRoot, type StimContext } from '@stim-cli/core';
import { writeCacheFile } from '../cache-file.ts';
import { answered, Unanswered } from '../workspace/bounded-read.ts';
import type { Config } from '../workspace/config.ts';
import { idleOutputs } from './idle.ts';
import { dormantAfterMs, readCheckout, type CheckoutReading, type DeviceReading } from './stages.ts';
import { discoverCheckouts, targetedCheckouts, type DiscoveredCheckout } from '../workspace/discovery.ts';
import { cargoTargetDirsAsync, nestedSwiftBuild, outputListWrittenAt } from '../workspace/regenerable-dirs.ts';
import { appRoots, artifactCheckoutsAsync, type ArtifactWorktree } from '../stimd/passes/artifacts.ts';
import { discoveredCargoCandidates, discoveredCargoHolders, registeredCargoHolders } from './cargo-marks.ts';
import { listedRoots } from '../commands/gc/worktrees.ts';
import { listWorkspaceDirs } from '../commands/gc/workspaces.ts';

export interface CargoMarkScope {
  roots: readonly string[];
  via: readonly string[];
}

export interface HolderMarkScope extends CargoMarkScope {
  root: string;
  device: number;
  markedAt: string;
}

/** The mark writer of one walk, which resolves the folders in the storage directory once for every checkout it marks. */
export function markWriter(
  config: Config,
  signal?: AbortSignal,
  dueOnly = false,
  cargoRoots?: ReadonlyMap<string, CargoMarkScope>,
): (reading: CheckoutReading) => Promise<void> {
  const shared = checkStorage().then(() => ({
    metroCache: ifStorage(metroCacheRoot),
    storedRoot: ifStorage(storedOutputsRoot),
  }));
  return async (reading) => {
    const roots = await shared;
    const expiresAt = Date.now() + 3_000;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Unanswered('mark read deadline')), 3_000);
    const readingSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    try {
      await writeMark(config, reading, readingSignal, roots, expiresAt, dueOnly, cargoRoots?.get(reading.path));
    } finally {
      clearTimeout(timer);
    }
  };
}

// @ref LLP 0001#the-lane-marks-what-each-checkout-could-free -- rung 1's outputs without its in-use reads, sized from the cache
/**
 * Writes the mark of one checkout the lane's walk read: the outputs rung 1 lists there and its Cargo `target/`, before
 * the in-use reads, sized from the disk-usage cache. A `dirtyAt` after the walk began reading the checkout stays.
 */
async function writeMark(
  config: Config,
  reading: CheckoutReading,
  signal: AbortSignal | undefined,
  roots: { metroCache: string | null; storedRoot: string | null },
  expiresAt: number,
  dueOnly: boolean,
  cargoScope?: CargoMarkScope,
): Promise<void> {
  const root = await answered(reading.path, () => realpathAsync(reading.path), 3_000, signal);
  if (dueOnly) {
    const saved = readGcMark(root);
    // @ref LLP 0002#build-outputs-a-repository-declares -- a list written after the mark names folders the mark lacks
    const stale = saved && ((await outputListWrittenAt(root, signal)) ?? 0) > Date.parse(saved.markedAt);
    if (!stale && !markDue(saved, reading.at, dormantAfterMs(config))) return;
  }
  // Node's synchronous filesystem checks inside idleOutputs cannot be interrupted by this deadline.
  const { paths, targets, unread } = await idleOutputs(reading.path, config, undefined, {
    signal,
    inUse: false,
    wholeCheckout: true,
    ...roots,
  });
  if (unread) throw unread;
  if (Date.now() >= expiresAt) throw new Unanswered('mark read deadline');
  const swiftBuilds = new Set<string>();
  for (const base of cargoScope?.roots ?? appRoots({ path: root, keys: [] }, 'build')) {
    const swiftBuild = await nestedSwiftBuild(root, base, signal);
    if (swiftBuild && !Object.hasOwn(config.projects, base)) swiftBuilds.add(swiftBuild);
    for (const target of await cargoTargetDirsAsync(base, signal)) {
      if (!paths.includes(target)) paths.push(target);
      if (!targets.includes(target)) targets.push(target);
    }
  }
  const device = (await answered(root, () => stat(root), 3_000, signal)).dev;
  signal?.throwIfAborted();
  const markedAt = new Date(reading.at).toISOString();
  const candidates: GcMarkCandidate[] = [];
  for (const path of [...paths, ...swiftBuilds]) {
    const size = readDiskUsage(path);
    const candidate: GcMarkCandidate = {
      kind: targets.includes(path) ? 'cargo-target' : swiftBuilds.has(path) ? 'swiftpm-build' : 'outputs',
      path,
      device: (await answered(path, () => stat(path), 3_000, signal)).dev,
      bytes: size?.bytes ?? null,
      measuredAt: size?.measuredAt ?? null,
    };
    if (reading.kept !== null) candidate.keep = { reason: reading.kept, at: markedAt };
    candidates.push(candidate);
  }
  const previous = readGcMark(root);
  const dirtyAt = previous?.dirtyAt;
  const retainDirty =
    dirtyAt &&
    (Date.parse(dirtyAt) > reading.at ||
      (previous?.dependencies && Date.parse(dirtyAt) > Date.parse(previous.dependencies.markedAt)) ||
      (previous?.worktree && Date.parse(dirtyAt) > Date.parse(previous.worktree.markedAt)));
  const cargoVia = cargoScope?.via ?? previous?.cargoVia;
  const mark: GcMark = {
    ...previous,
    v: GC_MARK_VERSION,
    root,
    device,
    markedAt,
    lastActivityAt: reading.lastActivityAt === null ? null : new Date(reading.lastActivityAt).toISOString(),
    candidates: candidates.filter(({ kind }) => kind !== 'swiftpm-build'),
    swiftBuilds: swiftBuilds.size ? candidates.filter(({ kind }) => kind === 'swiftpm-build') : undefined,
    ...(cargoVia?.length ? { cargoVia: [...cargoVia] } : {}),
  };
  if (!retainDirty) delete mark.dirtyAt;
  if (!cargoVia?.length) delete mark.cargoVia;
  if (previous && previous.device !== device) {
    delete mark.dependencies;
    delete mark.worktree;
  }
  signal?.throwIfAborted();
  if (Date.now() >= expiresAt) throw new Unanswered('mark read deadline');
  writeCacheFile(gcMarkFile(root), mark);
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export function markInterval(mark: GcMark, now: number, dormantMs: number): number {
  const markedAt = Date.parse(mark.markedAt);
  const activity = Date.parse(mark.lastActivityAt ?? '');
  const age = now - activity;
  const dirty = Date.parse(mark.dirtyAt ?? '') > markedAt;
  return dirty || !Number.isFinite(activity) || age < DAY_MS
    ? 10 * MINUTE_MS
    : dormantMs > 0 && age >= dormantMs
      ? DAY_MS
      : 60 * MINUTE_MS;
}

export function markDue(mark: GcMark | null, now: number, dormantMs: number): boolean {
  if (!mark) return true;
  const markedAt = Date.parse(mark.markedAt);
  return !Number.isFinite(markedAt) || now >= markedAt + markInterval(mark, now, dormantMs);
}

// @ref LLP 0001#the-lane-marks-what-each-checkout-could-free -- saved roots need current targeted discovery authorization
export async function outputMarks(config: Config, operation?: StimContext): Promise<GcMark[]> {
  return (await outputMarkBatch(config, operation)).marks;
}

export async function outputMarkBatch(
  config: Config,
  operation?: StimContext,
  holders?: Map<string, CargoMarkScope>,
): Promise<{ marks: GcMark[]; complete: boolean; listed: boolean }> {
  const dir = join(gcLogDir(), 'marks');
  let files: string[];
  try {
    files = await answered(dir, () => readdir(dir), 3_000, operation?.signal);
  } catch {
    operation?.signal.throwIfAborted();
    return { marks: await authorizedMarks(config, [], operation), complete: false, listed: false };
  }
  const marks: GcMark[] = [];
  let complete = true;
  for (const file of files) {
    const path = join(dir, file);
    try {
      const value: unknown = JSON.parse(await answered(path, () => readFile(path, 'utf8'), 3_000, operation?.signal));
      const root = isJsonObject(value) ? value.root : null;
      const mark = typeof root === 'string' && gcMarkFile(root) === path ? parseGcMark(root, value) : null;
      if (mark) marks.push(mark);
      else complete = false;
    } catch {
      operation?.signal.throwIfAborted();
      complete = false;
    }
  }
  let scopeComplete = true;
  const selected = await authorizedMarks(config, marks, operation, holders, () => {
    scopeComplete = false;
  });
  return {
    marks: selected,
    complete: complete && (selected.length === marks.length || scopeComplete),
    listed: true,
  };
}

/** The allowed candidates of one saved root; a canonical registered root is checked independently of other registrations. */
export async function outputMark(config: Config, root: string, operation?: StimContext): Promise<GcMark | null> {
  const mark = readGcMark(root);
  if (mark && Object.hasOwn(config.projects, root)) {
    const current = await answered(root, () => realpathAsync(root), 3_000, operation?.signal);
    return current === root ? mark : null;
  }
  return mark ? ((await authorizedMarks(config, [mark], operation))[0] ?? null) : null;
}

async function authorizedMarks(
  config: Config,
  marks: GcMark[],
  operation?: StimContext,
  holders?: Map<string, CargoMarkScope>,
  unanswered?: () => void,
): Promise<GcMark[]> {
  const registered = new Set<string>();
  for (const root of Object.keys(config.projects)) {
    try {
      registered.add(await answered(root, () => realpathAsync(root), 3_000, operation?.signal));
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
        registered.add(resolve(root));
      else throw error;
    }
  }
  if (marks.every((mark) => registered.has(mark.root))) return marks;
  const recorded = new Set(
    listWorkspaceDirs().flatMap(({ projectRoot }) =>
      projectRoot && isAbsolute(projectRoot) ? [resolve(projectRoot)] : [],
    ),
  );
  for (const root of recorded)
    if ([...registered].some((key) => key === root || key.startsWith(`${root}${sep}`))) recorded.delete(root);
  const unregistered = marks.filter((mark) => !registered.has(mark.root) && !recorded.has(mark.root));
  if (!unregistered.length) return marks;
  const allowed = new Set(
    (
      await targetedCheckouts(
        config,
        listedRoots(),
        unregistered.map(({ root }) => root),
        operation,
        { unanswered },
      )
    ).map(({ path }) => path),
  );
  // @ref LLP 0001#the-lane-marks-what-each-checkout-could-free -- nested-app holder authority requires a current exact route and Git holder
  const cargoHolders = await registeredCargoHolders(
    config,
    unregistered
      .filter(
        (mark) =>
          !allowed.has(mark.root) &&
          (mark.dependencies !== undefined ||
            mark.worktree !== undefined ||
            mark.candidates.some(({ kind }) => kind === 'cargo-target')),
      )
      .map(({ root }) => root),
    operation,
    unanswered,
  );
  const discoveredHolders = await discoveredCargoHolders(
    config,
    unregistered.filter(
      (mark) =>
        !allowed.has(mark.root) &&
        !cargoHolders.has(mark.root) &&
        mark.candidates.some(({ kind }) => kind === 'cargo-target'),
    ),
    operation,
    unanswered,
  );
  const selected: GcMark[] = [];
  for (const mark of marks) {
    if (registered.has(mark.root) || recorded.has(mark.root) || allowed.has(mark.root)) selected.push(mark);
    else if (cargoHolders.has(mark.root) || discoveredHolders.has(mark.root)) {
      const candidates = cargoHolders.has(mark.root)
        ? mark.candidates.filter(({ kind }) => kind === 'cargo-target')
        : await discoveredCargoCandidates(mark, operation);
      const selectedMark = { ...mark, candidates };
      delete selectedMark.swiftBuilds;
      // @ref LLP 0001#the-lane-marks-what-each-checkout-could-free -- Cargo-only routes authorize neither dependency nor worktree reports
      if (!cargoHolders.has(mark.root)) {
        delete selectedMark.dependencies;
        delete selectedMark.worktree;
      }
      selected.push(selectedMark);
      holders?.set(mark.root, {
        roots: [...new Set([mark.root, ...candidates.map(({ path }) => dirname(path))])],
        via: mark.cargoVia ?? [],
      });
    }
  }
  return selected;
}

export async function refreshOutputMarks(
  config: Config,
  reading: DeviceReading,
  timing?: { refreshDiscoverMs?: number; refreshReadMs?: number; slowestRoot?: string; slowestRootMs?: number },
): Promise<GcMark[]> {
  const discoveryStarted = performance.now();
  let found;
  try {
    found = await discoverCheckouts(config, listedRoots(), reading.operation);
  } finally {
    if (timing) timing.refreshDiscoverMs = Math.round(performance.now() - discoveryStarted);
  }
  const roots = new Set([...Object.keys(config.projects), ...found.map(({ path }) => path)]);
  const write = markWriter(config, reading.operation?.signal);
  const refreshed: GcMark[] = [];
  for (const path of roots) {
    reading.operation?.signal.throwIfAborted();
    const started = performance.now();
    try {
      const root = await answered(path, () => realpathAsync(path), 3_000, reading.operation?.signal);
      const previous = readGcMark(root);
      if (!markDue(previous, Date.now(), dormantAfterMs(config, reading.operation?.env))) {
        if (previous) refreshed.push(previous);
        continue;
      }
      const current = await readCheckout(path, config.projects[path] ?? {}, reading, 2 * MINUTE_MS);
      await write(current);
      const mark = readGcMark(root);
      if (mark?.markedAt === new Date(current.at).toISOString() && current.kept === null) refreshed.push(mark);
    } catch (error) {
      if (isClaimUnavailable(error) && 'reportCleanup' in error) throw error;
      reading.operation?.signal.throwIfAborted();
    } finally {
      if (timing) {
        const elapsed = Math.round(performance.now() - started);
        timing.refreshReadMs = (timing.refreshReadMs ?? 0) + elapsed;
        if (timing.slowestRootMs === undefined || elapsed > timing.slowestRootMs) {
          timing.slowestRoot = path;
          timing.slowestRootMs = elapsed;
        }
      }
    }
  }
  return refreshed;
}

export function keepMarkCandidate(mark: GcMark, selected: GcMarkCandidate, reason: string): void {
  const current = readGcMark(mark.root);
  if (!current || current.markedAt !== mark.markedAt) return;
  const at = new Date().toISOString();
  const key = selected.kind === 'swiftpm-build' ? 'swiftBuilds' : 'candidates';
  writeCacheFile(gcMarkFile(mark.root), {
    ...current,
    [key]: current[key]?.map((candidate) =>
      candidate.kind === selected.kind && candidate.path === selected.path
        ? Object.assign({}, candidate, { keep: { reason, at } })
        : candidate,
    ),
  });
}

export async function refreshCargoHolderMarks(
  config: Config,
  reading: DeviceReading,
  between: () => Promise<void> = async () => {},
  dueOnly = true,
  discovered?: readonly DiscoveredCheckout[],
): Promise<void> {
  const holders = await artifactCheckoutsAsync(
    reading.operation?.signal ?? new AbortController().signal,
    reading.operation,
    discovered,
  );
  await writeCargoHolderMarks(config, reading, holders, between, dueOnly);
}

async function writeCargoHolderMarks(
  config: Config,
  reading: DeviceReading,
  holders: readonly ArtifactWorktree[],
  between: () => Promise<void>,
  dueOnly: boolean,
): Promise<void> {
  const roots = new Map(
    holders.map((holder) => [holder.path, { roots: appRoots(holder, 'build'), via: holder.discoveredApps ?? [] }]),
  );
  const write = markWriter(config, reading.operation?.signal, dueOnly, roots);
  for (const holder of holders) {
    await between();
    reading.operation?.signal.throwIfAborted();
    try {
      let cargo = false;
      for (const base of roots.get(holder.path)?.roots ?? [])
        if ((await cargoTargetDirsAsync(base, reading.operation?.signal)).length) {
          cargo = true;
          break;
        }
      if (!cargo) continue;
      const current = await readCheckout(holder.path, config.projects[holder.path] ?? {}, reading, 2 * MINUTE_MS);
      await write(current);
    } catch (error) {
      if (isClaimUnavailable(error) && 'reportCleanup' in error) throw error;
      reading.operation?.signal.throwIfAborted();
    }
  }
}
