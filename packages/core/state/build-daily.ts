import { buildDailyFile } from './paths.ts';
import { isJsonObject, readStateFile } from './json-file.ts';
import type { BuildLedgerPlatform, BuildLedgerRecord } from './build-ledger.ts';

export const BUILD_DAILY_VERSION = 1;
export const BUILD_DAILY_RETENTION_DAYS = 365;

export type CompilerCacheKind = 'xcode' | 'ccache';

/** One platform's builds on one local calendar day. Milliseconds are integers. */
export interface BuildDayBucket {
  builds: number;
  /** Builds that did not succeed: failed, cancelled or interrupted. */
  failed: number;
  /** Artifact-cache results, counted for succeeded builds only. `remoteHits` is the part of `hits` from a remote cache. */
  hits: number;
  remoteHits: number;
  misses: number;
  bypassed: number;
  /** Summed duration of the succeeded hits, less cleanup. */
  hitRunMs: number;
  /** Succeeded misses compiled on this machine, and their summed duration less cleanup. */
  coldRuns: number;
  coldRunMs: number;
  /** Builds compiled here, including those that fell back from offloading; `fellBack` counts those. */
  local: number;
  fellBack: number;
  /** Builds a build machine compiled, by machine name. */
  offloaded: Record<string, number>;
  compilerCache?: Partial<Record<CompilerCacheKind, { hits: number; total: number }>>;
  gradleTasks?: { total: number; executed: number; fromCache: number; upToDate: number };
}

export type BuildDay = Partial<Record<BuildLedgerPlatform, BuildDayBucket>>;

/** `$STIM_HOME/builds/daily.json`: the builds evicted from the build ledger, by local calendar day (`YYYY-MM-DD`). */
export interface BuildDaily {
  version: number;
  days: Record<string, BuildDay>;
}

export interface BuildWindowTotals extends BuildDayBucket {
  /** Hits times the mean cold run less the mean hit run, from every retained day; never negative. */
  timeSavedMs: number;
}

export interface BuildWindow {
  /** The first local day in the window. */
  since: string;
  /** The first local day any record covers, or null with no builds at all. */
  earliest: string | null;
  days: Record<string, BuildDay>;
  platforms: Partial<Record<BuildLedgerPlatform, BuildWindowTotals>>;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The local calendar day of epoch milliseconds, as `YYYY-MM-DD`. */
export function localDay(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local day `days` calendar days before the day of `now`. */
export function localDayBefore(now: number, days: number): string {
  const date = new Date(now);
  date.setDate(date.getDate() - days);
  return localDay(date.getTime());
}

const PLATFORMS: readonly BuildLedgerPlatform[] = ['ios', 'android', 'macos', 'windows', 'linux'];
const COMPILER_CACHES: readonly CompilerCacheKind[] = ['xcode', 'ccache'];
const COUNTERS = [
  'builds',
  'failed',
  'hits',
  'remoteHits',
  'misses',
  'bypassed',
  'hitRunMs',
  'coldRuns',
  'coldRunMs',
  'local',
  'fellBack',
] as const;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function emptyBucket(): BuildDayBucket {
  return {
    builds: 0,
    failed: 0,
    hits: 0,
    remoteHits: 0,
    misses: 0,
    bypassed: 0,
    hitRunMs: 0,
    coldRuns: 0,
    coldRunMs: 0,
    local: 0,
    fellBack: 0,
    offloaded: {},
  };
}

function hitsOf(value: unknown): { hits: number; total: number } | null {
  return isJsonObject(value) ? { hits: count(value.hits), total: count(value.total) } : null;
}

function gradleTasksOf(value: unknown): BuildDayBucket['gradleTasks'] | null {
  if (!isJsonObject(value)) return null;
  return {
    total: count(value.total),
    executed: count(value.executed),
    fromCache: count(value.fromCache),
    upToDate: count(value.upToDate),
  };
}

/** A bucket read from disk, with every counter a whole non-negative number; null when it is not an object. */
function bucketOf(value: unknown): BuildDayBucket | null {
  if (!isJsonObject(value)) return null;
  const bucket = emptyBucket();
  for (const key of COUNTERS) bucket[key] = count(value[key]);
  if (isJsonObject(value.offloaded)) {
    for (const [machine, builds] of Object.entries(value.offloaded)) bucket.offloaded[machine] = count(builds);
  }
  if (isJsonObject(value.compilerCache)) {
    for (const kind of COMPILER_CACHES) {
      const hits = hitsOf(value.compilerCache[kind]);
      if (hits) bucket.compilerCache = { ...bucket.compilerCache, [kind]: hits };
    }
  }
  const gradleTasks = gradleTasksOf(value.gradleTasks);
  if (gradleTasks) bucket.gradleTasks = gradleTasks;
  return bucket;
}

function dayOf(value: unknown): BuildDay {
  const day: BuildDay = {};
  if (!isJsonObject(value)) return day;
  for (const platform of PLATFORMS) {
    const bucket = bucketOf(value[platform]);
    if (bucket) day[platform] = bucket;
  }
  return day;
}

/** The rollup in `text`; null for a version this Stim does not understand. Anything unreadable is an empty rollup. */
export function decodeBuildDaily(text: string): BuildDaily | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyBuildDaily();
  }
  if (!isJsonObject(parsed) || typeof parsed.version !== 'number') return emptyBuildDaily();
  if (parsed.version > BUILD_DAILY_VERSION) return null;
  const daily = emptyBuildDaily();
  if (isJsonObject(parsed.days)) for (const [key, day] of Object.entries(parsed.days)) daily.days[key] = dayOf(day);
  return daily;
}

export function emptyBuildDaily(): BuildDaily {
  return { version: BUILD_DAILY_VERSION, days: {} };
}

/** The rollup on disk; null for a version this Stim does not understand. A missing file is an empty rollup. */
export function readBuildDaily(file: string = buildDailyFile()): BuildDaily | null {
  try {
    return decodeBuildDaily(readStateFile(file));
  } catch {
    return emptyBuildDaily();
  }
}

function addBucket(into: BuildDayBucket, from: BuildDayBucket): void {
  for (const key of COUNTERS) into[key] += from[key];
  for (const [machine, builds] of Object.entries(from.offloaded)) {
    into.offloaded[machine] = (into.offloaded[machine] ?? 0) + builds;
  }
  for (const kind of COMPILER_CACHES) {
    const add = from.compilerCache?.[kind];
    if (!add) continue;
    const before = into.compilerCache?.[kind] ?? { hits: 0, total: 0 };
    into.compilerCache = {
      ...into.compilerCache,
      [kind]: { hits: before.hits + add.hits, total: before.total + add.total },
    };
  }
  if (from.gradleTasks) {
    const before = into.gradleTasks ?? { total: 0, executed: 0, fromCache: 0, upToDate: 0 };
    into.gradleTasks = {
      total: before.total + from.gradleTasks.total,
      executed: before.executed + from.gradleTasks.executed,
      fromCache: before.fromCache + from.gradleTasks.fromCache,
      upToDate: before.upToDate + from.gradleTasks.upToDate,
    };
  }
}

/** One build as a bucket of its own. */
function buildBucket(record: BuildLedgerRecord): BuildDayBucket {
  const bucket = emptyBucket();
  bucket.builds = 1;
  const ms = Math.max(0, count(record.durationMs) - count(record.phases?.cleanup));
  const offloadedTo = record.placement.where === 'offloaded' ? (record.placement.machine ?? 'unknown') : null;
  if (offloadedTo) bucket.offloaded[offloadedTo] = 1;
  else {
    bucket.local = 1;
    if (record.placement.fellBack) bucket.fellBack = 1;
  }
  if (record.outcome !== 'succeeded') bucket.failed = 1;
  else if (record.cache.result === 'bypassed') bucket.bypassed = 1;
  else if (record.cache.result === 'hit') {
    bucket.hits = 1;
    if (record.cache.source === 'remote') bucket.remoteHits = 1;
    bucket.hitRunMs = ms;
  } else {
    bucket.misses = 1;
    if (!offloadedTo) {
      bucket.coldRuns = 1;
      bucket.coldRunMs = ms;
    }
  }
  const compilerCache = record.compilerCache;
  const kind = isJsonObject(compilerCache) ? COMPILER_CACHES.find((each) => each === compilerCache.kind) : undefined;
  const hits = hitsOf(compilerCache);
  if (kind && hits) bucket.compilerCache = { [kind]: hits };
  const gradleTasks = gradleTasksOf(record.gradleTasks);
  if (gradleTasks) bucket.gradleTasks = gradleTasks;
  return bucket;
}

/** Adds one ledger record to the bucket of its local day and platform. */
export function foldBuild(days: Record<string, BuildDay>, record: BuildLedgerRecord): void {
  const day: BuildDay = (days[localDay(record.ts)] ??= {});
  const bucket = (day[record.platform] ??= emptyBucket());
  addBucket(bucket, buildBucket(record));
}

/** Drops the days more than `BUILD_DAILY_RETENTION_DAYS` before the day of `now`. */
export function pruneBuildDays(days: Record<string, BuildDay>, now: number): void {
  const first = localDayBefore(now, BUILD_DAILY_RETENTION_DAYS);
  for (const key of Object.keys(days)) if (key < first) delete days[key];
}

/**
 * The builds from local day `since` on: the rollup's days plus the live ledger's records, which are disjoint because a
 * record enters the rollup only when the ledger evicts it.
 */
export function buildWindow(daily: BuildDaily, ledger: readonly BuildLedgerRecord[], since: string): BuildWindow {
  const all: Record<string, BuildDay> = {};
  for (const [key, day] of Object.entries(daily.days)) {
    const target: BuildDay = (all[key] ??= {});
    for (const platform of PLATFORMS) {
      const bucket = day[platform];
      if (bucket) addBucket((target[platform] ??= emptyBucket()), bucket);
    }
  }
  for (const record of ledger) foldBuild(all, record);

  const keys = Object.keys(all).toSorted();
  const days: Record<string, BuildDay> = {};
  const platforms: BuildWindow['platforms'] = {};
  for (const key of keys) if (key >= since) days[key] = all[key] ?? {};
  for (const platform of PLATFORMS) {
    const cold = { runs: 0, ms: 0 };
    let totals: BuildWindowTotals | undefined;
    for (const key of keys) {
      const bucket = all[key]?.[platform];
      if (!bucket) continue;
      cold.runs += bucket.coldRuns;
      cold.ms += bucket.coldRunMs;
      if (key >= since) addBucket((totals ??= { ...emptyBucket(), timeSavedMs: 0 }), bucket);
    }
    if (!totals) continue;
    if (cold.runs > 0)
      totals.timeSavedMs = Math.max(0, Math.round((cold.ms / cold.runs) * totals.hits - totals.hitRunMs));
    platforms[platform] = totals;
  }
  return { since, earliest: keys[0] ?? null, days, platforms };
}
