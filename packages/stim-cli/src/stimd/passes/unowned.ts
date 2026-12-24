import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { isScopedHome, type StimContext } from '@stim-cli/core';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { getExecutor, runsRealCommands } from '../../exec.ts';
import { listBuildLocks } from '../../engine/build-lock.ts';
import { listBuildSlots } from '../../engine/build-slots.ts';
import { MACHINE_CLEANUP_TEST_GUARD_ENV } from './machine-cleanup-guard-env.ts';
import { STAGING as STAGED } from '../../commands/gc/gradle-versions.ts';
import { GRADLE_VERSION } from '../../devices/machine-cache-usage.ts';
import { runOperationFile } from '../../engine/operation-exec.ts';
import { formatBytes, measuredDirectorySizeAsync } from '../../fs-util.ts';
import { projectOutputs } from '../../integrations/project-outputs.ts';
import { spawnEntry } from '../../spawn-entry.ts';
import { shellQuoted } from '../../workspace/git.ts';
import { readOpenExecutablesAsync, readRunningProcessesAsync } from '../../workspace/running-from.ts';

const SIZE_TIMEOUT_MS = 300_000;
const PS_TIMEOUT_MS = 10_000;
const CLEAN_TIMEOUT_MS = 15 * 60_000;

/** A cache another tool owns, which rung 9 empties through that tool's own command. */
export interface ToolCache {
  /** The tool, as its executable is named. */
  tool: string;
  label: string;
  paths: string[];
  /** The folder a report shows in place of `paths` when they are entries inside it. */
  folder?: string;
  /** What a report names in place of `paths`, when they are too many to list. */
  where?: string;
  /** The argv that empties it, or null when Stim removes `paths` itself because the tool has no command for it. */
  command: readonly string[] | null;
  /** Matches a command line of a running process of the tool. */
  running: RegExp;
  /** Why the rung keeps it beyond `running`, asked when it plans and again just before it acts. */
  holds?: () => Promise<string | null>;
  /** What a person runs once it is cleared. */
  note?: string;
  /** Whether `running` is also tested against the executables and libraries running processes have open. */
  opened?: true;
}

/** A cache or tool component rung 9 only reports, with the command a person runs. */
export interface ReportedCache {
  label: string;
  path: string;
  command: string;
  note?: string;
}

export interface ToolCachePlan {
  cache: ToolCache;
  bytes: number | null;
  /** Why the rung leaves it, or null when it runs the command. */
  kept: string | null;
}

export interface ToolCacheResult {
  outcome: 'would' | 'done' | 'kept' | 'failed';
  before: number | null;
  after: number | null;
  detail: string;
}

/** The command line `argv` as a person types it. */
const commandText = (argv: readonly string[]): string => argv.join(' ');

/**
 * The child environment for a tool command: run from the home directory, never prompting, and with a UTF-8 locale
 * CocoaPods requires. Corepack would otherwise ask before it downloads a package manager, and `brew cleanup` would
 * uninstall formulae installed only as dependencies that nothing needs now.
 */
function toolEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    COREPACK_ENABLE_NETWORK: '0',
    HOMEBREW_NO_AUTOREMOVE: '1',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
  };
}

/** Yarn 1's cache, where Yarn itself would report it; looked up by path so no package manager runs or downloads. */
function yarnCacheDirs(env: NodeJS.ProcessEnv): string[] {
  if (env.YARN_CACHE_FOLDER) return [env.YARN_CACHE_FOLDER];
  return [
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Caches', 'Yarn')
      : join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'yarn'),
  ];
}

/** pnpm's default content-addressed store, looked up by path so no package manager runs or downloads. */
function pnpmStoreDir(env: NodeJS.ProcessEnv): string {
  if (env.PNPM_HOME) return join(env.PNPM_HOME, 'store');
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'pnpm', 'store')
    : join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'pnpm', 'store');
}

/** Yarn 2 and later's global folder, whose `cache` holds every project's archives unless a project opts out. */
function yarnBerryFolder(env: NodeJS.ProcessEnv): string {
  if (env.YARN_GLOBAL_FOLDER) return env.YARN_GLOBAL_FOLDER;
  if (process.platform === 'win32')
    return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Yarn', 'Berry');
  return env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'yarn', 'berry') : join(homedir(), '.yarn', 'berry');
}

function bunCacheDir(env: NodeJS.ProcessEnv): string {
  return env.BUN_INSTALL_CACHE_DIR || join(env.BUN_INSTALL || join(homedir(), '.bun'), 'install', 'cache');
}

/** Whether Bun's global store, which installed checkouts symlink into, holds anything. */
function bunGlobalStoreUsed(cache: string): boolean {
  try {
    return readdirSync(join(cache, 'links')).length > 0;
  } catch {
    return false;
  }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const npmCacheDir = (env: NodeJS.ProcessEnv): string =>
  env.npm_config_cache || env.NPM_CONFIG_CACHE || join(homedir(), '.npm');

const NPM_EXEC = /(^|[\s/])(npx(-cli\.js)?|npm(-cli\.js)?\s+(exec|x))(\s|$)/;

interface ProcessRow {
  pid: number;
  ppid: number;
  line: string;
}

/** Every process with its parent, this one included, or null when they cannot be listed. */
async function readProcessTree(signal?: AbortSignal): Promise<ProcessRow[] | null> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  const ps = await getExecutor().runFileQuietAsync('ps', ['-axww', '-o', 'pid=,ppid=,args='], {
    timeoutMs: PS_TIMEOUT_MS,
    signal,
  });
  const rows = (ps ?? '').split('\n').flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), line: match[3] ?? '' }] : [];
  });
  return rows.some(({ pid }) => pid === process.pid) ? rows : null;
}

const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Where the running Stim's code lives: this process's entry and the module, which is stimd's code when stimd acts. */
function ownCode(): string[] {
  return [process.argv[1], spawnEntry('cli')].flatMap((path) => (path ? [canonical(path)] : []));
}

/**
 * Of npx's package folders `folders`, those the rung may remove, and why it keeps them all, if it does. A folder stays
 * when a command line names it, as `node <cache>/_npx/<hash>/node_modules/.bin/<bin>`, or when `own`, the running
 * Stim's code, is inside it: a process that sets its title hides its path. Every folder stays while an `npm exec` runs
 * with no process under it naming one, since its package cannot be told.
 */
function unusedNpxFolders(
  folders: readonly string[],
  rows: readonly ProcessRow[] | null,
  own: readonly string[],
): { paths: string[]; kept: string | null } {
  const spellings = new Map(
    folders.map((folder) => [folder, [folder, canonical(folder)].map((each) => `${each}${sep}`)]),
  );
  const names = (line: string, folder: string) => spellings.get(folder)?.some((each) => line.includes(each)) ?? false;
  const paths = folders.filter(
    (folder) =>
      !rows?.some(({ line }) => names(line, folder)) &&
      !own.some((path) => path.startsWith(`${canonical(folder)}${sep}`)),
  );
  if (rows === null) return { paths, kept: 'the running processes cannot be listed' };
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) if (row.pid !== row.ppid) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const namesFolder = (row: ProcessRow): boolean =>
    row.line.includes(`${sep}_npx${sep}`) || (children.get(row.pid) ?? []).some(namesFolder);
  const unclear = rows.find((row) => NPM_EXEC.test(row.line) && !namesFolder(row));
  return {
    paths,
    kept: unclear ? `an npm exec process runs whose npx folder cannot be told: ${unclear.line.slice(0, 120)}` : null,
  };
}

/** The npx row: the folders in `<npm cache>/_npx` no running process uses. */
async function npxCache(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ToolCache | null> {
  const npx = join(npmCacheDir(env), '_npx');
  let folders: string[];
  try {
    folders = readdirSync(npx).map((name) => join(npx, name));
  } catch {
    return null;
  }
  if (!folders.length) return null;
  const survey = async () => unusedNpxFolders(folders, await readProcessTree(signal), ownCode());
  const { paths } = await survey();
  if (!paths.length) return null;
  return {
    tool: 'npx',
    label: 'npx packages no process runs',
    paths,
    folder: npx,
    command: null,
    running: new RegExp(paths.map((path) => escapeRegExp(`${path}${sep}`)).join('|')),
    holds: async () => (await survey()).kept,
  };
}

function gradleHome(env: NodeJS.ProcessEnv): string {
  return env.GRADLE_USER_HOME || join(homedir(), '.gradle');
}

const sharedGradleCache = (name: string): boolean =>
  name === 'modules-2' || /^transforms-\d+$/.test(name) || /^build-cache-\d+$/.test(name);

/**
 * Gradle's shared caches: downloaded dependencies, artifact transforms and the local build cache. Gradle 8.13 and later
 * keep the transforms per Gradle version, in `caches/<version>/transforms`.
 */
function gradleSharedCaches(env: NodeJS.ProcessEnv): string[] {
  const caches = join(gradleHome(env), 'caches');
  let names: string[];
  try {
    names = readdirSync(caches);
  } catch {
    return [];
  }
  const versions = names.filter((name) => GRADLE_VERSION.test(name)).map((name) => join(caches, name));
  return [
    ...names.filter(sharedGradleCache).map((name) => join(caches, name)),
    ...names
      .filter((name) => STAGED.test(name) && sharedGradleCache(name.slice('.stim-delete-'.length, -37)))
      .map((name) => join(caches, name)),
    ...versions.map((version) => join(version, 'transforms')).filter((transforms) => existsSync(transforms)),
    ...versions.flatMap((version) => stagedLeftovers(version, ['transforms'])),
  ];
}

const XCODE_COMPILATION_CACHE = 'CompilationCache.noindex';
const REACT_NATIVE_SPM_ARTIFACTS = 'spm-artifacts';

/** A tool's per-user cache folder: under `~/Library/Caches` on macOS, else under the XDG cache home. */
function userCacheDir(env: NodeJS.ProcessEnv, macName: string, xdgName: string): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Caches', macName)
    : join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), xdgName);
}

function childrenOf(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** `path` when it exists, and the staged copies of it an earlier removal left. */
function presentOrStaged(path: string): string[] {
  return [...(existsSync(path) ? [path] : []), ...stagedLeftovers(dirname(path), [basename(path)])];
}

/**
 * An Xcode build or test in progress: `xcodebuild`, a compiler or linker writing into a DerivedData folder (what an
 * Xcode.app build runs), or `xctest`. The Xcode app, its build service and SourceKit stay up while a project is open,
 * and index jobs (`-index-file`) run while nothing builds, so none of them counts. Xcode's `git` and `xcrun` shims run
 * `xcodebuild -license check` on every call, which `ps` lists as `(xcodebuild)` while it exits; neither counts.
 */
export const XCODE_RUNNING: RegExp =
  /^(?!.*\s-index-file(?:\s|$)).*(?:(?<!\()xcodebuild(?! -license check)|(?:^|\/)(?:swift-frontend|clang(?:\+\+)?|ld)\s.*\/DerivedData\/|(?:^|\/)xctest(?:\s|$))/;

/** The caches of the package managers and build tools installed on this machine, with where each keeps its data. */
function discoverToolCaches(env: NodeJS.ProcessEnv, npx: ToolCache | null): ToolCache[] {
  const exec = getExecutor();
  const present = (tool: string) => exec.findExecutable(tool, { env }) !== null;
  const found: ToolCache[] = [];
  if (present('npm')) {
    const dir = npmCacheDir(env);
    // @ref LLP 0003#npx-packages -- npm cache clean empties only _cacache
    if (existsSync(join(dir, '_cacache')))
      found.push({
        tool: 'npm',
        label: 'npm cache',
        paths: [join(dir, '_cacache')],
        command: ['npm', 'cache', 'clean', '--force'],
        running: /(^|[\s/])(npm|npx)(\s|$)|npm-cli\.js/,
      });
    if (npx) found.push(npx);
  }
  if (present('bun')) {
    const dir = bunCacheDir(env);
    // @ref LLP 0003#buns-install-cache -- bun pm cache rm also removes the global store checkouts link to
    if (existsSync(dir) && !bunGlobalStoreUsed(dir))
      found.push({
        tool: 'bun',
        label: "Bun's install cache",
        paths: [dir],
        command: ['bun', 'pm', 'cache', 'rm'],
        running: /(^|[\s/])bunx?(\s|$)/,
        holds: async () =>
          bunGlobalStoreUsed(dir) ? `Bun's global store ${join(dir, 'links')} now holds a link` : null,
      });
  }
  if (present('yarn')) {
    const berry = yarnBerryFolder(env);
    // @ref LLP 0003#yarn-berrys-global-cache -- yarn in the home folder is often Yarn 1, which never clears it
    const berryPaths = [
      ...(existsSync(join(berry, 'cache')) ? [join(berry, 'cache')] : []),
      ...stagedLeftovers(berry, ['cache']),
    ];
    if (berryPaths.length)
      found.push({
        tool: 'yarn',
        label: "Yarn's global cache",
        paths: berryPaths,
        command: null,
        running: /(^|[\s/])yarn(\.c?js)?(\s|$)/,
        note: "(then run yarn install in each Plug'n'Play project that reads from the global cache)",
      });
    const dirs = yarnCacheDirs(env).filter((dir) => existsSync(dir));
    if (dirs.length)
      found.push({
        tool: 'yarn',
        label: 'Yarn cache',
        paths: dirs,
        command: ['yarn', 'cache', 'clean'],
        running: /(^|[\s/])yarn(\.c?js)?(\s|$)/,
      });
  }
  if (present('pnpm')) {
    const dir = pnpmStoreDir(env);
    if (existsSync(dir))
      found.push({
        tool: 'pnpm',
        label: 'pnpm store, unreferenced packages',
        paths: [dir],
        command: ['pnpm', 'store', 'prune'],
        running: /(^|[\s/])pnpm(\.c?js)?(\s|$)/,
      });
  }
  if (present('pod'))
    found.push({
      tool: 'pod',
      label: 'CocoaPods cache',
      paths: [join(homedir(), 'Library', 'Caches', 'CocoaPods')],
      command: ['pod', 'cache', 'clean', '--all'],
      running: /(^|[\s/])pod(\s|$)/,
    });
  const swiftpm =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Caches', 'org.swift.swiftpm')
      : join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'org.swift.swiftpm');
  const swiftpmPaths = [
    ...(existsSync(swiftpm) ? [swiftpm] : []),
    ...stagedLeftovers(dirname(swiftpm), [basename(swiftpm)]),
  ];
  if (swiftpmPaths.length)
    found.push({
      tool: 'swift',
      label: 'SwiftPM cache',
      paths: swiftpmPaths,
      command: null,
      running: /swift-build|swift-package|swift-frontend|xcodebuild|SourceKitService/,
    });
  const derivedData = join(homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData');
  const xcodePaths = [
    ...(existsSync(join(derivedData, XCODE_COMPILATION_CACHE)) ? [join(derivedData, XCODE_COMPILATION_CACHE)] : []),
    ...stagedLeftovers(derivedData, [XCODE_COMPILATION_CACHE]),
  ];
  if (xcodePaths.length)
    found.push({
      tool: 'Xcode',
      label: "Xcode's compilation cache",
      paths: xcodePaths,
      command: null,
      running: XCODE_RUNNING,
    });
  const gradle = gradleSharedCaches(env);
  if (gradle.length)
    found.push({
      tool: 'gradle',
      label: "Gradle's dependency, transform and build caches",
      paths: gradle,
      command: null,
      running: /GradleDaemon|GradleWrapperMain|org\.gradle\.launcher|KotlinCompileDaemon/,
    });
  const cargo = env.CARGO_HOME || join(homedir(), '.cargo');
  const cargoPaths = [join(cargo, 'registry', 'src'), join(cargo, 'git', 'checkouts')].flatMap(presentOrStaged);
  if (cargoPaths.length)
    found.push({
      tool: 'cargo',
      label: "Cargo's extracted sources and git checkouts",
      paths: cargoPaths,
      command: null,
      running: /(^|[\s/])(cargo|rustc)(\s|$)/,
    });
  const reactNative = join(homedir(), 'Library', 'Caches', 'ReactNative');
  const reactNativePaths =
    process.platform === 'darwin'
      ? childrenOf(reactNative)
          .filter((name) => name !== REACT_NATIVE_SPM_ARTIFACTS)
          .map((name) => join(reactNative, name))
      : [];
  if (reactNativePaths.length)
    found.push({
      tool: 'pod',
      label: "React Native's prebuilt Hermes and core downloads",
      paths: reactNativePaths,
      where: `${reactNative}, except ${REACT_NATIVE_SPM_ARTIFACTS}`,
      command: null,
      running: /(^|[\s/])pod(\s|$)|xcodebuild|swift-build|setup-apple-spm|download-spm-artifacts/,
    });
  const ccache = env.CCACHE_DIR || userCacheDir(env, 'ccache', 'ccache');
  if (present('ccache') && existsSync(ccache))
    found.push({
      tool: 'ccache',
      label: 'ccache cache',
      paths: [ccache],
      command: ['ccache', '--dir', ccache, '--clear'],
      running: /(^|[\s/])ccache(\s|$)/,
    });
  const sccachePaths = presentOrStaged(env.SCCACHE_DIR || userCacheDir(env, 'Mozilla.sccache', 'sccache'));
  if (sccachePaths.length)
    found.push({
      tool: 'sccache',
      label: "sccache's local cache",
      paths: sccachePaths,
      command: null,
      running: /(^|[\s/])sccache(\s|$)/,
    });
  const homebrew = env.HOMEBREW_CACHE || userCacheDir(env, 'Homebrew', 'Homebrew');
  if (present('brew') && existsSync(homebrew))
    found.push({
      tool: 'brew',
      label: "Homebrew's downloads and outdated versions",
      paths: [homebrew],
      command: ['brew', 'cleanup', '--prune=all'],
      running: /(^|[\s/])brew(\.rb|\.sh)?(\s|$)/,
    });
  return found;
}

async function pathsBytes(paths: readonly string[], signal?: AbortSignal): Promise<number | null> {
  let total = 0;
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const bytes = await measuredDirectorySizeAsync(path, {
      timeoutMs: SIZE_TIMEOUT_MS,
      signal,
    });
    if (bytes === null) return null;
    total += bytes;
  }
  return total;
}

/**
 * Which tool caches the rung empties now: each one is kept while a process of its tool runs (an install or a build in
 * flight), and every one is kept when the processes cannot be listed.
 */
export function planToolCaches(
  caches: readonly ToolCache[],
  commandLines: readonly string[] | null,
  sizes: ReadonlyMap<ToolCache, number | null>,
): ToolCachePlan[] {
  return caches.map((cache) => {
    const bytes = sizes.get(cache) ?? null;
    if (commandLines === null) return { cache, bytes, kept: 'the running processes cannot be listed' };
    const busy = commandLines.find((line) => cache.running.test(line));
    return {
      cache,
      bytes,
      kept: busy ? `a ${cache.tool} process runs: ${busy.slice(0, 120)}` : null,
    };
  });
}

/** Sizes each tool cache and decides which the rung empties. */
export async function surveyToolCaches(operation?: StimContext): Promise<ToolCachePlan[]> {
  const env = operation?.env ?? process.env;
  const signal = operation?.signal;
  const running = await readRunningProcessesAsync(signal);
  const commandLines = running
    ? running.commands.filter(({ pid }) => pid !== process.pid).map(({ line }) => line)
    : null;
  const caches = discoverToolCaches(env, await npxCache(env, signal));
  const sizes = new Map<ToolCache, number | null>();
  for (const cache of caches) sizes.set(cache, await pathsBytes(cache.paths, signal));
  const plans: ToolCachePlan[] = [];
  for (const plan of planToolCaches(caches, commandLines, sizes))
    plans.push(plan.kept === null && plan.cache.holds ? { ...plan, kept: await plan.cache.holds() } : plan);
  return plans;
}

// @ref LLP 0002#machine-wide-deletion-refuses-in-a-scoped-home -- tests must not clean the real machine
/**
 * Why a machine-wide cleanup must not act from here: a home STIM_HOME scopes, or the test runner, which acts only on
 * paths inside its own temporary directory and runs no command through the process executor.
 */
export function machineCleanupRefusal(env: NodeJS.ProcessEnv, paths: readonly string[] = []): string | null {
  if (isScopedHome(env)) return 'STIM_HOME scopes this config, and these caches are machine-wide';
  const testRoot = process.env[MACHINE_CLEANUP_TEST_GUARD_ENV];
  if (!testRoot) return null;
  if (runsRealCommands()) return 'the test runner never cleans the real machine';
  const outside = paths.find((path) => path !== testRoot && !path.startsWith(`${testRoot}${sep}`));
  return outside ? `the test runner never deletes ${outside}, outside its temporary directory` : null;
}

/**
 * Whether a cache sits on a volume that is short: one of `shortDevices`, the device ids of the volumes under the
 * critical level, or any volume when `shortDevices` is null, as `stim gc --pressure critical` asks.
 */
export function onShortVolume(
  paths: readonly string[],
  shortDevices: ReadonlySet<number> | null,
  deviceOf: (path: string) => number | null = deviceOfPath,
): boolean {
  if (shortDevices === null) return true;
  return paths.some((path) => {
    const device = deviceOf(path);
    return device !== null && shortDevices.has(device);
  });
}

function deviceOfPath(path: string): number | null {
  let current = path;
  for (;;) {
    try {
      return statSync(current).dev;
    } catch {
      if (dirname(current) === current) return null;
      current = dirname(current);
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function stagedName(path: string): string {
  return join(dirname(path), `.stim-delete-${basename(path)}-${randomUUID()}`);
}

/** Directories a removal renamed aside and did not finish, under `parent`, of the caches named `names`. */
function stagedLeftovers(parent: string, names: readonly string[]): string[] {
  try {
    return readdirSync(parent)
      .filter((name) => STAGED.test(name) && names.some((cache) => name.startsWith(`.stim-delete-${cache}-`)))
      .map((name) => join(parent, name));
  } catch {
    return [];
  }
}

function stimBuildRunning(): string | null {
  const held = [...listBuildLocks(), ...listBuildSlots()].find((entry) => entry.alive || entry.unresolved);
  return held ? `a Stim build holds ${held.path}${held.unresolved ? ', or its holder cannot be verified' : ''}` : null;
}

export async function cleanToolCache(
  plan: ToolCachePlan,
  act: boolean,
  operation?: StimContext,
): Promise<ToolCacheResult> {
  const { cache } = plan;
  const how = cache.command
    ? commandText(cache.command)
    : cache.where
      ? `remove ${cache.where}`
      : cache.folder
        ? `remove ${cache.paths.length} folders in ${cache.folder}`
        : `remove ${cache.paths.join(', ')}`;
  if (plan.kept)
    return {
      outcome: 'kept',
      before: plan.bytes,
      after: plan.bytes,
      detail: plan.kept,
    };
  const empty = { outcome: 'kept' as const, before: 0, after: 0, detail: 'it is empty' };
  if (!act && cache.command && plan.bytes === 0) return empty;
  if (!act)
    return {
      outcome: 'would',
      before: plan.bytes,
      after: null,
      detail: `stim gc would run ${how}${cache.note ? ` ${cache.note}` : ''}`,
    };
  const signal = operation?.signal;
  const refusal = machineCleanupRefusal(operation?.env ?? process.env, cache.paths);
  if (refusal) return { outcome: 'kept', before: plan.bytes, after: plan.bytes, detail: refusal };
  const linked = cache.command ? undefined : cache.paths.find(isLink);
  if (linked)
    return {
      outcome: 'kept',
      before: plan.bytes,
      after: plan.bytes,
      detail: `${linked} is a link; remove what it points to yourself once no build uses it`,
    };
  if (!cache.command) {
    const building = stimBuildRunning();
    if (building) return { outcome: 'kept', before: plan.bytes, after: plan.bytes, detail: building };
  }
  const running = await readRunningProcessesAsync(signal);
  const opened = cache.opened ? await readOpenExecutablesAsync(signal) : [];
  const again = planToolCaches(
    [cache],
    running && opened
      ? [...running.commands.filter(({ pid }) => pid !== process.pid).map(({ line }) => line), ...opened]
      : null,
    new Map([[cache, plan.bytes]]),
  )[0];
  if (again?.kept)
    return {
      outcome: 'kept',
      before: plan.bytes,
      after: plan.bytes,
      detail: again.kept,
    };
  const before = await pathsBytes(cache.paths, signal);
  if (cache.command && before === 0) return empty;
  const held = await cache.holds?.();
  if (held) return { outcome: 'kept', before: plan.bytes, after: plan.bytes, detail: held };
  const asides: string[] = [];
  try {
    if (cache.command) {
      const [file, ...args] = cache.command;
      if (!file) throw new Error('the cache names no command');
      await runOperationFile(operation, getExecutor(), file, args, {
        timeoutMs: CLEAN_TIMEOUT_MS,
        env: toolEnv(operation?.env ?? process.env),
        cwd: homedir(),
      });
    } else
      for (const path of cache.paths) {
        if (!existsSync(path)) continue;
        const aside = STAGED.test(basename(path)) ? path : stagedName(path);
        if (aside !== path) renameSync(path, aside);
        asides.push(aside);
        await rm(aside, { recursive: true, force: true });
      }
  } catch (error) {
    if (isClaimUnavailable(error)) throw error;
    signal?.throwIfAborted();
    const left = await pathsBytes([...cache.paths, ...asides], signal);
    return {
      outcome: 'failed',
      before: before,
      after: left ?? before,
      detail: `${how} failed${asides.length ? `, ${left === null ? 'an unknown size' : formatBytes(left)} left aside in ${asides.join(', ')} for the next run to finish` : ''}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const after = await pathsBytes(cache.paths, signal);
  return {
    outcome: 'done',
    before: before,
    after,
    detail: `${how}: ${before === null ? 'size unknown' : formatBytes(before)} before, ${after === null ? 'size unknown' : formatBytes(after)} after${cache.note ? ` ${cache.note}` : ''}`,
  };
}

/**
 * What rung 9 only reports: the download caches app builds link into, the caches project types declare, Bun's cache
 * while its global store is used, and a `.pnpm-store` beside the known `projects`, each with the command to run.
 */
export function reportedCaches(env: NodeJS.ProcessEnv, projects: readonly string[]): ReportedCache[] {
  const reported: ReportedCache[] = [];
  if (process.platform === 'darwin')
    for (const { label, path } of [
      {
        label: "React Native's SwiftPM xcframeworks, which SwiftPM app builds link into",
        path: join(homedir(), 'Library', 'Caches', 'ReactNative', REACT_NATIVE_SPM_ARTIFACTS),
      },
      {
        label: "Sentry's React Native xcframeworks, which installed Pods link into",
        path: join(homedir(), 'Library', 'Caches', 'sentry-react-native'),
      },
    ])
      if (existsSync(path)) reported.push({ label, path, command: `rm -rf ${shellQuoted(path)}` });
  for (const cache of projectOutputs().flatMap(({ caches }) => caches)) {
    const path = join(homedir(), ...cache.inHome);
    if (existsSync(path) && !reported.some((each) => each.path === path))
      reported.push({ label: cache.label, path, command: `rm -rf ${shellQuoted(path)}`, note: cache.note });
  }
  const bun = bunCacheDir(env);
  if (getExecutor().findExecutable('bun', { env }) !== null && bunGlobalStoreUsed(bun))
    reported.push({
      label: "Bun's install cache, with a global store checkouts link to",
      path: bun,
      command: 'bun pm cache rm',
      note: '(then run bun install in each project that uses its global store)',
    });
  // @ref LLP 0003#a-second-pnpm-store -- only reported: checkouts Stim does not know may use it
  for (const store of new Set(projects.map((project) => join(dirname(project), '.pnpm-store'))))
    if (existsSync(store))
      reported.push({
        label: 'pnpm store beside known checkouts',
        path: store,
        command: `rm -rf ${shellQuoted(store)}`,
        note: '(once no install uses it)',
      });
  return reported;
}

export async function reportedBytes(path: string, signal?: AbortSignal): Promise<number | null> {
  return pathsBytes([path], signal);
}
