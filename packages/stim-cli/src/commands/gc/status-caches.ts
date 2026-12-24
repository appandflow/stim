import { rm } from 'node:fs/promises';
import { basename, dirname, sep } from 'node:path';
import chalk from 'chalk';
import { listStatusCacheEntriesAsync, storageBlocked, type StatusCacheEntry } from '@stim-cli/core/state';
import { isOnMountedVolume, listMountedVolumes } from '../../fs-util.ts';
import type { GcSkip } from './types.ts';
import { GC_OUTPUT, type GcOutput } from './results.ts';
import { rootPresenceAsync } from './workspaces.ts';

export interface StaleStatusCache {
  kind: StatusCacheEntry['kind'];
  file: string;
  path: string;
  bytes: number;
}

const KINDS: readonly StatusCacheEntry['kind'][] = ['disk-usage', 'pull-request', 'git-merge'];

type Verdict = 'gone' | 'present' | 'unreadable' | 'unknown' | 'unmounted';

const KEPT_REASON: Record<'unreadable' | 'unknown' | 'unmounted', string> = {
  unreadable: 'the file records no readable path of its own',
  unknown: 'Stim cannot tell whether the folder it measures still exists',
  unmounted: 'the volume of the folder it measures is not mounted',
};

function witnessPath(path: string): string {
  const checkout = path.lastIndexOf(`${sep}${sep}`);
  if (checkout > 0) return path.slice(0, checkout);
  return basename(path).startsWith('node_modules') ? dirname(path) : path;
}

async function judgeAsync(path: string | null, mountedVolumes: string[], signal?: AbortSignal): Promise<Verdict> {
  if (path === null) return 'unreadable';
  if (storageBlocked(path)) return 'unknown';
  const witness = witnessPath(path);
  const present = await rootPresenceAsync(witness, signal);
  if (present === null) return 'unknown';
  if (present) return 'present';
  return isOnMountedVolume(witness, mountedVolumes) ? 'gone' : 'unmounted';
}

export interface KeptStatusCaches {
  dir: string;
  verdict: 'unreadable' | 'unknown' | 'unmounted';
  count: number;
}

async function judgeStatusCachesAsync(
  entries: readonly StatusCacheEntry[],
  mountedVolumes: string[],
  signal?: AbortSignal,
): Promise<{ stale: StaleStatusCache[]; kept: KeptStatusCaches[] }> {
  const stale: StaleStatusCache[] = [];
  const kept = new Map<string, KeptStatusCaches>();
  for (const { kind, file, path, bytes } of entries) {
    signal?.throwIfAborted();
    const verdict = await judgeAsync(path, mountedVolumes, signal);
    if (verdict === 'present') continue;
    if (verdict === 'gone') {
      if (path !== null) stale.push({ kind, file, path, bytes });
      continue;
    }
    const dir = dirname(file);
    const key = `${dir}\n${verdict}`;
    const seen = kept.get(key);
    if (seen) seen.count++;
    else kept.set(key, { dir, verdict, count: 1 });
  }
  return { stale, kept: [...kept.values()] };
}

export function keptStatusCachesReason({ verdict, count }: KeptStatusCaches): string {
  return `${count} entr${count === 1 ? 'y' : 'ies'} kept: ${KEPT_REASON[verdict]}`;
}

export async function classifyStatusCachesAsync(
  entries: readonly StatusCacheEntry[],
  mountedVolumes: string[],
  signal?: AbortSignal,
): Promise<{ stale: StaleStatusCache[]; skipped: GcSkip[] }> {
  const { stale, kept } = await judgeStatusCachesAsync(entries, mountedVolumes, signal);
  return { stale, skipped: kept.map((group) => ({ dir: group.dir, reason: keptStatusCachesReason(group) })) };
}

export async function collectStaleStatusCachesAsync(
  mountedVolumes: string[],
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof judgeStatusCachesAsync>>> {
  return judgeStatusCachesAsync(await listStatusCacheEntriesAsync(signal), mountedVolumes, signal);
}

export async function deleteStaleStatusCaches(
  stale: readonly StaleStatusCache[],
  output: GcOutput = GC_OUTPUT,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const mountedVolumes = listMountedVolumes();
  let failures = 0;
  for (const kind of KINDS) {
    let removed = 0;
    let bytes = 0;
    for (const entry of stale.filter((candidate) => candidate.kind === kind)) {
      signal?.throwIfAborted();
      if ((await judgeAsync(entry.path, mountedVolumes, signal)) !== 'gone') continue;
      try {
        await rm(entry.file, { force: true });
        removed++;
        bytes += entry.bytes;
      } catch (error) {
        signal?.throwIfAborted();
        failures++;
        const detail = (error as Error)?.message || String(error);
        output.log(chalk.red(`Could not remove ${entry.file}: ${detail}`));
        output.record('statusCache', 'failed', `${kind} cache entry`, { id: entry.file, detail });
      }
    }
    if (!removed) continue;
    const label = `${removed} stale ${kind} cache entr${removed === 1 ? 'y' : 'ies'}`;
    output.log(chalk.green(`Removed ${label}`));
    output.record('statusCache', 'done', label, { bytes });
  }
  signal?.throwIfAborted();
  return failures;
}
