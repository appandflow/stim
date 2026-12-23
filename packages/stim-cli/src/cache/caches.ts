import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from 'fs';
import { lstat, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { cacheDirRefusal, METRO_NAMED_CACHE_LAYOUT, type StimContext } from '@stim-cli/core';
import { directorySize, measuredDirectorySizeAsync } from '../fs-util.ts';
import { getExecutor } from '../exec.ts';
import { registeredCaches } from './cache-manifest.ts';
import { mapLimited, sizeConcurrency } from '../commands/gc/limited.ts';
import { checkStorage, sharedSccache, storageBlocked, userHome } from '@stim-cli/core/state';

export interface CacheDescriptor {
  name: string;
  dir: string;
  prune: 'atomic' | 'entries' | 'report-only';
  note: string;
  entriesDepth?: number;
  layout?: string;
  files?: string[];
  bytes?: number;
  sizeError?: string;
  source?: 'registered' | 'detected';
  /**
   * The last use of an entry beyond its own times, read when it is pruned; Infinity keeps the entry. `reread` asks for
   * a fresh look at the cache directory, right before removal.
   */
  lastUse?: (entry: string, reread?: boolean) => number;
  /** Why no entry may go in this pass, or null; read once when it is pruned. */
  inUse?: () => string | null;
}

export function sccacheDescriptor(): CacheDescriptor | null {
  const dir = sharedSccache();
  if (storageBlocked(dir)) return null;
  try {
    if (!lstatSync(dirname(dir)).isDirectory() || !lstatSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  return {
    name: 'sccache',
    dir,
    prune: 'atomic',
    note: 'Rust compiler artifacts; emptied whole at critical pressure only when sccache is stopped',
  };
}

function xcodeDerivedDataRoot(env: NodeJS.ProcessEnv): string {
  return join(userHome(env), 'Library', 'Developer', 'Xcode', 'DerivedData');
}

function compilationCache(env: NodeJS.ProcessEnv): CacheDescriptor | null {
  const dir = join(xcodeDerivedDataRoot(env), 'CompilationCache.noindex');
  if (!existsSync(dir)) return null;
  return {
    name: 'Xcode compilation cache',
    dir,
    prune: 'report-only',
    note: "Xcode's own, shared with every Xcode build; Stim never empties it as a registered cache, and only rung 9 removes it, at critical",
  };
}

function gradleBuildCache(env: NodeJS.ProcessEnv, cwd: string): CacheDescriptor | null {
  const gradleHome = env.GRADLE_USER_HOME || join(userHome(env), '.gradle');
  const dir = resolve(cwd, gradleHome, 'caches', 'build-cache-1');
  if (!existsSync(dir)) return null;
  return {
    name: 'Gradle build cache',
    dir,
    prune: 'report-only',
    note: 'shared with every Gradle build; Stim never prunes or empties it as a registered cache, and only rung 9 removes it, at critical',
  };
}

const METRO_FILE_MAP_PREFIX = 'metro-file-map-';

function metroFileMapsOf(root: string, entries: { path: string; uid: number; size: number }[]): CacheDescriptor | null {
  const uid = process.getuid?.();
  const files = entries.filter((entry) => uid === undefined || entry.uid === uid);
  if (!files.length) return null;
  return {
    name: 'Metro file maps',
    dir: root,
    files: files.map((entry) => entry.path),
    bytes: files.reduce((sum, entry) => sum + entry.size, 0),
    prune: 'entries',
    note: `${files.length} file(s), one per project root Metro has served`,
  };
}

function metroFileMaps(): CacheDescriptor | null {
  const root = tmpdir();
  if (!existsSync(root)) return null;
  let names;
  try {
    names = readdirSync(root).filter((n) => n.startsWith(METRO_FILE_MAP_PREFIX));
  } catch {
    return null;
  }
  const entries: { path: string; uid: number; size: number }[] = [];
  for (const n of names) {
    try {
      const st = statSync(join(root, n));
      entries.push({ path: join(root, n), uid: st.uid, size: st.size });
    } catch {}
  }
  return metroFileMapsOf(root, entries);
}

async function metroFileMapsAsync(): Promise<CacheDescriptor | null> {
  const root = tmpdir();
  let names;
  try {
    names = (await readdir(root)).filter((n) => n.startsWith(METRO_FILE_MAP_PREFIX));
  } catch {
    return null;
  }
  const entries: { path: string; uid: number; size: number }[] = [];
  for (const n of names) {
    try {
      const st = await stat(join(root, n));
      entries.push({ path: join(root, n), uid: st.uid, size: st.size });
    } catch {}
  }
  return metroFileMapsOf(root, entries);
}

/**
 * Jest's default `cacheDirectory` (jest-config getCacheDirectory): the real temp directory plus `jest_<uid in base 36>`.
 * Null where there is no uid (Windows): Stim cannot rule out a running Jest there, so it does not manage the cache.
 */
export function jestCacheDir(): string | null {
  const uid = process.getuid?.();
  return uid === undefined ? null : join(canonicalCacheDir(tmpdir()), `jest_${uid.toString(36)}`);
}

// jest-haste-map and @jest/transform name entries haste-map-<config id>-..., jest-transform-cache-<config id>-...
// and perf-cache-<config id>-...; a run reads the transform files without touching their directory.
const JEST_CONFIG_ENTRY = /^(?:haste-map|jest-transform-cache|perf-cache)-([^-]+)-/;

// Metro spawns its transform workers through jest-worker, the same build/workers/processChild.js Jest uses, and wrappers
// such as react-scripts run Jest without "jest" in their own command line, so a jest-worker child counts as Jest unless
// its parent is a bundler: expo start, the React Native CLI, Metro, or Stim's own metro-host.cjs.
const BUNDLER =
  /expo[/\\]bin[/\\]cli\b|\.bin[/\\]expo\b|react-native[/\\]cli\.js|@react-native-community[/\\]cli|metro[/\\]src[/\\]cli\.js|\.bin[/\\]metro\b|metro-host\.cjs/;

function jestRunning(): string | null {
  const table = getExecutor().runFileQuiet('ps', ['-axww', '-o', 'pid=,ppid=,command='], { timeoutMs: 5000 });
  if (table === null) return 'the process list could not be read, so a running Jest cannot be ruled out';
  const rows = table.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: match[1], ppid: match[2], command: match[3] ?? '' }] : [];
  });
  const commands = new Map(rows.map((row) => [row.pid, row.command]));
  return rows.some(
    ({ ppid, command }) =>
      /\bjest\b/i.test(command.replace(/jest-worker/gi, '')) ||
      (/jest-worker[/\\]build[/\\].*processChild\.js/.test(command) && !BUNDLER.test(commands.get(ppid) ?? '')),
  )
    ? 'a Jest process is running'
    : null;
}

function ownedRealDirectory(st: { isDirectory(): boolean; uid: number }): boolean {
  return st.isDirectory() && st.uid === process.getuid?.();
}

function jestCacheOf(dir: string, names: string[]): CacheDescriptor | null {
  const configOf = (path: string) => JEST_CONFIG_ENTRY.exec(basename(path))?.[1];
  const files = names.map((name) => join(dir, name)).filter((path) => configOf(path) !== undefined);
  if (!files.length) return null;
  const configs = new Map<string | undefined, string[]>();
  for (const path of files) {
    const group = configs.get(configOf(path));
    if (group) group.push(path);
    else configs.set(configOf(path), [path]);
  }
  return {
    name: 'Jest cache',
    dir,
    files,
    prune: 'entries',
    note: `${files.length} entr(ies) in Jest's default cacheDirectory; each goes with its Jest config's last use`,
    inUse: jestRunning,
    lastUse: (entry, reread = false) => {
      let group = configs.get(configOf(entry)) ?? [];
      try {
        if (!ownedRealDirectory(lstatSync(dir)) || lstatSync(entry).isSymbolicLink()) return Infinity;
        if (reread)
          group = readdirSync(dir)
            .map((name) => join(dir, name))
            .filter((path) => configOf(path) === configOf(entry));
      } catch {
        return Infinity;
      }
      let newest = 0;
      for (const path of group) {
        try {
          const st = lstatSync(path);
          newest = Math.max(newest, st.mtimeMs, st.isDirectory() ? 0 : st.atimeMs);
        } catch {}
      }
      return newest;
    },
  };
}

function jestCache(): CacheDescriptor | null {
  const dir = jestCacheDir();
  if (!dir) return null;
  try {
    return ownedRealDirectory(lstatSync(dir)) ? jestCacheOf(dir, readdirSync(dir)) : null;
  } catch {
    return null;
  }
}

async function jestCacheAsync(): Promise<CacheDescriptor | null> {
  const dir = jestCacheDir();
  if (!dir) return null;
  try {
    return ownedRealDirectory(await lstat(dir)) ? jestCacheOf(dir, await readdir(dir)) : null;
  } catch {
    return null;
  }
}

function cachesWith(env: NodeJS.ProcessEnv, cwd: string, ...tmp: (CacheDescriptor | null)[]): CacheDescriptor[] {
  const gradle = gradleBuildCache(env, cwd);
  const gradleDir = gradle ? canonicalCacheDir(gradle.dir) : null;
  const registered = protectNestedMetroAncestors(
    suppressLegacyMetroAncestors(
      registeredCaches().map((c): CacheDescriptor =>
        Object.assign({}, c, {
          name: c.name ?? c.dir,
          note: c.note ?? 'registered',
          prune: c.prune,
          source: 'registered' as const,
        }),
      ),
    ),
  );
  const detected = [sccacheDescriptor(), compilationCache(env), gradle, ...tmp]
    .filter((c): c is CacheDescriptor => Boolean(c))
    .map((c): CacheDescriptor => Object.assign({}, c, { source: 'detected' as const }));
  return distinguishSharedNames(mergeCacheDescriptors([...registered, ...detected], gradleDir));
}

export function discoverCaches(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): CacheDescriptor[] {
  return cachesWith(env, cwd, metroFileMaps(), jestCache());
}

/** `discoverCaches` without blocking the event loop. */
export async function discoverCachesAsync(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<CacheDescriptor[]> {
  await checkStorage();
  return cachesWith(env, cwd, await metroFileMapsAsync(), await jestCacheAsync());
}

function distinguishSharedNames(caches: CacheDescriptor[]): CacheDescriptor[] {
  const counts = new Map<string, number>();
  for (const cache of caches) counts.set(cache.name, (counts.get(cache.name) ?? 0) + 1);
  const labelled = caches.map((cache) =>
    (counts.get(cache.name) ?? 0) < 2
      ? cache
      : Object.assign({}, cache, { name: `${cache.name}: ${basename(cache.dir) || cache.dir}` }),
  );
  const labels = new Map<string, number>();
  for (const cache of labelled) labels.set(cache.name, (labels.get(cache.name) ?? 0) + 1);
  return labelled.map((cache, i) =>
    (labels.get(cache.name) ?? 0) < 2 || cache === caches[i]
      ? cache
      : Object.assign({}, cache, { name: `${(caches[i] as CacheDescriptor).name}: ${cache.dir}` }),
  );
}

function suppressLegacyMetroAncestors(caches: CacheDescriptor[]): CacheDescriptor[] {
  const current = caches.filter(isCurrentMetroStore);
  return caches.filter((cache) => {
    if (!isLegacyMetroStore(cache)) return true;
    return !current.some((candidate) => isNamedMetroChild(cache.dir, candidate.dir));
  });
}

function protectNestedMetroAncestors(caches: CacheDescriptor[]): CacheDescriptor[] {
  const current = caches.filter(isCurrentMetroStore);
  return caches.map((cache) => {
    if (!isCurrentMetroStore(cache)) return cache;
    if (!current.some((candidate) => isNamedMetroChild(cache.dir, candidate.dir))) return cache;
    return Object.assign({}, cache, {
      prune: 'report-only' as const,
      note: 'named Metro store is also an override parent; report only while its child is registered',
    });
  });
}

function isLegacyMetroStore(cache: CacheDescriptor): boolean {
  return isMetroStore(cache) && cache.layout === undefined;
}

function isCurrentMetroStore(cache: CacheDescriptor): boolean {
  return isMetroStore(cache) && cache.layout === METRO_NAMED_CACHE_LAYOUT;
}

function isMetroStore(cache: CacheDescriptor): boolean {
  return (
    cache.source === 'registered' &&
    cache.name === 'Metro transform cache' &&
    cache.prune === 'entries' &&
    cache.entriesDepth === 2
  );
}

function isNamedMetroChild(parent: string, candidate: string): boolean {
  const dir = canonicalCacheDir(parent);
  const child = canonicalCacheDir(candidate);
  return dirname(child) === dir || canonicalCacheDir(dirname(candidate)) === dir;
}

function mergeCacheDescriptors(caches: CacheDescriptor[], gradleDir: string | null): CacheDescriptor[] {
  const merged: CacheDescriptor[] = [];
  for (const cache of caches) {
    const descriptor = protectGradleCache(cache, gradleDir);
    const dir = canonicalCacheDir(descriptor.dir);
    const exact = merged.findIndex((candidate) => canonicalCacheDir(candidate.dir) === dir);
    if (exact !== -1) {
      const current = merged[exact] as CacheDescriptor;
      if (pruneStrength(descriptor.prune) > pruneStrength(current.prune)) {
        merged[exact] = Object.assign({}, current, { prune: descriptor.prune, note: descriptor.note });
      }
      continue;
    }

    if (gradleDir && isGradleProtectedDescriptor(descriptor, gradleDir)) {
      const protectedAncestor = merged.some((candidate) => {
        const candidateDir = canonicalCacheDir(candidate.dir);
        return isGradleProtectedDescriptor(candidate, gradleDir) && cachePathContains(candidateDir, dir);
      });
      if (protectedAncestor) continue;
      for (let i = merged.length - 1; i >= 0; i--) {
        const candidate = merged[i] as CacheDescriptor;
        const candidateDir = canonicalCacheDir(candidate.dir);
        if (isGradleProtectedDescriptor(candidate, gradleDir) && cachePathContains(dir, candidateDir)) {
          merged.splice(i, 1);
        }
      }
    }
    merged.push(descriptor);
  }
  return merged;
}

function protectGradleCache(cache: CacheDescriptor, gradleDir: string | null): CacheDescriptor {
  if (cache.files) return cache;
  if (!gradleDir || !cachePathsOverlap(canonicalCacheDir(cache.dir), gradleDir)) return cache;
  return Object.assign({}, cache, {
    prune: 'report-only' as const,
    note: 'shared with every Gradle build; Stim never prunes or empties it as a registered cache, and only rung 9 removes it, at critical',
  });
}

function isGradleProtectedDescriptor(cache: CacheDescriptor, gradleDir: string): boolean {
  return cache.prune === 'report-only' && cachePathsOverlap(canonicalCacheDir(cache.dir), gradleDir);
}

function pruneStrength(prune: CacheDescriptor['prune']): number {
  if (prune === 'report-only') return 3;
  if (prune === 'atomic') return 2;
  return 1;
}

function cachePathsOverlap(left: string, right: string): boolean {
  return cachePathContains(left, right) || cachePathContains(right, left);
}

function cachePathContains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function canonicalCacheDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

const CACHE_SIZE_TIMEOUT_MS = 60_000;

export async function sizeCaches(caches: CacheDescriptor[], operation?: StimContext): Promise<CacheDescriptor[]> {
  return mapLimited(caches, sizeConcurrency(operation), async (cache) => {
    operation?.signal.throwIfAborted();
    if (cache.files && cache.bytes === undefined) return cache;
    const bytes =
      cache.bytes ??
      (await measuredDirectorySizeAsync(cache.dir, {
        timeoutMs: CACHE_SIZE_TIMEOUT_MS,
        operation,
        signal: operation?.signal,
      }));
    return Object.assign(
      {},
      cache,
      bytes === null ? { sizeError: 'Size unavailable: measurement failed or exceeded 60 seconds.' } : { bytes },
    );
  });
}

async function checkpoint(signal: AbortSignal): Promise<void> {
  await new Promise<void>((done) => setImmediate(done));
  signal.throwIfAborted();
}

/**
 * Removes `cache`'s entries unused for `olderThanDays`, oldest first up to `evictBytes` when given. Without `signal`
 * it runs to the end without yielding, so nothing the same thread serves can start between its protection check and
 * its removals. With `signal` it yields to the event loop before each entry and throws once the signal is aborted, so
 * a cancel stops it between entries instead of after the last one.
 */
export async function pruneCache(
  cache: CacheDescriptor,
  {
    olderThanDays,
    now = Date.now(),
    protect,
    evictBytes,
    byMtime = false,
    dryRun = false,
    signal,
    entrySizes = 'walk',
    between,
  }: {
    olderThanDays?: number;
    now?: number;
    protect?: (entry: string) => string | null;
    evictBytes?: number;
    byMtime?: boolean;
    dryRun?: boolean;
    signal?: AbortSignal;
    /**
     * How a directory entry is sized for the bytes it frees: a blocking walk with no time limit, a non-blocking walk
     * bounded like the cache size walks, or not at all (0). An entry whose bounded walk does not finish is removed and
     * ends the trim, since what it freed cannot count toward `evictBytes`.
     */
    entrySizes?: 'walk' | 'bounded' | 'none';
    /** Runs before each entry is checked again and removed: a unit boundary of the stim-daemon's disk owner. */
    between?: () => Promise<void>;
  } = {},
): Promise<{ removed: number; bytes: number; skipped: string | null; failed?: number; protectedEntries?: number }> {
  const cutoff = now - (olderThanDays as number) * 24 * 60 * 60 * 1000;

  if (cache.prune === 'report-only') {
    return { removed: 0, bytes: 0, skipped: 'report-only shared cache; Stim never deletes it' };
  }

  if (cache.prune === 'atomic') {
    return { removed: 0, bytes: 0, skipped: 'index-backed; empty it whole or not at all' };
  }

  if (!cache.files && cacheDirRefusal(cache.dir)) {
    return { removed: 0, bytes: 0, skipped: `${cache.dir} is not a directory this cache owns` };
  }
  const inUse = cache.inUse?.();
  if (inUse) return { removed: 0, bytes: 0, skipped: inUse };

  const entries = cache.files ?? entriesAtDepth(cache.dir, cache.entriesDepth ?? 1);
  const candidates: { entry: string; used: number; isDirectory: boolean; size: number }[] = [];
  let protectedEntries = 0;
  for (const entry of entries) {
    if (signal) await checkpoint(signal);
    try {
      const st = statSync(entry);
      const used = Math.max(byMtime ? st.mtimeMs : Math.max(st.atimeMs, st.mtimeMs), cache.lastUse?.(entry) ?? 0);
      if (used >= cutoff) continue;
      if (protect?.(entry)) {
        protectedEntries++;
        continue;
      }
      candidates.push({ entry, used, isDirectory: st.isDirectory(), size: st.size });
    } catch {}
  }
  if (evictBytes !== undefined) candidates.sort((a, b) => a.used - b.used);
  let removed = 0;
  let bytes = 0;
  let failed = 0;
  for (const { entry, isDirectory, size } of candidates) {
    if (evictBytes !== undefined && bytes >= evictBytes) break;
    if (signal) await checkpoint(signal);
    if (between) {
      await between();
      if (protect?.(entry)) {
        protectedEntries++;
        continue;
      }
    }
    try {
      if (!existsSync(entry) || Math.max(statSync(entry).mtimeMs, cache.lastUse?.(entry) ?? 0) >= cutoff) continue;
      const entryBytes = !isDirectory
        ? size
        : entrySizes === 'walk'
          ? directorySize(entry, { timeoutMs: 'unbounded', root: cache.dir })
          : entrySizes === 'bounded'
            ? await measuredDirectorySizeAsync(entry, {
                timeoutMs: CACHE_SIZE_TIMEOUT_MS,
                ...(signal ? { signal } : {}),
                root: cache.dir,
              })
            : 0;
      if ((cache.lastUse?.(entry, true) ?? 0) >= cutoff) continue;
      const busy = cache.inUse?.();
      if (busy) {
        if (!removed && !failed) return { removed: 0, bytes: 0, skipped: busy };
        break;
      }
      if (!dryRun) rmSync(entry, { recursive: true, force: true });
      removed++;
      if (entryBytes === null) break;
      bytes += entryBytes;
    } catch {
      failed++;
    }
  }
  return { removed, bytes, failed, skipped: null, protectedEntries };
}

export async function pruneCacheAsync(
  cache: CacheDescriptor,
  {
    olderThanDays,
    now = Date.now(),
    signal,
    operation,
    handoff,
    measureEntries = true,
  }: {
    olderThanDays: number;
    now?: number;
    signal?: AbortSignal;
    operation?: StimContext;
    handoff?: (path: string, bytes: number) => Promise<boolean>;
    measureEntries?: boolean;
  },
): Promise<{
  removed: number;
  bytes: number;
  skipped: string | null;
  failed?: number;
  pending?: number;
  pendingBytes?: number;
}> {
  if (cache.prune === 'report-only')
    return { removed: 0, bytes: 0, skipped: 'report-only shared cache; Stim never deletes it' };
  if (cache.prune === 'atomic') return { removed: 0, bytes: 0, skipped: 'index-backed; empty it whole or not at all' };
  if (!cache.files && cacheDirRefusal(cache.dir))
    return { removed: 0, bytes: 0, skipped: `${cache.dir} is not a directory this cache owns` };
  const cutoff = now - olderThanDays * 24 * 60 * 60 * 1000;
  let entries = cache.files ?? [cache.dir];
  let unlisted = 0;
  for (let depth = 0; !cache.files && depth < (cache.entriesDepth ?? 1); depth++) {
    const next: string[] = [];
    for (const parent of entries) {
      signal?.throwIfAborted();
      const names = await readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') unlisted++;
        return [];
      });
      for (const entry of names) {
        if (depth < (cache.entriesDepth ?? 1) - 1 && entry.isSymbolicLink()) continue;
        next.push(join(parent, entry.name));
      }
    }
    entries = next;
  }
  let removed = 0;
  let bytes = 0;
  let failed = unlisted;
  let pending = 0;
  let pendingBytes = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    try {
      const st = await stat(entry);
      if (Math.max(st.atimeMs, st.mtimeMs) >= cutoff) continue;
      const size = !measureEntries
        ? 0
        : st.isDirectory()
          ? await measuredDirectorySizeAsync(entry, {
              timeoutMs: CACHE_SIZE_TIMEOUT_MS,
              signal,
              operation,
              root: cache.dir,
            })
          : st.size;
      signal?.throwIfAborted();
      if ((await stat(entry)).mtimeMs >= cutoff) continue;
      signal?.throwIfAborted();
      if (st.isDirectory() && (await handoff?.(entry, size ?? 0))) {
        pending++;
        pendingBytes += size ?? 0;
        continue;
      }
      await rm(entry, { recursive: true, force: true });
      removed++;
      bytes += size ?? 0;
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      signal?.throwIfAborted();
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) failed++;
    }
  }
  signal?.throwIfAborted();
  return { removed, bytes, failed, skipped: null, ...(handoff ? { pending, pendingBytes } : {}) };
}

function entriesAtDepth(dir: string, depth: number): string[] {
  let level = [dir];
  for (let i = 0; i < depth; i++) {
    const next: string[] = [];
    for (const parent of level) {
      let names;
      try {
        names = readdirSync(parent, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of names) {
        if (i < depth - 1 && entry.isSymbolicLink()) continue;
        next.push(join(parent, entry.name));
      }
    }
    level = next;
  }
  return level;
}
