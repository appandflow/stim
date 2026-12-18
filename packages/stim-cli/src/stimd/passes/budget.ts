import { discoverCachesAsync } from '../../cache/caches.ts';
import { planCacheEmptying, type GcCache } from '../../commands/gc/caches.ts';

export { readVolumeSpace, readVolumeSpaceAsync, type VolumeSpace } from './volume-space.ts';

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
