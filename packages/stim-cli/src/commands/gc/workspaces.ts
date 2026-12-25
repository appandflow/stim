import { removeTree } from '../../engine/remove-tree.ts';
import { closeSync, existsSync, lstatSync, openSync, readSync, readdirSync, rmdirSync, rmSync, statSync } from 'fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'path';
import chalk from 'chalk';
import { answered, READ_TIMEOUT_MS, Unanswered } from '../../workspace/bounded-read.ts';
import {
  addSize,
  formatBytes,
  formatSize,
  isOnMountedVolume,
  listMountedVolumes,
  measureDirectoryAsync,
  measuredDirectorySizeAsync,
  type DirectorySize,
} from '../../fs-util.ts';
import {
  agentDeviceStateDirsIn,
  ifStorage,
  isJsonObject,
  lastNativeUseFrom,
  readJsonFile,
  removedOutputRecord,
  storedOutputsRoot,
} from '@stim-cli/core/state';
import { getConfigDir, isPathPrefix, loadConfig } from '../../workspace/config.ts';
import { agentDeviceDaemon } from '../../devices/activity.ts';
import { teardownOwnedBrowser } from '../../devices/teardown.ts';
import { clearFreeClaimSet, describeClaimProblem, readClaimSet } from '../../ownership-claim.ts';
import { emptyWorkspaceDir, workspaceInUse, workspaceInUseAsync, withIdleWorkspace } from '../../workspace/in-use.ts';
import { workspaceName } from '../../workspace/paths.ts';
import { removedStoredOutputs, removeStoredOutput, STORED_OUTPUT_KEPT } from '../../workspace/stored-outputs.ts';
import { readWorkspaceState, workspaceLastUsed } from '../../workspace/workspace-state.ts';
import { existingBuildDirKindsAsync, regenerableDirProblem } from '../../workspace/regenerable-dirs.ts';
import { deleteCargoTarget } from '../../workspace/cargo-target.ts';
import { workspaceBuildInProgress } from './idle.ts';
import { mapLimited, sizeConcurrency } from './limited.ts';
import { canonicalPath } from './paths.ts';
import { lockReason, worktreeLock, worktreeLockAsync, type WorktreeLock } from '../../workspace/worktree.ts';
import type { GcSkip } from './types.ts';
import { GC_OUTPUT, type GcOutput } from './results.ts';
import type { StimContext } from '@stim-cli/core';
import { WorkspaceProcessCleanupError } from '../../engine/workspace-process-lock.ts';

/** What a directory without `workspace.json` holds when every entry is a leftover of a removed workspace. */
interface WorkspaceResidue {
  projectRoot: string | null;
  empty: boolean;
  blocked: string | null;
}

export interface WorkspaceDirEntry {
  dir: string;
  projectRoot: string | null;
  problem: string | null;
  residue?: WorkspaceResidue;
}

export interface OrphanedWorkspace {
  dir: string;
  projectRoot: string | null;
  residue?: true;
  /** `dir` is the build output in the storage directory of a workspace that was removed while that could not be used. */
  stored?: true;
  bytes?: number | null;
  /** The part of `bytes` that is in the storage directory. */
  storedBytes?: number | null;
}

const RESIDUE_FILES: readonly string[] = ['log-error-index.json', 'ended-agents.json'];
const RESIDUE_LOCKS: readonly string[] = ['metadata.lock', 'ended-agents.lock'];
const MAINTENANCE_LOGS: readonly string[] = ['maintenance.ndjson', 'maintenance.ndjson.1'];
const FIRST_RECORD_BYTES = 64 * 1024;
const NATIVE_RUN_LOCK_DIR = 'native-run.lock';

function firstWorkspaceField(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(FIRST_RECORD_BYTES);
    const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
    const record: unknown = JSON.parse(text.split('\n')[0] ?? '');
    return isJsonObject(record) && typeof record.workspace === 'string' ? record.workspace : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const blocked = (reason: string): WorkspaceResidue => ({ projectRoot: null, empty: false, blocked: reason });
const lockOf = (entry: string) => entry.replace(/\.claims$/, '');

/**
 * Reads the leftovers of a directory that has no `workspace.json`. `blocked` names the first thing that makes the
 * directory something other than residue; `projectRoot` is the root its maintenance log names, only when that root
 * maps to the directory name. `held` lists lock names the caller holds in the directory itself.
 */
function inspectWorkspaceResidue(dir: string, held: readonly string[] = []): WorkspaceResidue {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((entry) => !held.some((lock) => entry === lock || entry === `${lock}.claims`));
  } catch (error) {
    return blocked(`it cannot be listed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const locks = new Set(entries.filter((entry) => RESIDUE_LOCKS.includes(lockOf(entry))).map(lockOf));
  for (const entry of entries) {
    if (entry === NATIVE_RUN_LOCK_DIR) {
      const survey = readClaimSet(join(dir, entry));
      if (survey.live.length) return blocked(`${entry} is held`);
      if (survey.unresolved[0])
        return blocked(`${entry} cannot be resolved: ${describeClaimProblem(survey.unresolved[0])}`);
      continue;
    }
    if (RESIDUE_LOCKS.includes(lockOf(entry)) || RESIDUE_FILES.includes(entry)) continue;
    if (agentDeviceStateDirsIn(dir).includes(join(dir, entry))) {
      const daemons = [join(dir, entry), join(dir, entry, 'web')].map((each) => agentDeviceDaemon(each));
      if (daemons.some((daemon) => daemon !== 'none' && daemon !== 'dead'))
        return blocked('its agent-device daemon may be running');
      continue;
    }
    if (entry === 'logs') {
      let logs: string[];
      try {
        logs = readdirSync(join(dir, entry));
      } catch {
        return blocked('its logs directory cannot be listed');
      }
      const other = logs.find((log) => !MAINTENANCE_LOGS.includes(log));
      if (other) return blocked(`its logs directory holds ${other}`);
      continue;
    }
    return blocked(`it holds ${entry}`);
  }
  for (const lock of locks) {
    const survey = readClaimSet(join(dir, `${lock}.claims`));
    if (survey.live.length) return blocked(`${lock} is held`);
    if (survey.unresolved[0]) return blocked(`${lock} cannot be resolved: ${survey.unresolved[0].reason}`);
  }
  const named = new Set(
    MAINTENANCE_LOGS.map((log) => firstWorkspaceField(join(dir, 'logs', log))).filter(
      (root): root is string => root !== null,
    ),
  );
  if (named.size > 1) return blocked('its maintenance logs name different project roots');
  const [root] = named;
  if (root !== undefined && (!isAbsolute(root) || workspaceName(root) !== basename(dir))) {
    return blocked(`its maintenance log names ${root}, whose workspace directory has another name`);
  }
  return { projectRoot: root ?? null, empty: entries.every((entry) => entry === NATIVE_RUN_LOCK_DIR), blocked: null };
}

function workspacesRoot(): string {
  return join(getConfigDir(), 'workspaces');
}

export function isInsideWorkspaces(dir: string): boolean {
  return [workspacesRoot(), ifStorage(storedOutputsRoot)].some((root) => {
    if (root === null) return false;
    const rel = relative(canonicalPath(root), canonicalPath(dir));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  });
}

function readRecordedRoot(dir: string, name: string): Pick<WorkspaceDirEntry, 'projectRoot' | 'problem' | 'residue'> {
  let parsed: unknown;
  try {
    parsed = readJsonFile(join(dir, 'workspace.json'));
  } catch (error) {
    return unreadableRecordedRoot(error, dir);
  }
  return recordedRoot(parsed, name);
}

function unreadableRecordedRoot(
  error: unknown,
  dir: string,
): Pick<WorkspaceDirEntry, 'projectRoot' | 'problem' | 'residue'> {
  const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  return {
    projectRoot: null,
    problem: missing ? 'it has no workspace.json' : 'its workspace.json does not parse',
    ...(missing ? { residue: inspectWorkspaceResidue(dir) } : {}),
  };
}

function recordedRoot(parsed: unknown, name: string): Pick<WorkspaceDirEntry, 'projectRoot' | 'problem'> {
  const projectRoot = isJsonObject(parsed) ? parsed.projectRoot : undefined;
  if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) {
    return { projectRoot: null, problem: 'its workspace.json records no absolute project root' };
  }
  if (workspaceName(projectRoot) !== name) {
    return {
      projectRoot: null,
      problem: `its workspace.json records ${projectRoot}, whose workspace directory has another name`,
    };
  }
  return { projectRoot, problem: null };
}

export function listWorkspaceDirs(): WorkspaceDirEntry[] {
  const root = workspacesRoot();
  let names: string[];
  try {
    names = readdirSync(root).toSorted();
  } catch {
    return [];
  }
  const entries: WorkspaceDirEntry[] = [];
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    entries.push({ dir, ...readRecordedRoot(dir, name) });
  }
  return entries;
}

async function listWorkspaceDirsAsync(signal?: AbortSignal): Promise<WorkspaceDirEntry[]> {
  signal?.throwIfAborted();
  const root = workspacesRoot();
  let names: string[];
  try {
    names = (await readdir(root)).toSorted();
  } catch {
    signal?.throwIfAborted();
    return [];
  }
  const entries: WorkspaceDirEntry[] = [];
  for (const name of names) {
    signal?.throwIfAborted();
    const dir = join(root, name);
    try {
      if (!(await stat(dir)).isDirectory()) continue;
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    signal?.throwIfAborted();
    let recorded: Pick<WorkspaceDirEntry, 'projectRoot' | 'problem' | 'residue'>;
    try {
      recorded = recordedRoot(JSON.parse(await readFile(join(dir, 'workspace.json'), 'utf8')), name);
    } catch (error) {
      signal?.throwIfAborted();
      recorded = unreadableRecordedRoot(error, dir);
    }
    signal?.throwIfAborted();
    entries.push({ dir, ...recorded });
  }
  return entries;
}

export function classifyWorkspaceDirs(
  entries: readonly WorkspaceDirEntry[],
  {
    registryKeys,
    exists,
    isMounted,
    inUse,
  }: {
    registryKeys: readonly string[];
    exists: (path: string) => boolean | null;
    isMounted: (path: string) => boolean;
    inUse: (root: string) => string[];
  },
): { orphaned: OrphanedWorkspace[]; skipped: GcSkip[] } {
  const orphaned: OrphanedWorkspace[] = [];
  const skipped: GcSkip[] = [];
  for (const { dir, projectRoot: recorded, problem, residue } of entries) {
    const leftover = recorded === null ? residue : undefined;
    if (recorded === null && (!leftover || leftover.blocked !== null)) {
      const why = leftover?.blocked ? `${problem}; ${leftover.blocked}` : (problem ?? 'unknown project root');
      skipped.push({ dir, reason: `workspace directory not resolved: ${why}` });
      continue;
    }
    const projectRoot = recorded ?? leftover?.projectRoot ?? null;
    if (projectRoot === null) {
      if (leftover?.empty) orphaned.push({ dir, projectRoot: null, residue: true });
      else skipped.push({ dir, reason: 'workspace directory not resolved: its leftovers name no project root' });
      continue;
    }
    const present = exists(projectRoot);
    if (present === null) {
      skipped.push({ dir, reason: `cannot tell whether its project root ${projectRoot} still exists` });
      continue;
    }
    if (present) continue;
    if (registryKeys.some((key) => isPathPrefix(projectRoot, key))) continue;
    if (!isMounted(projectRoot)) {
      skipped.push({ dir, reason: `the volume of its project root ${projectRoot} is not mounted` });
      continue;
    }
    const reasons = inUse(projectRoot);
    if (reasons.length) {
      skipped.push({ dir, reason: `its project root ${projectRoot} is gone, but ${reasons.join('; ')}` });
      continue;
    }
    orphaned.push({ dir, projectRoot, ...(leftover ? { residue: true as const } : {}) });
  }
  return { orphaned, skipped };
}

function rootPresence(path: string): boolean | null {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : null;
  }
}

export async function rootPresenceAsync(path: string, signal?: AbortSignal): Promise<boolean | null> {
  try {
    await answered(path, () => lstat(path), READ_TIMEOUT_MS, signal);
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Unanswered) return null;
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : null;
  }
}

export function workspaceDirRemoved(dir: string): boolean {
  return (
    existsSync(workspacesRoot()) &&
    canonicalPath(dirname(dir)) === canonicalPath(workspacesRoot()) &&
    rootPresence(dir) === false
  );
}

export async function collectOrphanedWorkspaces(
  registryKeys: readonly string[],
  mountedVolumes: string[],
  { measure = true, operation }: { measure?: boolean; operation?: StimContext } = {},
): Promise<ReturnType<typeof classifyWorkspaceDirs>> {
  const classified: ReturnType<typeof classifyWorkspaceDirs> = { orphaned: [], skipped: [] };
  for (const entry of await listWorkspaceDirsAsync(operation?.signal)) {
    operation?.signal.throwIfAborted();
    const targetRoot = entry.projectRoot ?? (entry.residue?.blocked === null ? entry.residue.projectRoot : null);
    const present =
      targetRoot && isAbsolute(targetRoot) ? await rootPresenceAsync(targetRoot, operation?.signal) : undefined;
    const current = classifyWorkspaceDirs([entry], {
      registryKeys,
      exists: (path) => (path === targetRoot && present !== undefined ? present : rootPresence(path)),
      isMounted: (path) => isOnMountedVolume(path, mountedVolumes),
      inUse: () => [],
    });
    classified.skipped.push(...current.skipped);
    for (const orphan of current.orphaned) {
      if (orphan.projectRoot === null) {
        classified.orphaned.push(orphan);
        continue;
      }
      const reasons = operation
        ? await workspaceInUseAsync(orphan.projectRoot, {}, operation.signal, operation)
        : workspaceInUse(orphan.projectRoot);
      if (reasons.length)
        classified.skipped.push({
          dir: orphan.dir,
          reason: `its project root ${orphan.projectRoot} is gone, but ${reasons.join('; ')}`,
        });
      else classified.orphaned.push(orphan);
    }
  }
  for (const { dir, projectRoot } of removedStoredOutputs())
    classified.orphaned.push({ dir, projectRoot, stored: true });
  if (!measure) return classified;
  const count = classified.orphaned.length;
  const sizes = await outputBytes(
    [
      ...classified.orphaned.map(({ dir }) => [dir]),
      ...classified.orphaned.map(({ dir, stored, residue }) => (stored || residue ? [] : storedOutputFolder(dir))),
    ],
    SIZE_TIMEOUT_MS,
    operation?.signal,
    operation,
  );
  const orphaned = classified.orphaned.map((entry, index) => {
    const own = sizes[index] ?? null;
    const storedBytes = sizes[count + index] ?? null;
    return Object.assign({}, entry, {
      bytes: own === null || storedBytes === null ? null : own + storedBytes,
      storedBytes,
    });
  });
  return { orphaned, skipped: classified.skipped };
}

const REBUILD_COST: string =
  'The next build of an unchanged app installs from the shared build cache; after a native change the ' +
  'compilation cache speeds the rebuild, but on React Native 0.86 Swift does not use it (explicit modules ' +
  'are off), so that build recompiles Swift. The next stim macos in a cleared workspace is a full Swift build.';

/** How long after its last ios, android or macos run a workspace keeps its build outputs. */
const LIGHTEN_AFTER_MS = 15 * 60_000;

const BUILD_CHECKS = { devServer: false, hosted: false, managedLocks: false } as const;
const BUILD_IN_PROGRESS = 'a build is in progress';

/** Why the build outputs of the workspace at `root` are in use: it is building or running a macOS app. */
export function workspaceBuildReasons(root: string, { nativeRun = true }: { nativeRun?: boolean } = {}): string[] {
  const reasons = workspaceInUse(root, { ...BUILD_CHECKS, nativeRun });
  return workspaceBuildInProgress(root) ? [...reasons, BUILD_IN_PROGRESS] : reasons;
}

export async function workspaceBuildReasonsAsync(
  root: string,
  signal: AbortSignal,
  operation?: StimContext,
  { nativeRun = true }: { nativeRun?: boolean } = {},
): Promise<string[]> {
  const reasons = await workspaceInUseAsync(root, { ...BUILD_CHECKS, nativeRun }, signal, operation);
  return workspaceBuildInProgress(root) ? [...reasons, BUILD_IN_PROGRESS] : reasons;
}

async function inTreeBuildDirs(root: string, signal?: AbortSignal): Promise<string[]> {
  const dirs: string[] = [];
  let found: BuildDirKinds;
  try {
    found = await existingBuildDirKindsAsync(root, signal);
  } catch {
    signal?.throwIfAborted();
    return dirs;
  }
  for (const path of found.dirs) if (!(await buildDirProblem(root, path, found, signal))) dirs.push(path);
  return dirs;
}

type BuildDirKinds = Awaited<ReturnType<typeof existingBuildDirKindsAsync>>;

function buildDirProblem(root: string, path: string, { declared }: BuildDirKinds, signal?: AbortSignal) {
  return regenerableDirProblem(root, path, signal, declared?.dirs.includes(path) ? declared : {});
}

const WORKSPACE_OUTPUT_DIRS: readonly string[] = [
  'derived-data',
  'gradle-build',
  'plugin-build',
  'android-cas',
  'cache-provider',
  'js-swap-tmp',
];

/** Why a workspace whose last ios, android or macos run was at `nativeUsed` keeps its build outputs, or null. */
export function recentNativeUseReason(nativeUsed: number, now: number): string | null {
  return now - nativeUsed < LIGHTEN_AFTER_MS
    ? `ran ios, android or macos within the last ${LIGHTEN_AFTER_MS / 60_000} minutes`
    : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export type WorkspaceKeptCode =
  | 'unresolved'
  | 'locked'
  | 'lock-unknown'
  | 'in-use'
  | 'last-use-unknown'
  | 'recently-used';

export function keptByLock(entry: Pick<WorkspaceOutputs, 'keptCode'>): boolean {
  return entry.keptCode === 'locked' || entry.keptCode === 'lock-unknown';
}

export interface WorkspaceOutputs {
  dir: string;
  projectRoot: string | null;
  /** The project's own build directories (android/app/build and the like) cleared with the outputs. */
  inTreeDirs: string[];
  bytes: number | null;
  idleDays: number | null;
  willClear: boolean;
  keptCode: WorkspaceKeptCode | null;
  keptReason: string | null;
}

export interface WorkspaceOutputsReport {
  root: string;
  workspaces: WorkspaceOutputs[];
}

export function planWorkspaceOutputs(
  entries: readonly (WorkspaceDirEntry & {
    inTreeDirs?: string[];
    bytes: number | null;
    lastUsed: number;
    nativeUsed: number;
    inUse: string[];
    lock?: WorktreeLock | null;
  })[],
  { olderThan, now }: { olderThan: number | null; now: number },
): WorkspaceOutputs[] {
  return entries.map(({ dir, projectRoot, problem, inTreeDirs = [], bytes, lastUsed, nativeUsed, inUse, lock }) => {
    const recentNative = recentNativeUseReason(nativeUsed, now);
    const idleDays = Number.isFinite(lastUsed) ? Math.max(0, Math.floor((now - lastUsed) / DAY_MS)) : null;
    const [keptCode, keptReason]: [WorkspaceKeptCode | null, string | null] =
      projectRoot === null
        ? ['unresolved', `workspace directory not resolved: ${problem ?? 'unknown project root'}`]
        : lock
          ? [lock === 'locked' ? 'locked' : 'lock-unknown', lockReason(lock)]
          : inUse.length
            ? ['in-use', `in use: ${inUse.join('; ')}`]
            : recentNative
              ? ['recently-used', recentNative]
              : olderThan === null
                ? [null, null]
                : idleDays === null
                  ? ['last-use-unknown', 'its last use is unknown']
                  : idleDays < olderThan
                    ? ['recently-used', `used ${idleDays}d ago, within ${olderThan} days`]
                    : [null, null];
    return { dir, projectRoot, inTreeDirs, bytes, idleDays, willClear: keptCode === null, keptCode, keptReason };
  });
}

const SIZE_TIMEOUT_MS = 60_000;

const gitRead = (operation?: StimContext, signal?: AbortSignal) => ({
  env: operation?.env,
  signal: signal ?? operation?.signal,
  declareFor: operation,
});

/** The folder of the workspace directory `dir` in the storage directory, when it exists and can be used. */
function storedOutputFolder(dir: string, root = ifStorage(storedOutputsRoot)): string[] {
  if (root === null) return [];
  const folder = join(root, basename(dir));
  return existsSync(folder) ? [folder] : [];
}

/**
 * The regenerable build outputs Stim keeps for a workspace, in its workspace directory and in the storage directory.
 * `storedRoot` is `storedOutputsRoot()` a caller resolved once for many workspaces, null while it cannot be used.
 */
export function workspaceOutputPaths(dir: string, storedRoot?: string | null): string[] {
  return [dir, ...storedOutputFolder(dir, storedRoot)].flatMap(outputPathsIn);
}

function outputPathsIn(dir: string): string[] {
  const paths = WORKSPACE_OUTPUT_DIRS.map((name) => join(dir, name)).filter((path) => existsSync(path));
  const macos = join(dir, 'macos');
  try {
    if (!lstatSync(macos).isDirectory()) return paths;
    for (const entry of readdirSync(macos, { withFileTypes: true })) {
      if (
        entry.name === 'build' ||
        entry.name.endsWith('.app') ||
        (entry.name.startsWith('staging-') && entry.isDirectory())
      ) {
        paths.push(join(macos, entry.name));
      }
    }
  } catch {}
  return paths;
}

async function outputBytes(
  entries: readonly (readonly string[])[],
  timeoutMs: number,
  signal?: AbortSignal,
  operation?: StimContext,
  between?: () => Promise<void>,
): Promise<(number | null)[]> {
  const sizes = await mapLimited(
    entries.flatMap((paths, index) => paths.map((path) => ({ path, index }))),
    sizeConcurrency(operation),
    async ({ path, index }) => {
      await between?.();
      return { index, size: await measuredDirectorySizeAsync(path, { timeoutMs, signal, operation }) };
    },
  );
  return entries.map((_, index) => {
    const own = sizes.filter((size) => size.index === index).map((size) => size.size);
    return own.includes(null) ? null : own.reduce<number>((total, size) => total + (size ?? 0), 0);
  });
}

interface WorkspaceOutputsOptions {
  olderThan: number | null;
  now: number;
  exclude?: readonly string[];
  only?: string;
  measure?: boolean;
  sizeTimeoutMs?: number;
  signal?: AbortSignal;
  operation?: StimContext;
  /** Runs before each walk: a unit boundary of the stim-daemon's disk owner. */
  between?: () => Promise<void>;
  /**
   * Lighten workspaces for `stim gc`: include the project's in-tree build directories, keep only a workspace
   * that is building or ran a native command within LIGHTEN_AFTER_MS, and ignore its dev server and devices.
   */
  lighten?: boolean;
}

export function collectWorkspaceOutputs(
  options: WorkspaceOutputsOptions & { measure: false; signal?: undefined },
): WorkspaceOutputsReport;
export function collectWorkspaceOutputs(options: WorkspaceOutputsOptions): Promise<WorkspaceOutputsReport>;
export function collectWorkspaceOutputs({
  olderThan,
  now,
  exclude = [],
  only,
  measure = true,
  sizeTimeoutMs = SIZE_TIMEOUT_MS,
  signal,
  operation,
  between,
  lighten = false,
}: WorkspaceOutputsOptions): WorkspaceOutputsReport | Promise<WorkspaceOutputsReport> {
  const mountedVolumes = listMountedVolumes();
  const outputEntries = (entries: WorkspaceDirEntry[], inTree: ReadonlyMap<string, string[]> = new Map()) =>
    entries
      .filter((entry) => !exclude.includes(entry.dir))
      .filter(
        (entry) => only === undefined || (entry.projectRoot !== null && canonicalPath(entry.projectRoot) === only),
      )
      .filter((entry) => entry.projectRoot === null || isOnMountedVolume(entry.projectRoot, mountedVolumes))
      .map((entry) => {
        const inTreeDirs = inTree.get(entry.dir) ?? [];
        return Object.assign({}, entry, { inTreeDirs, paths: [...workspaceOutputPaths(entry.dir), ...inTreeDirs] });
      })
      .filter((entry) => entry.paths.length > 0);
  const report = (
    sizes: (WorkspaceDirEntry & {
      inTreeDirs: string[];
      bytes: number | null;
      inUse: string[];
      lock: WorktreeLock | null;
    })[],
  ): WorkspaceOutputsReport => ({
    root: workspacesRoot(),
    workspaces: planWorkspaceOutputs(
      sizes.map((entry) =>
        Object.assign({}, entry, {
          lastUsed: entry.projectRoot === null ? NaN : workspaceLastUsed(entry.projectRoot),
          nativeUsed:
            lighten && entry.projectRoot !== null ? lastNativeUseFrom(readWorkspaceState(entry.projectRoot)) : NaN,
        }),
      ),
      { olderThan, now },
    ),
  });
  const inUseOf = (root: string) => (lighten ? workspaceBuildReasons(root) : workspaceInUse(root));
  if (!measure && !signal)
    return report(
      outputEntries(listWorkspaceDirs()).map(({ paths: _paths, ...entry }) =>
        Object.assign({}, entry, {
          bytes: null,
          inUse: entry.projectRoot === null ? [] : inUseOf(entry.projectRoot),
          lock: entry.projectRoot === null ? null : worktreeLock(entry.projectRoot),
        }),
      ),
    );
  return (async () => {
    const sizes: (WorkspaceDirEntry & {
      inTreeDirs: string[];
      bytes: number | null;
      inUse: string[];
      lock: WorktreeLock | null;
    })[] = [];
    const listed = await listWorkspaceDirsAsync(signal);
    const reachable: WorkspaceDirEntry[] = [];
    for (const entry of listed) {
      signal?.throwIfAborted();
      if (exclude.includes(entry.dir)) continue;
      if (entry.projectRoot !== null && (await rootPresenceAsync(entry.projectRoot, signal)) === null) continue;
      reachable.push(entry);
    }
    const inTree = new Map<string, string[]>();
    if (lighten)
      for (const { dir, projectRoot } of reachable)
        if (projectRoot !== null) inTree.set(dir, await inTreeBuildDirs(projectRoot, signal));
    const entries = outputEntries(reachable, inTree);
    const bytes = measure
      ? await outputBytes(
          entries.map((entry) => entry.paths),
          sizeTimeoutMs,
          signal,
          operation,
          between,
        )
      : [];
    const locks = await mapLimited(entries, sizeConcurrency(operation), async ({ projectRoot }) =>
      projectRoot === null ? null : worktreeLockAsync(projectRoot, gitRead(operation, signal)),
    );
    for (const [index, { paths: _paths, ...entry }] of entries.entries()) {
      signal?.throwIfAborted();
      sizes.push({
        ...entry,
        bytes: bytes[index] ?? null,
        lock: locks[index] ?? null,
        inUse:
          entry.projectRoot === null
            ? []
            : !signal
              ? inUseOf(entry.projectRoot)
              : lighten
                ? await workspaceBuildReasonsAsync(entry.projectRoot, signal, operation)
                : await workspaceInUseAsync(entry.projectRoot, {}, signal, operation),
      });
    }
    return report(sizes);
  })();
}

const NOTHING_REMOVED = 'nothing in them could be removed';

export async function clearWorkspaceOutputs(
  report: WorkspaceOutputsReport,
  {
    olderThan,
    now = Date.now(),
    operation,
    signal = operation?.signal,
    lighten = false,
    throttleIo = true,
  }: {
    olderThan: number | null;
    now?: number;
    signal?: AbortSignal;
    operation?: StimContext;
    lighten?: boolean;
    throttleIo?: boolean;
  },
  { log, record }: GcOutput = GC_OUTPUT,
): Promise<{ failures: number; cleared: string[] }> {
  let failures = 0;
  const cleared: DirectorySize = { bytes: 0 };
  const clearedRoots: string[] = [];
  for (const entry of report.workspaces) {
    signal?.throwIfAborted();
    const root = entry.projectRoot;
    if (!entry.willClear || root === null) {
      if (entry.keptReason) {
        log(chalk.dim(`Kept the build outputs of ${root ?? entry.dir}: ${entry.keptReason}`));
        record('workspaceOutputs', 'kept', root ?? entry.dir, { bytes: entry.bytes, detail: entry.keptReason });
      }
      continue;
    }
    let run;
    const freed: DirectorySize = { bytes: 0 };
    let removed = 0;
    try {
      run = await withIdleWorkspace(
        root,
        async () => {
          const [again] = planWorkspaceOutputs(
            [
              {
                ...entry,
                problem: null,
                lastUsed: workspaceLastUsed(root),
                nativeUsed: lighten ? lastNativeUseFrom(readWorkspaceState(root)) : NaN,
                inUse: lighten && workspaceBuildInProgress(root) ? [BUILD_IN_PROGRESS] : [],
                lock: await worktreeLockAsync(root, gitRead(operation, signal)),
              },
            ],
            { olderThan, now },
          );
          if (again?.keptReason) return again.keptReason;
          const inTree: { path: string; problem: string | null }[] = [];
          let kinds: BuildDirKinds = { dirs: [], cargo: [] };
          try {
            if (lighten) kinds = await existingBuildDirKindsAsync(root, signal);
          } catch (error) {
            signal?.throwIfAborted();
            const why = error instanceof Error ? error.message : String(error);
            inTree.push({ path: `the build folders inside ${root}`, problem: `they cannot be read: ${why}` });
          }
          for (const { path, reason } of kinds.refused ?? []) inTree.push({ path, problem: reason });
          for (const path of kinds.dirs)
            inTree.push({ path, problem: await buildDirProblem(root, path, kinds, signal) });
          for (const path of [
            ...workspaceOutputPaths(entry.dir),
            ...inTree.filter((dir) => !dir.problem).map((dir) => dir.path),
          ]) {
            signal?.throwIfAborted();
            if (kinds.cargo.includes(path)) {
              const result = await deleteCargoTarget(path, { signal });
              addSize(freed, result);
              removed += result.removed.length;
              for (const why of result.kept) log(chalk.yellow(`Kept in ${path}: ${why}`));
            } else if (lstatSync(path, { throwIfNoEntry: false })) {
              addSize(freed, await measureDirectoryAsync(path, { timeoutMs: SIZE_TIMEOUT_MS, signal }));
              signal?.throwIfAborted();
              await removeTree(path, operation, signal, throttleIo);
              removed++;
            }
          }
          signal?.throwIfAborted();
          for (const { path, problem } of inTree) if (problem) log(chalk.yellow(`Kept ${path}: ${problem}`));
          return removed ? null : NOTHING_REMOVED;
        },
        { purpose: 'gc', signal, operation, ...(lighten ? BUILD_CHECKS : {}) },
      );
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError) throw error;
      signal?.throwIfAborted();
      failures++;
      log(chalk.red(`Could not clear the build outputs of ${root}: ${(error as Error)?.message || String(error)}`));
      record('workspaceOutputs', 'failed', root, {
        bytes: entry.bytes,
        detail: (error as Error)?.message || String(error),
      });
      continue;
    }
    const kept = run.ran ? run.value : `in use: ${run.reasons.join('; ')}`;
    if (kept) {
      log(chalk.yellow(`Kept the build outputs of ${root}: ${kept}`));
      record('workspaceOutputs', 'kept', root, { bytes: kept === NOTHING_REMOVED ? 0 : entry.bytes, detail: kept });
      continue;
    }
    addSize(cleared, freed);
    clearedRoots.push(root);
    log(
      chalk.green(
        lighten
          ? `Lightened ${root}: freed ${formatSize(freed)} of build outputs`
          : `Cleared the build outputs of ${root} (${formatSize(freed)})`,
      ),
    );
    record('workspaceOutputs', 'done', root, freed);
  }
  if (cleared.bytes) {
    const count = `${clearedRoots.length} workspace${clearedRoots.length === 1 ? '' : 's'}`;
    log(
      chalk.dim(
        `${lighten ? `Lightened ${count}, freeing` : 'Cleared'} ${formatSize(cleared)} of workspace build outputs. ${REBUILD_COST}`,
      ),
    );
  }
  return { failures, cleared: clearedRoots };
}

function residueRoot(dir: string): string | null {
  if (existsSync(join(dir, 'workspace.json'))) return null;
  const residue = inspectWorkspaceResidue(dir, ['native-run.lock']);
  return residue.blocked === null ? residue.projectRoot : null;
}

function removeEmptyResidue(dir: string): boolean {
  if (existsSync(join(dir, 'workspace.json'))) return false;
  const residue = inspectWorkspaceResidue(dir);
  if (residue.blocked !== null || !residue.empty) return false;
  const lock = join(dir, NATIVE_RUN_LOCK_DIR);
  if (existsSync(lock) && clearFreeClaimSet({ root: lock, label: 'native-run' }).status !== 'cleared') return false;
  try {
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

async function stillOrphaned({ dir, projectRoot, residue }: OrphanedWorkspace, signal?: AbortSignal): Promise<boolean> {
  if (projectRoot === null) return false;
  const recorded = { projectRoot: residue ? residueRoot(dir) : readRecordedRoot(dir, basename(dir)).projectRoot };
  if (
    recorded.projectRoot !== projectRoot ||
    (await rootPresenceAsync(projectRoot, signal)) !== false ||
    !isOnMountedVolume(projectRoot)
  ) {
    return false;
  }
  return !Object.keys(loadConfig()?.projects ?? {}).some((key) => isPathPrefix(projectRoot, key));
}

export async function deleteOrphanedWorkspaces(
  orphaned: readonly OrphanedWorkspace[],
  output: GcOutput = GC_OUTPUT,
  operation?: StimContext,
): Promise<number> {
  let failures = 0;
  for (const entry of orphaned) {
    operation?.signal.throwIfAborted();
    if (!existsSync(entry.dir)) continue;
    const root = entry.projectRoot;
    if (root === null) {
      if (removeEmptyResidue(entry.dir)) {
        output.log(chalk.green(`Removed the empty workspace directory ${entry.dir}`));
        output.record('workspaceDirectory', 'done', entry.dir, { bytes: entry.bytes ?? null });
      } else {
        output.log(chalk.yellow(`Kept ${entry.dir}: it can no longer be confirmed orphaned.`));
        output.record('workspaceDirectory', 'kept', entry.dir, {
          bytes: entry.bytes ?? null,
          detail: 'it can no longer be confirmed orphaned',
        });
      }
      continue;
    }
    let run;
    let outputKept = false;
    try {
      run = await withIdleWorkspace(
        root,
        async () => {
          if (entry.stored) {
            if (!removedStoredOutputs().some(({ dir }) => dir === entry.dir)) return false;
            await removeTree(entry.dir, operation, operation?.signal);
            rmSync(removedOutputRecord(root), { force: true });
            return true;
          }
          if (!(await stillOrphaned(entry, operation?.signal))) return false;
          const browser = await teardownOwnedBrowser(root, {
            deleteProfile: true,
            ...(operation ? { operation } : {}),
          });
          if (browser.status === 'failed' || browser.status === 'skipped') {
            throw new Error(`its owned Chrome profile was kept: ${browser.reason}`);
          }
          // @ref LLP 0041#build-output-per-workspace -- residue proves no removal, so its stored output stays
          outputKept = !entry.residue && !(await removeStoredOutput(root));
          await emptyWorkspaceDir(entry.dir, operation?.signal);
          return true;
        },
        { purpose: 'gc', operation },
      );
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError) throw error;
      operation?.signal.throwIfAborted();
      failures++;
      output.log(chalk.red(`Could not remove ${entry.dir}: ${(error as Error)?.message || error}`));
      output.record('workspaceDirectory', 'failed', entry.dir, {
        bytes: entry.bytes ?? null,
        detail: (error as Error)?.message || String(error),
      });
      continue;
    }
    if (!run.ran) {
      output.log(chalk.yellow(`Kept ${entry.dir}: ${run.reasons.join('; ')}`));
      output.record('workspaceDirectory', 'kept', entry.dir, {
        bytes: entry.bytes ?? null,
        detail: run.reasons.join('; '),
      });
      continue;
    }
    if (!run.value) {
      output.log(chalk.yellow(`Kept ${entry.dir}: it can no longer be confirmed orphaned.`));
      output.record('workspaceDirectory', 'kept', entry.dir, {
        bytes: entry.bytes ?? null,
        detail: 'it can no longer be confirmed orphaned',
      });
      continue;
    }
    const bytes = outputKept && typeof entry.bytes === 'number' ? entry.bytes - (entry.storedBytes ?? 0) : entry.bytes;
    const size = bytes === undefined ? '' : ` (${sizeText(bytes)})`;
    output.log(
      chalk.green(
        `Removed ${entry.stored ? 'the build output of a removed workspace' : 'the orphaned workspace directory'} ${entry.dir}${size}`,
      ),
    );
    if (outputKept) output.log(chalk.yellow(STORED_OUTPUT_KEPT));
    output.record('workspaceDirectory', 'done', entry.dir, {
      bytes: bytes ?? null,
      ...(outputKept ? { detail: STORED_OUTPUT_KEPT } : {}),
    });
  }
  return failures;
}

function sizeText(bytes: number | null): string {
  return bytes === null ? 'size unknown' : formatBytes(bytes);
}
