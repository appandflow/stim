import { readdir, rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'path';
import chalk from 'chalk';
import { cacheDirRefusal, isScopedHome, type StimContext } from '@stim-cli/core';
import { sharedCompilationCache, sharedSccache, ifStorage } from '@stim-cli/core/state';
import { resolveMaintenanceSettings } from '../../stimd/passes/settings.ts';
import { getConfigDir } from '../../workspace/config.ts';
import { formatBytes } from '../../fs-util.ts';
import { pruneCacheAsync, type CacheDescriptor } from '../../cache/caches.ts';
import { sccacheCacheBusy } from '../../engine/sccache.ts';
import { claimForEmptying } from '../../cache/cache-claim.ts';
import { releaseClaim } from '../../ownership-claim.ts';
import { canonicalPath } from './paths.ts';
import { GC_OUTPUT, type GcOutput } from './results.ts';

export interface GcCache extends CacheDescriptor {
  machineGlobal?: string | null;
  willEmpty?: boolean;
  emptySkipped?: string | null;
  scopedEmpty?: { willEmpty: boolean; emptySkipped: string | null };
  measureEntries?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function cacheSweepIsScoped(env: NodeJS.ProcessEnv) {
  return isScopedHome(env);
}

function isInsideConfigDir(dir: string) {
  const root = canonicalPath(getConfigDir());
  const target = canonicalPath(dir);
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function machineGlobalReason(cache: CacheDescriptor, env: NodeJS.ProcessEnv): string | null {
  if (!cacheSweepIsScoped(env)) return null;
  if (cache.source === 'registered') return null;
  if (isInsideConfigDir(cache.dir)) return null;
  return `STIM_HOME scopes this config, but ${cache.dir} is outside it and therefore machine-global`;
}

function emptyVerdict(c: GcCache): { willEmpty: boolean; emptySkipped: string | null } {
  if (c.prune === 'report-only') {
    return { willEmpty: false, emptySkipped: 'report-only shared cache; Stim never deletes it' };
  }
  if (c.machineGlobal) return { willEmpty: false, emptySkipped: c.machineGlobal };
  if (c.files) {
    return {
      willEmpty: false,
      emptySkipped: 'only the age sweep removes it, an entry unused for maintenance.olderThanDays at a time',
    };
  }
  if (cacheDirRefusal(c.dir)) {
    return { willEmpty: false, emptySkipped: `${c.dir} is not a directory this cache owns` };
  }
  return { willEmpty: true, emptySkipped: null };
}

export function planCacheEmptying(
  caches: CacheDescriptor[],
  all: boolean,
  env: NodeJS.ProcessEnv = process.env,
): GcCache[] {
  const annotated = caches.map((c) => Object.assign({}, c, { machineGlobal: machineGlobalReason(c, env) }));
  return all ? annotated.map((c) => Object.assign({}, c, emptyVerdict(c))) : annotated;
}

/** What emptying each cache whole would do, for the storage report. */
export function previewScopedEmptying(caches: CacheDescriptor[], env: NodeJS.ProcessEnv = process.env): GcCache[] {
  return planCacheEmptying(caches, false, env).map((c) => Object.assign({}, c, { scopedEmpty: emptyVerdict(c) }));
}

/**
 * Maintenance empties the shared Swift compilation cache once it exceeds `caches.swiftCompilationCacheMaxGb` (0 means
 * no cap); the claim taken for emptying still refuses while a build holds the cache.
 */
export function markOverCapCompilationCache(caches: GcCache[], env: NodeJS.ProcessEnv = process.env): GcCache[] {
  const capGb = resolveMaintenanceSettings(undefined, env).swiftCompilationCacheMaxGb;
  if (capGb === 0) return caches;
  const dir = ifStorage(() => canonicalPath(sharedCompilationCache()));
  return caches.map((cache) =>
    cache.prune === 'atomic' && canonicalPath(cache.dir) === dir && (cache.bytes ?? 0) > capGb * 1024 ** 3
      ? { ...cache, ...cache.scopedEmpty }
      : cache,
  );
}

async function emptyCache(
  cache: GcCache,
  signal?: AbortSignal,
  operation?: StimContext,
  handoff?: (path: string, bytes: number) => Promise<boolean>,
): Promise<{
  removed: number;
  bytes: number;
  skipped: string | null;
  failed?: number;
  pending?: number;
  pendingBytes?: number;
}> {
  if (cache.prune === 'report-only') {
    return { removed: 0, bytes: 0, skipped: 'report-only shared cache; Stim never deletes it' };
  }
  if (cache.prune !== 'atomic') {
    return pruneCacheAsync(cache, {
      olderThanDays: 0,
      now: Date.now() + DAY_MS,
      signal,
      operation,
      handoff,
      measureEntries: cache.measureEntries,
    });
  }

  const claim = claimForEmptying(cache.dir);
  if (typeof claim === 'string') return { removed: 0, bytes: 0, skipped: claim };
  try {
    if (canonicalPath(cache.dir) === ifStorage(() => canonicalPath(sharedSccache()))) {
      const busy = await sccacheCacheBusy(signal);
      signal?.throwIfAborted();
      if (busy) return { removed: 0, bytes: 0, skipped: busy };
    }
    let names: string[];
    try {
      names = await readdir(cache.dir);
    } catch (e) {
      signal?.throwIfAborted();
      return { removed: 0, bytes: 0, skipped: `could not read ${cache.dir}: ${(e as Error).message}` };
    }
    let removed = 0;
    let failed = 0;
    let pending = 0;
    const entryBytes = Math.floor((cache.bytes ?? 0) / (names.length || 1));
    for (const name of names) {
      signal?.throwIfAborted();
      try {
        if (await handoff?.(join(cache.dir, name), entryBytes)) {
          pending++;
          continue;
        }
        await rm(join(cache.dir, name), { recursive: true, force: true });
        removed++;
      } catch {
        failed++;
      }
    }
    signal?.throwIfAborted();
    const bytes = cache.bytes ?? 0;
    return {
      removed,
      bytes: failed ? 0 : Math.floor((bytes * removed) / (names.length || 1)),
      failed,
      skipped: null,
      ...(handoff ? { pending, pendingBytes: entryBytes * pending } : {}),
    };
  } finally {
    releaseClaim(claim);
  }
}

function reportFailures(cache: CacheDescriptor, failed: number | undefined, { log, record, fail }: GcOutput): boolean {
  if (!failed) return false;
  const message = `${failed} entr${failed === 1 ? 'y' : 'ies'} in ${cache.dir} could not be read or removed`;
  log(chalk.red(`${cache.name}: ${message}`));
  record('cache', 'failed', cache.name, { id: cache.dir, detail: message });
  fail();
  return true;
}

export async function emptyCaches(
  caches: GcCache[],
  output: GcOutput = GC_OUTPUT,
  signal?: AbortSignal,
  operation?: StimContext,
  handoff?: (path: string, bytes: number) => Promise<boolean>,
): Promise<number> {
  const { log, record } = output;
  let cacheBytes = 0;
  let failures = 0;
  for (const c of caches) {
    signal?.throwIfAborted();
    if (!c.willEmpty) {
      log(chalk.yellow(`Left ${c.name} alone: ${c.emptySkipped}`));
      record('cache', 'kept', c.name, { id: c.dir, detail: c.emptySkipped ?? null });
      continue;
    }
    const r = await emptyCache(c, signal, operation, handoff);
    if (r.pending) record('cache', 'pending', c.name, { id: c.dir, bytes: r.pendingBytes ?? 0 });
    if (r.skipped) {
      log(chalk.yellow(`Left ${c.name} alone: ${r.skipped}`));
      record('cache', 'kept', c.name, { id: c.dir, detail: r.skipped });
    } else if (r.removed) {
      cacheBytes += r.bytes;
      record('cache', 'done', c.name, { id: c.dir, bytes: r.bytes });
      log(
        chalk.green(`Emptied ${c.name}: ${r.removed} entr${r.removed === 1 ? 'y' : 'ies'} (${formatBytes(r.bytes)})`),
      );
    } else if (!r.failed && !r.pending) {
      log(chalk.dim(`${c.name}: already empty`));
    }
    if (reportFailures(c, r.failed, output)) failures++;
  }
  if (cacheBytes) {
    log(
      chalk.dim(
        `Emptied ${formatBytes(cacheBytes)} of shared cache. Every build that wanted any of it now pays to rebuild it.`,
      ),
    );
  }
  return failures;
}
