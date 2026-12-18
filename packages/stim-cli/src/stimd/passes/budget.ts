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
  totalMb?: number;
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
      volumes.push({
        volume,
        freeMb: (fs.bavail * fs.bsize) / MB,
        totalMb: (fs.blocks * fs.bsize) / MB,
      });
    } catch {}
  }
  return volumes;
}

export async function readVolumeSpaceAsync(
  paths: readonly string[],
  signal?: AbortSignal,
  options?: { timeoutMs?: number; deadline?: number },
): Promise<VolumeSpace[]> {
  const bounded = options !== undefined;
  const capMs = options?.timeoutMs ?? READ_TIMEOUT_MS;
  const deadline = options?.deadline;
  const probe = <T>(label: string, start: () => Promise<T>): Promise<T> => {
    if (!bounded) return start();
    const remaining = deadline === undefined ? capMs : Math.min(capMs, deadline - Date.now());
    if (remaining <= 0) return Promise.reject(new Unanswered('timed out'));
    return answered(label, start, remaining, signal);
  };
  const seen = new Set<number>();
  const volumes: VolumeSpace[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    if (deadline !== undefined && deadline - Date.now() <= 0) break;
    try {
      let existing = path;
      let info;
      while (!info) {
        try {
          info = await probe(existing, () => stat(existing));
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof Unanswered || dirname(existing) === existing) throw error;
          existing = dirname(existing);
        }
        signal?.throwIfAborted();
      }
      if (seen.has(info.dev)) continue;
      seen.add(info.dev);
      const fs = await probe(existing, () => statfs(existing));
      signal?.throwIfAborted();
      let volume = existing;
      while (dirname(volume) !== volume) {
        const parent = dirname(volume);
        const parentInfo = await probe(parent, () => stat(parent));
        signal?.throwIfAborted();
        if (parentInfo.dev !== info.dev) break;
        volume = parent;
      }
      volumes.push({
        volume,
        freeMb: (fs.bavail * fs.bsize) / MB,
        totalMb: (fs.blocks * fs.bsize) / MB,
        device: info.dev,
      });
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
