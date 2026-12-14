import { existsSync, statfsSync, statSync } from 'node:fs';
import { stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { discoverCachesAsync } from '../../cache/caches.ts';
import { planCacheEmptying, type GcCache } from '../../commands/gc/caches.ts';
import { answered, READ_TIMEOUT_MS, Unanswered } from '../../workspace/bounded-read.ts';

const MB = 1024 * 1024;

export interface VolumeSpace {
  volume: string;
  freeMb: number;
  /** The device id `stat` reported; two volumes can share a `volume` label. */
  device?: number;
}

function existingAncestor(path: string): string {
  let current = path;
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return current;
}

export function readVolumeSpace(paths: readonly string[]): VolumeSpace[] {
  const seen = new Set<number>();
  const volumes: VolumeSpace[] = [];
  for (const path of paths) {
    try {
      const existing = existingAncestor(path);
      const device = statSync(existing).dev;
      if (seen.has(device)) continue;
      seen.add(device);
      const fs = statfsSync(existing);
      let volume = existing;
      while (dirname(volume) !== volume && statSync(dirname(volume)).dev === device) volume = dirname(volume);
      volumes.push({ volume, freeMb: (fs.bavail * fs.bsize) / MB });
    } catch {}
  }
  return volumes;
}

export async function readVolumeSpaceAsync(
  paths: readonly string[],
  signal?: AbortSignal,
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<VolumeSpace[]> {
  const seen = new Set<number>();
  const volumes: VolumeSpace[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    try {
      let existing = path;
      let info;
      while (!info) {
        try {
          info = await answered(existing, () => stat(existing), timeoutMs, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof Unanswered || dirname(existing) === existing) throw error;
          existing = dirname(existing);
        }
        signal?.throwIfAborted();
      }
      if (seen.has(info.dev)) continue;
      seen.add(info.dev);
      const fs = await answered(existing, () => statfs(existing), timeoutMs, signal);
      signal?.throwIfAborted();
      let volume = existing;
      while (dirname(volume) !== volume) {
        const parent = dirname(volume);
        const parentInfo = await answered(parent, () => stat(parent), timeoutMs, signal);
        signal?.throwIfAborted();
        if (parentInfo.dev !== info.dev) break;
        volume = parent;
      }
      volumes.push({ volume, freeMb: (fs.bavail * fs.bsize) / MB, device: info.dev });
    } catch {
      signal?.throwIfAborted();
    }
  }
  return volumes;
}

export function cacheLabel(cache: { name: string; dir: string }): string {
  return `${cache.name} ${cache.dir}`;
}

export async function trimmableCaches(env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<GcCache[]> {
  return planCacheEmptying(await discoverCachesAsync(env, cwd), false, env).filter(
    (cache) => cache.prune !== 'report-only' && cache.prune !== 'atomic' && !cache.machineGlobal,
  );
}

export interface BudgetRefusal {
  code: string;
  message: string;
  remedy: string;
}

export type ReclaimObserver = (state: 'start' | 'complete' | 'failed') => void;
