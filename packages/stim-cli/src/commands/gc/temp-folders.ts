import type { Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat as followedStat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import chalk from 'chalk';
import type { StimContext } from '@stim-cli/core';
import { configDir } from '@stim-cli/core';
import { getExecutor } from '../../exec.ts';
import { readCleanupRests } from '@stim-cli/core/state';
import { recordCleanupRest } from '../../cleanup-rests.ts';
import { formatBytes } from '../../fs-util.ts';
import { plural } from '../../command-output.ts';
import { measureTree } from '../../private-size.ts';
import { removeTemporaryEntryAsync } from '../../temporary.ts';
import { jestCacheDir } from '../../cache/caches.ts';
import { loadConfig } from '../../workspace/config.ts';
import { branchStatusAsync, repositoryHasUnpushedWorkAsync, unpushedCommitsAsync } from '../../workspace/worktree.ts';
import { answered, READ_TIMEOUT_MS } from '../../workspace/bounded-read.ts';
import { gitPath } from '../../workspace/git-read.ts';
import { runOperationFileQuiet } from '../../engine/operation-exec.ts';
import { WorkspaceProcessCleanupError } from '../../engine/workspace-process-lock.ts';
import { deviceSweepIsScoped } from './devices.ts';
import { GC_OUTPUT, type GcOutput } from './results.ts';
import { recognizedTempLeftover, temporaryRoot } from './temp-leftovers.ts';
import { TEMP_LEFTOVERS_TEST_GUARD_ENV } from './temp-leftovers-guard-env.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Entries that live as long as their app or that coordinate processes: macOS's own, and locks and pid files. macOS
 * guards what `homed` holds, and a background process that opens it can wait forever.
 */
const KEPT_NAME = /^com\.apple\.|^TemporaryItems$|^homed$|lock|\.pid$/i;
const METRO_FILE_MAP_PREFIX = 'metro-file-map-';
const SIZE_CHUNK = 500;
const SIZE_TIMEOUT_MS = 120_000;
const MAX_CHECKOUTS = 50;
const OPEN_UNLISTED = 'the open files of running processes could not be listed';
const IN_USE = 'a running process has it open or uses it as its working directory';

interface TempFolder {
  root: string;
  path: string;
  /** Allocated bytes the age walk counted. */
  bytes: number;
  willDelete: boolean;
  kept: string | null;
  /** `kept` without the path it names, so entries kept for one reason group together. */
  reason: string | null;
  /** The entry's own mtime and ctime at the scan, so deletion skips an entry written since. */
  stamp: string;
}

export interface TempFolderReport {
  roots: string[];
  olderThanDays: number;
  /** Entries untouched for `olderThanDays`; newer ones are not listed. */
  entries: TempFolder[];
  /** Per root, what deleting its entries marked for deletion frees, measured by real-size; null when unmeasured. */
  privateBytes: Record<string, number | null>;
}

interface Kept {
  at: string | null;
  reason: string;
}

interface Walk {
  bytes: number;
  fresh: boolean;
  kept: Kept | null;
  /** Each directory with a `.git` child; `repository` when that child is a directory rather than a linked worktree's file. */
  checkouts: { dir: string; repository: boolean }[];
}

const stampOf = (stat: Stats): string => `${stat.mtimeMs}:${stat.ctimeMs}`;

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : String(error);
}

function isCleanupError(error: unknown): boolean {
  return error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error);
}

/**
 * Walks `path` without following a symlink or leaving the root's filesystem `dev`, and stops at the first entry modified
 * or changed after `cutoff` (fresh). The first socket or FIFO, other filesystem or unreadable entry keeps the tree.
 */
async function walk(
  path: string,
  stat: Stats,
  cutoff: number,
  dev: number,
  signal: AbortSignal | undefined,
  state: Walk,
) {
  signal?.throwIfAborted();
  if (Math.max(stat.mtimeMs, stat.ctimeMs) > cutoff) {
    state.fresh = true;
    return;
  }
  if (stat.isSocket() || stat.isFIFO()) {
    state.kept ??= { at: path, reason: 'is a socket or pipe' };
    return;
  }
  if (stat.dev !== dev) {
    state.kept ??= { at: path, reason: 'is on another filesystem' };
    return;
  }
  state.bytes += stat.blocks * 512;
  if (!stat.isDirectory()) return;
  let names: string[];
  try {
    names = await answered(path, () => readdir(path), READ_TIMEOUT_MS, signal);
  } catch (error) {
    signal?.throwIfAborted();
    state.kept ??= { at: path, reason: `cannot be listed: ${errorCode(error)}` };
    return;
  }
  for (const name of names) {
    const child = join(path, name);
    let childStat: Stats;
    try {
      childStat = await lstat(child);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') state.kept ??= { at: child, reason: `cannot be read: ${errorCode(error)}` };
      continue;
    }
    if (name === '.git') state.checkouts.push({ dir: path, repository: childStat.isDirectory() });
    await walk(child, childStat, cutoff, dev, signal, state);
    if (state.fresh) return;
  }
}

/** The paths running processes hold open or use as their working directory, from one `lsof` or one `/proc` read. */
async function openPaths(
  operation: StimContext | undefined,
  signal: AbortSignal | undefined,
): Promise<string[] | null> {
  if (process.platform === 'linux') {
    let pids: string[];
    try {
      pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
    } catch {
      return null;
    }
    const paths: string[] = [];
    for (const pid of pids) {
      signal?.throwIfAborted();
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
      if (cwd) paths.push(cwd);
      const fds = await readdir(`/proc/${pid}/fd`).catch(() => []);
      for (const fd of fds) {
        const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => null);
        if (target?.startsWith('/')) paths.push(target);
      }
    }
    return paths;
  }
  const out = await runOperationFileQuiet(operation, getExecutor(), 'lsof', ['-nPw', '-F', 'n'], {
    timeoutMs: 30_000,
    cwd: operation?.cwd,
    signal,
  });
  if (out === null) return null;
  return out
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1));
}

function topLevelOf(path: string, roots: readonly string[]): string | null {
  for (const root of roots) {
    if (!path.startsWith(root + sep)) continue;
    const name = path.slice(root.length + 1).split(sep)[0];
    return name ? join(root, name) : null;
  }
  return null;
}

/** The top-level entries of `roots` that hold a path from `openPaths`, or null when it fails. */
async function openEntries(
  roots: readonly string[],
  operation: StimContext | undefined,
  signal: AbortSignal | undefined,
): Promise<Set<string> | null> {
  const paths = await openPaths(operation, signal);
  return paths && new Set(paths.flatMap((held) => topLevelOf(held, roots) ?? []));
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

function inside(parent: string, path: string): boolean {
  return path === parent || path.startsWith(parent + sep);
}

async function checkoutKept(
  entry: string,
  { dir, repository }: Walk['checkouts'][number],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const options = { env, signal };
  try {
    const status = await branchStatusAsync(dir, options);
    if (!status) return 'is a git checkout git cannot read';
    if (status.dirty) return 'is a git checkout with uncommitted changes';
    const common = repository || (await gitPath(dir, ['--path-format=absolute', '--git-common-dir'], env, signal));
    if (!common) return 'is a git checkout whose repository could not be found';
    if (common === true || inside(entry, await canonical(common))) {
      const unpushed = await repositoryHasUnpushedWorkAsync(dir, options);
      if (unpushed === null) return 'is a git repository whose unpushed work could not be checked';
      return unpushed ? 'is a git repository with commits on no remote' : null;
    }
    const unpushed = await unpushedCommitsAsync(dir, options, status);
    if (unpushed === null) return 'is a git checkout whose unpushed commits could not be checked';
    return unpushed.length ? `is a git checkout with ${plural(unpushed.length, 'unpushed commit')}` : null;
  } catch (error) {
    if (isCleanupError(error)) throw error;
    signal?.throwIfAborted();
    return `is a git checkout git did not answer for: ${errorCode(error)}`;
  }
}

/** The first git checkout anywhere in the entry with uncommitted or unpushed work; past `MAX_CHECKOUTS`, the entry. */
async function gitKept(
  path: string,
  checkouts: Walk['checkouts'],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<Kept | null> {
  if (checkouts.length > MAX_CHECKOUTS) return { at: path, reason: `holds more than ${MAX_CHECKOUTS} git checkouts` };
  const entry = await canonical(path);
  for (const checkout of checkouts) {
    const reason = await checkoutKept(entry, checkout, env, signal);
    if (reason) return { at: checkout.dir, reason };
  }
  return null;
}

async function measurePrivate(root: string, paths: readonly string[], operation?: StimContext): Promise<number | null> {
  let total = 0;
  for (let index = 0; index < paths.length; index += SIZE_CHUNK) {
    const size = await measureTree(root, {
      timeoutMs: SIZE_TIMEOUT_MS,
      operation,
      targets: paths.slice(index, index + SIZE_CHUNK),
    });
    if (size?.privateBytes === null || size?.privateBytes === undefined || size.partial) return null;
    total += size.privateBytes;
  }
  return total;
}

/** `$TMPDIR` and `/tmp`, resolved; never the run's own TMPDIR or the real `/tmp` from a test. */
async function defaultRoots(env: NodeJS.ProcessEnv): Promise<string[]> {
  const roots = new Set<string>();
  for (const root of [temporaryRoot(env), '/tmp']) {
    const real = await realpath(root).catch(() => null);
    if (real) roots.add(real);
  }
  return [...roots];
}

async function guardedRoots(roots: readonly string[]): Promise<string[]> {
  const guarded = process.env[TEMP_LEFTOVERS_TEST_GUARD_ENV];
  if (!guarded) return [...roots];
  const realTmp = await realpath('/tmp').catch(() => '/tmp');
  return roots.filter((root) => root !== guarded && root !== realTmp);
}

/**
 * The user's own top-level entries in `$TMPDIR` and `/tmp` (macOS: `/private/tmp`) whose whole tree is untouched, by
 * mtime and ctime, for `olderThanDays`. Each is marked for deletion unless a running process has something in it open or
 * as its working directory, it holds a socket or pipe, crosses onto another filesystem or cannot be read, or it is a git
 * checkout with uncommitted or unpushed work. Entries the TMPDIR leftovers, Metro file maps and Jest's cache manage,
 * macOS's `com.apple.*` and `TemporaryItems`, lock and pid files, symlinks, sockets and other users' entries are never
 * listed. Null with STIM_HOME set, on Windows, and with `olderThanDays` 0.
 */
export async function collectTempFolders({
  olderThanDays,
  now = Date.now(),
  env = process.env,
  roots,
  measure = true,
  rests = false,
  signal,
  operation,
}: {
  olderThanDays: number;
  now?: number;
  env?: NodeJS.ProcessEnv;
  roots?: readonly string[];
  /** False skips the real-size pass, for a caller that deletes rather than reports. */
  measure?: boolean;
  /** Leaves out, unread, each entry a delete failed on in the last day and that has not changed since. */
  rests?: boolean;
  signal?: AbortSignal;
  operation?: StimContext;
}): Promise<TempFolderReport | null> {
  if (process.platform === 'win32' || deviceSweepIsScoped(env) || !(olderThanDays > 0)) return null;
  const swept = await guardedRoots(roots ?? (await defaultRoots(env)));
  if (!swept.length) return null;
  const uid = process.getuid?.();
  const cutoff = now - olderThanDays * DAY_MS;
  const managed = await Promise.all(
    [configDir(), ...Object.keys(loadConfig()?.projects ?? {}), jestCacheDir()].flatMap((path) =>
      path ? [canonical(path)] : [],
    ),
  );
  const resting = rests ? readCleanupRests() : {};
  let open: Set<string> | null | undefined;
  const report: TempFolderReport = { roots: swept, olderThanDays, entries: [], privateBytes: {} };
  for (const root of swept) {
    let names: string[];
    let dev: number;
    try {
      dev = (await followedStat(root)).dev;
      names = await readdir(root);
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    for (const name of names.toSorted()) {
      const path = join(root, name);
      const stat = await lstat(path).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) continue;
      if ((uid !== undefined && stat.uid !== uid) || KEPT_NAME.test(name) || name.startsWith(METRO_FILE_MAP_PREFIX))
        continue;
      if (resting[path]?.mark === stampOf(stat)) continue;
      if (await recognizedTempLeftover(path, name, stat)) continue;
      const scan: Walk = { bytes: 0, fresh: false, kept: null, checkouts: [] };
      await walk(path, stat, cutoff, dev, signal, scan);
      if (scan.fresh) continue;
      if (open === undefined) open = await openEntries(swept, operation, signal);
      const project = managed.find((dir) => inside(path, dir) || inside(dir, path));
      const kept =
        scan.kept ??
        (project ? { at: project, reason: 'it holds or is inside a folder Stim manages' } : null) ??
        (open === null ? { at: null, reason: OPEN_UNLISTED } : open.has(path) ? { at: null, reason: IN_USE } : null) ??
        (await gitKept(path, scan.checkouts, env, signal));
      report.entries.push({
        root,
        path,
        bytes: scan.bytes,
        willDelete: kept === null,
        kept: kept?.at ? `${kept.at} ${kept.reason}` : (kept?.reason ?? null),
        reason: kept?.reason ?? null,
        stamp: stampOf(stat),
      });
    }
  }
  for (const root of measure ? swept : []) {
    const deleting = report.entries
      .filter((entry) => entry.root === root && entry.willDelete)
      .map((entry) => entry.path);
    report.privateBytes[root] = deleting.length ? await measurePrivate(root, deleting, operation) : 0;
  }
  return report;
}

/** The bytes deleting the marked entries frees: real-size's private bytes, or the allocated bytes the walk counted. */
export function tempFolderBytes(report: TempFolderReport, root?: string): number {
  return (root === undefined ? report.roots : [root]).reduce(
    (sum, each) =>
      sum +
      (report.privateBytes[each] ??
        report.entries
          .filter((entry) => entry.root === each && entry.willDelete)
          .reduce((rootSum, entry) => rootSum + entry.bytes, 0)),
    0,
  );
}

export function tempFolderSection(report: TempFolderReport | null | undefined): {
  roots: string[];
  olderThanDays: number;
  count: number;
  deleteCount: number;
  deleteBytes: number;
  kept: { reason: string; count: number }[];
} | null {
  if (!report) return null;
  const kept = new Map<string, number>();
  for (const entry of report.entries) if (entry.reason) kept.set(entry.reason, (kept.get(entry.reason) ?? 0) + 1);
  return {
    roots: report.roots,
    olderThanDays: report.olderThanDays,
    count: report.entries.length,
    deleteCount: report.entries.filter((entry) => entry.willDelete).length,
    deleteBytes: tempFolderBytes(report),
    kept: [...kept].map(([reason, count]) => ({ reason, count })),
  };
}

/** Deletes what a fresh `collectTempFolders` of `roots` marks for deletion. Returns the bytes freed and the failures. */
export async function deleteTempFolders(
  options: Parameters<typeof collectTempFolders>[0],
  output: GcOutput = GC_OUTPUT,
): Promise<{ count: number; bytes: number; failures: number }> {
  const report = await collectTempFolders({ ...options, measure: false });
  const done = { count: 0, bytes: 0, failures: 0 };
  const deleting = report?.entries.filter((entry) => entry.willDelete) ?? [];
  if (!report || !deleting.length) return done;
  const open = await openEntries(report.roots, options.operation, options.signal);
  if (!open) {
    output.record('tempFolder', 'kept', report.roots.join(', '), { detail: OPEN_UNLISTED });
    return done;
  }
  for (const entry of deleting) {
    if (open.has(entry.path)) {
      output.record('tempFolder', 'kept', entry.path, { bytes: entry.bytes, detail: IN_USE });
      continue;
    }
    try {
      const stat = await lstat(entry.path);
      if (stat.isSymbolicLink() || stampOf(stat) !== entry.stamp) {
        output.record('tempFolder', 'kept', entry.path, { bytes: entry.bytes, detail: 'it changed since the scan' });
        continue;
      }
      await removeTemporaryEntryAsync(entry.path, options.signal);
      done.count++;
      done.bytes += entry.bytes;
    } catch (error) {
      if (isCleanupError(error)) throw error;
      options.signal?.throwIfAborted();
      if (errorCode(error) === 'ENOENT') continue;
      done.failures++;
      const left = await lstat(entry.path).catch(() => null);
      if (left) recordCleanupRest(entry.path, stampOf(left));
      const detail = error instanceof Error ? error.message : String(error);
      output.log(chalk.red(`Could not delete ${entry.path}: ${detail}`));
      output.record('tempFolder', 'failed', entry.path, { bytes: entry.bytes, detail });
    }
  }
  if (done.count) {
    const roots = report.roots.join(', ');
    output.log(
      chalk.green(
        `Deleted ${plural(done.count, 'old temp entry', 'old temp entries')} (${formatBytes(done.bytes)}) in ${roots}`,
      ),
    );
    output.record('tempFolder', 'done', report.roots.join(', '), {
      bytes: done.bytes,
      detail: `${plural(done.count, 'entry', 'entries')} untouched for ${plural(report.olderThanDays, 'day')} deleted`,
    });
  }
  return done;
}
