import { sep } from 'node:path';
import { existsSync } from 'node:fs';
import { cpus, freemem, homedir, loadavg, totalmem } from 'node:os';
import { configDir, metroCacheRoot, buildCacheRoot, type StimContext } from '@stim-cli/core';
import {
  buildWorkerRoot,
  loadConfig,
  readDiskUsage,
  readDiskUsagePartial,
  readDaemonSnapshot,
  sharedCcache,
  sharedCompilationCache,
  type MaintenancePressure,
  type DiskMeasure,
  type MaintenanceSize,
  ifStorage,
  storageRoot,
} from '@stim-cli/core/state';
import { readVolumeSpace, readVolumeSpaceAsync, type VolumeSpace } from './budget.ts';
import { memoryPressure } from '../../daemon/pressure.ts';
import { refreshMeasure } from '../../disk-usage.ts';
import { resolveMaintenanceSettings } from './settings.ts';
import { readHostMemoryPressure, type HostMemoryPressure } from '../../host-memory.ts';
import { discoverCachesAsync, type CacheDescriptor } from '../../cache/caches.ts';
import { planCacheEmptying } from '../../commands/gc/caches.ts';
import { canonicalPath } from '../../commands/gc/paths.ts';
import { collectWorkspaceOutputs } from '../../commands/gc/workspaces.ts';
import { cacheUser } from '../../cache/cache-claim.ts';
import { inMacosHomePrivacyFolder } from '../../workspace/git-summary.ts';
import { leftoverNoindexCaches } from '../../workspace/noindex-folders.ts';

/**
 * The paths whose volumes disk pressure reads: the config dir, build worker root, Metro cache root, every registered
 * project, and the storage directory while it can be used.
 */
export function diskPressurePaths(config: ReturnType<typeof loadConfig>): string[] {
  const home = process.platform === 'darwin' ? homedir() : null;
  const canonicalHome = home ? canonicalPath(home) : null;
  const projects = Object.keys(config?.projects ?? {}).map((path) =>
    home &&
    (inMacosHomePrivacyFolder(path, home) || (canonicalHome !== null && inMacosHomePrivacyFolder(path, canonicalHome)))
      ? home
      : path,
  );
  const stored = [() => buildWorkerRoot(config), storageRoot, metroCacheRoot].map((read) => ifStorage(() => read()));
  return [...new Set([configDir(), ...stored.filter((path) => path !== null), ...projects])];
}

export function measureDisk(): MaintenancePressure['disk'] {
  return readVolumeSpace(diskPressurePaths(loadConfig()));
}

export function measureDiskAsync(operation: StimContext): Promise<MaintenancePressure['disk']> {
  return readVolumeSpaceAsync(diskPressurePaths(loadConfig()), operation.signal);
}

export function lowestFree(disk: MaintenancePressure['disk']): number {
  return disk.length ? Math.min(...disk.map((volume) => volume.freeMb)) : Infinity;
}

// @ref LLP 0001#pressure-acts-without-waiting-for-measurement-or-load -- critical cache actions count the volume's gain
export async function cacheBytesFreed(
  dir: string,
  before: VolumeSpace | undefined,
  signal?: AbortSignal,
): Promise<number> {
  if (before?.device === undefined) return 0;
  const [after] = await readVolumeSpaceAsync([dir], signal);
  const freed = after?.device === before.device ? after.freeMb - before.freeMb : 0;
  return Number.isFinite(freed) && freed > 0 ? Math.round(freed * 1024 ** 2) : 0;
}

export function measurePressure(previous: MaintenancePressure | null, now: number): MaintenancePressure {
  return pressureFromObservations(previous, now, readHostMemoryPressure(), measureDisk());
}

/** Pressure from a measurement already taken, such as the daemon tick's. */
export function pressureFromMeasurement(
  previous: MaintenancePressure | null,
  now: number,
  { memory, disk }: { memory: { level: HostMemoryPressure | null }; disk: MaintenancePressure['disk'] },
): MaintenancePressure {
  return pressureFromObservations(previous, now, memory.level, disk);
}

/**
 * Disk and memory as status shows them. `pressured` is the stim-daemon's memory level above normal; the warning clock
 * carries over from the last measurement, or from the daemon's last tick.
 */
function pressureFromObservations(
  previous: MaintenancePressure | null,
  now: number,
  level: HostMemoryPressure | null,
  disk: MaintenancePressure['disk'],
): MaintenancePressure {
  const availableBytes = process.platform === 'darwin' ? null : freemem();
  const since = previous?.warningSince ?? Date.parse(readDaemonSnapshot()?.pressure?.memoryWarningSince ?? '');
  const memory = memoryPressure(
    { level, availableBytes, totalBytes: totalmem() },
    Number.isFinite(since) ? new Date(since).toISOString() : null,
    now,
  );
  const warningSince = Date.parse(memory.warningSince ?? '');
  return {
    disk,
    memory: { level, availableBytes, pressured: memory.level !== 'normal' },
    warningSince: Number.isFinite(warningSince) ? warningSince : null,
  };
}

const SIZE_SCAN_MAX_LOAD_PER_CORE = 4;
const CACHE_SIZE_MAX_AGE_MS = 6 * 60 * 60_000;

export function sizeScanDeferred(): boolean {
  return loadavg()[0]! / Math.max(1, cpus().length) > SIZE_SCAN_MAX_LOAD_PER_CORE;
}

export function cacheBlocked(
  entry: Pick<MaintenanceSize, 'name' | 'dir' | 'category'>,
  discovered: CacheDescriptor[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    planCacheEmptying(
      [
        {
          ...entry,
          note: '',
          prune: 'entries',
          ...(discovered.some(
            (cache) => canonicalPath(cache.dir) === canonicalPath(entry.dir) && cache.source === 'registered',
          )
            ? { source: 'registered' as const }
            : {}),
        },
      ],
      false,
      env,
    )[0]?.machineGlobal ?? (entry.category === 'compilation-cache' ? cacheUser(entry.dir) : undefined)
  );
}

export async function measureSizes(
  now: number,
  failure: (target: string, workspace?: string) => void,
  operation?: StimContext,
  discovered?: CacheDescriptor[],
  between?: () => Promise<void>,
): Promise<MaintenanceSize[]> {
  const sizes: MaintenanceSize[] = [];
  const outputs = await collectWorkspaceOutputs({
    olderThan: null,
    now,
    sizeTimeoutMs: 120_000,
    ...(operation ? { signal: operation.signal, operation } : {}),
    ...(between ? { between } : {}),
  });
  for (const entry of outputs.workspaces) {
    if (entry.bytes === null) {
      failure(entry.dir, entry.projectRoot ?? undefined);
      continue;
    }
    sizes.push({
      name: 'workspace build outputs',
      category: 'workspace-outputs',
      dir: entry.dir,
      bytes: entry.bytes,
      measuredAt: now,
      ...(entry.projectRoot ? { workspace: canonicalPath(entry.projectRoot) } : {}),
      idleDays: entry.idleDays,
      ...(!entry.willClear ? { blocked: entry.keptReason ?? 'workspace ownership is unresolved' } : {}),
    });
  }
  const known: {
    name: string;
    dir: string;
    category: MaintenanceSize['category'];
    blocked?: string;
  }[] = [];
  for (const { name, read, category } of [
    {
      name: 'shared build cache',
      read: buildCacheRoot,
      category: 'build-cache',
    },
    {
      name: 'Metro transform caches',
      read: metroCacheRoot,
      category: 'metro-cache',
    },
    { name: 'ccache', read: sharedCcache, category: 'ccache' },
    {
      name: 'Swift compilation cache',
      read: sharedCompilationCache,
      category: 'compilation-cache',
    },
  ] as const) {
    const dir = ifStorage(read);
    if (dir !== null) known.push({ name, dir, category });
  }
  for (const leftover of leftoverNoindexCaches())
    known.push({
      name: known.find((entry) => entry.category === leftover.category)?.name ?? leftover.dir,
      ...leftover,
    });
  const caches = discovered ?? (await discoverCachesAsync());
  const own = [configDir(), ifStorage(storageRoot)].flatMap((dir) => (dir === null ? [] : [canonicalPath(dir) + sep]));
  for (const cache of caches) {
    if (cache.source !== 'registered' && !own.some((dir) => canonicalPath(cache.dir).startsWith(dir))) continue;
    if (cache.prune === 'report-only') continue;
    const dir = canonicalPath(cache.dir);
    if (known.some((item) => dir === canonicalPath(item.dir) || dir.startsWith(canonicalPath(item.dir) + sep)))
      continue;
    const category = cache.name.startsWith('Metro transform cache')
      ? 'metro-cache'
      : /^(Expo build cache|native build cache|Build cache)$/.test(cache.name)
        ? 'build-cache'
        : 'other';
    known.push({ name: cache.name, dir: cache.dir, category });
  }
  const settings = resolveMaintenanceSettings();
  const reused = new Map<string, DiskMeasure>();
  const fresh = new Set<string>();
  for (const [category, capGb] of [
    ['build-cache', settings.buildCacheMaxGb],
    ['metro-cache', settings.metroCacheMaxGb],
    ['compilation-cache', settings.swiftCompilationCacheMaxGb],
  ] as const) {
    if (capGb === 0) continue;
    const dirs = known
      .filter((entry) => entry.category === category && existsSync(entry.dir))
      .map((entry) => entry.dir);
    const current = dirs.flatMap((dir) => {
      const measure = readDiskUsagePartial(dir) ? null : readDiskUsage(dir);
      return measure && Date.now() - Date.parse(measure.measuredAt) < CACHE_SIZE_MAX_AGE_MS
        ? [[dir, measure] as const]
        : [];
    });
    const total = current.reduce((sum, [, measure]) => sum + measure.bytes, 0);
    if (current.length === dirs.length && total <= capGb * 1024 ** 3)
      for (const [dir, measure] of current) reused.set(dir, measure);
    else for (const dir of dirs) fresh.add(dir);
  }
  for (const entry of known) {
    if (!existsSync(entry.dir)) continue;
    await between?.();
    const { measure, partial } = reused.has(entry.dir)
      ? { measure: reused.get(entry.dir) ?? null, partial: false }
      : await refreshMeasure(entry.dir, {
          timeoutMs: 120_000,
          operation,
          maxAgeMs: fresh.has(entry.dir) ? 0 : CACHE_SIZE_MAX_AGE_MS,
          lowPriority: false,
          valid: () => !readDiskUsagePartial(entry.dir),
        });
    if (!measure || partial) {
      failure(entry.dir);
      continue;
    }
    const blocked = cacheBlocked(entry, caches);
    sizes.push({
      ...entry,
      bytes: measure.bytes,
      measuredAt: Date.parse(measure.measuredAt),
      ...(blocked ? { blocked } : {}),
    });
  }
  return sizes;
}
