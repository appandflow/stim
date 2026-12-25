import { lstat, readdir, realpath as nativeRealpath, stat } from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { isScopedHome, type StimContext } from '@stim-cli/core';
import { machineSettingValue, readDiscoveryScan, type Config } from '@stim-cli/core/state';
import { canonicalPath } from '../commands/gc/paths.ts';
import { KNOWN_PLUGINS } from '../integrations/known-plugins.ts';
import { projectPluginAt, projectRegistry } from '../integrations/projects.ts';
import { holdsMarkers } from '../project-plugin.ts';
import { answered } from './bounded-read.ts';
import { inPrivacyProtectedFolder } from './git-summary.ts';
import { isHomeLocation, isProtectedLocation } from './protected-locations.ts';
import { absent, scanEntryValid, scanSkipper } from './scan-rules.ts';
import { gitCommonDirOnDiskAsync, matchWorktreeEntry, resolveSourceCheckoutAsync } from './worktree.ts';

const DISCOVER_ROOTS_SETTING = 'maintenance.managedFolders';
const AUTO_DISCOVER_SETTING = 'maintenance.autoDiscover';

// @ref LLP 0004#automatic-discovery-is-off-by-default -- only registered workspaces and managedFolders unless turned on
/** Whether `maintenance.autoDiscover` is on: discovery then also reaches past `maintenance.managedFolders`. */
export function autoDiscoverEnabled(config: Config | null, env: NodeJS.ProcessEnv): boolean {
  return machineSettingValue(AUTO_DISCOVER_SETTING, { config, env }).value === true;
}

// @ref LLP 0004#dependencies-of-auto-found-checkouts-stay-unless-turned-on -- a linked worktree never keeps them
/**
 * Whether a discovered checkout's dependencies stay: it is not a linked worktree, the setting is off and
 * `maintenance.managedFolders` does not reach it as a direct child of a root.
 */
export function keepsDiscoveredDependencies(
  { path, origin }: DiscoveredCheckout,
  config: Config | null,
  env: NodeJS.ProcessEnv,
): boolean {
  if (origin === 'worktree') return false;
  if (machineSettingValue('maintenance.cleanAutoDiscoveredDependencies', { config, env }).value === true) return false;
  const found = canonicalPath(path);
  return !canonicalDiscoverRoots(config, env).some((root) => dirname(found) === root);
}

/** `scan` is never produced: it stays in the public gc payload type until the next `STIM_API_VERSION` (LLP 0023). */
type DiscoveryOrigin = 'worktree' | 'sibling' | 'root' | 'scan';

export interface DiscoveredCheckout {
  /** The canonical path of the checkout. */
  path: string;
  origin: DiscoveryOrigin;
  /** The repository, folder or `maintenance.managedFolders` entry that led to it. */
  from: string;
  /**
   * A linked worktree inside a registered or recorded checkout, or one automatic discovery reached outside the folders
   * Stim manages: Stim reduces its outputs and never removes it.
   */
  reduceOnly?: boolean;
  /** A plain Node checkout, a source checkout or a linked worktree: only finished worktree removal applies, to a linked one. */
  node?: NodeCheckout;
}

type NodeCheckout = 'source' | 'linked';

export interface DiscoveryChild {
  path: string;
  origin: Exclude<DiscoveryOrigin, 'worktree' | 'scan'>;
  from: string;
  /** Stim's project detection recognises it as a project it handles. */
  recognised: boolean;
  /** Not recognised, but a git checkout root with a package.json. */
  node?: NodeCheckout;
}

// @ref LLP 0004#a-linked-worktree-inside-a-known-checkout-is-its-own -- it is discovered, reduce only
/**
 * The checkouts to manage without a registered workspace: linked worktrees of known repositories as they are, and
 * children of a folder only when recognised as a project. A path a registered workspace or recorded root covers, or one
 * inside such a path, is left to that workspace, except a linked worktree inside one, which is reduce only. A worktree
 * passed as `reduceOnly` stays reduce only.
 */
export function selectDiscovered({
  known,
  worktrees,
  children,
}: {
  known: readonly string[];
  worktrees: readonly { path: string; from: string; node?: NodeCheckout; reduceOnly?: true }[];
  children: readonly DiscoveryChild[];
}): DiscoveredCheckout[] {
  const found = new Map<string, DiscoveredCheckout>();
  const holds = (path: string) => known.some((root) => path === root || root.startsWith(`${path}${sep}`));
  const nested = (path: string) => known.some((root) => path.startsWith(`${root}${sep}`));
  for (const { path, from, node, reduceOnly } of worktrees)
    if (!holds(path))
      found.set(path, {
        path,
        origin: 'worktree',
        from,
        ...(node ? { node } : {}),
        ...(reduceOnly || nested(path) ? { reduceOnly: true } : {}),
      });
  for (const { path, origin, from, recognised, node } of children)
    if (
      (recognised || node) &&
      (!found.has(path) || (recognised && found.get(path)?.node)) &&
      !holds(path) &&
      !nested(path)
    )
      found.set(path, { path, origin, from, ...(node ? { node } : {}) });
  return [...found.values()].toSorted((a, b) => a.path.localeCompare(b.path));
}

const PROJECT_FOLDERS = ['apps', 'examples', 'packages'];
const PROJECT_FOLDER_ENTRIES = 50;
const READ_TIMEOUT_MS = 3000;

/**
 * Whether project detection recognises the folder as a project, it holds every marker of a known plugin, or a plugin
 * `plugins` turns on matches it, and no project above owns it; `'unknown'` when it could not read what decides that.
 */
function projectState(path: string): boolean | 'unknown' {
  try {
    const { problem } = projectRegistry.selectDoctor(path);
    if (problem?.kind === 'unreadable') return 'unknown';
    const recognised =
      problem === null ||
      // @ref LLP 0023#project-plugin-manifest-data -- a folder of a known plugin is recognised whether it is installed or not
      KNOWN_PLUGINS.some((known) => holdsMarkers(path, known)) ||
      // @ref LLP 0023#project-plugin-detection -- a folder a plugin that is on matches is recognised, with or without targets
      projectPluginAt(path) !== null;
    // @ref LLP 0004#plugin-projects-in-discovery -- a folder a plugin's project owns is never listed on its own
    return recognised && projectRegistry.ownerOf(path) === null;
  } catch {
    return 'unknown';
  }
}

/**
 * Whether Stim's project detection recognises the folder: it is a project itself, or a direct child of its `apps/`,
 * `examples/` or `packages/` is, as in a monorepo whose root holds no app. `'unknown'` when nothing recognised it and
 * some read that decides this failed (a manifest that does not parse, a listing that cannot be read), so it may be one.
 */
export function recognition(path: string): boolean | 'unknown' {
  let unknown = false;
  const own = projectState(path);
  if (own === true) return true;
  if (own === 'unknown') unknown = true;
  for (const folder of PROJECT_FOLDERS) {
    let names: string[];
    try {
      names = readdirSync(join(path, folder), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .slice(0, PROJECT_FOLDER_ENTRIES)
        .map((entry) => entry.name);
    } catch (error) {
      if (!absent(error)) unknown = true;
      continue;
    }
    for (const name of names) {
      const childPath = join(path, folder, name);
      const child = projectState(childPath);
      if (child === true) return true;
      if (child === 'unknown') unknown = true;
    }
  }
  return unknown ? 'unknown' : false;
}

// @ref LLP 0004#plain-node-checkouts -- a git checkout root with a package.json
/** Whether the folder is a git checkout with a regular `package.json` at its root, and which kind: `.git` a directory or a file. */
function nodeCheckout(path: string, unanswered?: () => void): NodeCheckout | undefined {
  try {
    if (!lstatSync(join(path, 'package.json')).isFile()) return undefined;
    const git = lstatSync(join(path, '.git'));
    return git.isDirectory() ? 'source' : git.isFile() ? 'linked' : undefined;
  } catch (error) {
    if (!absent(error)) unanswered?.();
    return undefined;
  }
}

/** `read`'s result, or null when it fails, has not answered within the timeout, or waits on another hung read. */
async function within<T>(
  path: string,
  read: () => Promise<T>,
  unanswered?: () => void,
  signal?: AbortSignal,
): Promise<T | null> {
  try {
    return await answered(path, read, READ_TIMEOUT_MS, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (!absent(error)) unanswered?.();
    return null;
  }
}

function darwinPrivacyHomes(): string[] {
  if (process.platform !== 'darwin') return [];
  const raw = homedir();
  const real = canonicalPath(raw);
  return real === raw ? [raw] : [raw, real];
}

function isMacosPrivacyPath(path: string, homes: readonly string[]): boolean {
  return homes.some((home) => inPrivacyProtectedFolder(path, home));
}

async function boundedCanonical(
  path: string,
  signal: AbortSignal | undefined,
  homes: readonly string[],
  managedRoots: readonly string[],
): Promise<string> {
  if (isMacosPrivacyPath(path, homes) && !managedRoots.some((root) => inside(path, root))) return resolve(path);
  return (await within(path, () => nativeRealpath(path), undefined, signal)) ?? resolve(path);
}

async function childrenOf(
  folder: string,
  origin: DiscoveryChild['origin'],
  from: string,
  operation?: StimContext,
  targets?: ReadonlySet<string>,
  unanswered?: () => void,
): Promise<DiscoveryChild[]> {
  let entries: Pick<Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'>[] | null;
  let canonicalFolder = folder;
  if (targets) {
    const resolved = await within(folder, () => nativeRealpath(folder), unanswered, operation?.signal);
    if (resolved === null) return [];
    canonicalFolder = resolved;
    entries = [];
    for (const path of targets) {
      if (dirname(path) !== canonicalFolder) continue;
      const info = await within(path, () => lstat(path), unanswered, operation?.signal);
      if (info)
        entries.push({
          name: basename(path),
          isDirectory: () => info.isDirectory(),
          isSymbolicLink: () => info.isSymbolicLink(),
        });
    }
  } else entries = await within(folder, () => readdir(folder, { withFileTypes: true }), undefined, operation?.signal);
  operation?.signal.throwIfAborted();
  const children: DiscoveryChild[] = [];
  for (const entry of entries ?? []) {
    operation?.signal.throwIfAborted();
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const path = canonicalPath(join(canonicalFolder, entry.name));
    const listed = (await within(path, () => readdir(path), unanswered, operation?.signal)) !== null;
    const state = listed && recognition(path);
    if (state === 'unknown') unanswered?.();
    const recognised = state === true;
    const node = listed && !recognised ? nodeCheckout(path, unanswered) : undefined;
    children.push({ path, origin, from, recognised, ...(node ? { node } : {}) });
  }
  return children;
}

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

/** The `maintenance.managedFolders` entries, a leading `~` expanded, and the entries that are not absolute paths. */
function configuredRoots(config: Config | null, env: NodeJS.ProcessEnv): { roots: string[]; invalid: string[] } {
  const { value, error } = machineSettingValue(DISCOVER_ROOTS_SETTING, { config, env });
  if (error || !Array.isArray(value)) return { roots: [], invalid: error ? [error] : [] };
  const all = value.map((entry) => expandHome(String(entry)));
  return {
    roots: all.filter((entry) => isAbsolute(entry)).map((entry) => resolve(entry)),
    invalid: all.filter((entry) => !isAbsolute(entry)),
  };
}

/** The existing `maintenance.managedFolders` folders discovery uses: symlinks resolved, too broad ones left out. */
function canonicalDiscoverRoots(
  config: Config | null,
  env: NodeJS.ProcessEnv,
  unanswered?: () => void,
  missing?: Set<string>,
): string[] {
  const { roots, invalid } = configuredRoots(config, env);
  if (invalid.length) unanswered?.();
  return roots
    .filter((root) => {
      if (!unanswered) return existsSync(root);
      try {
        statSync(root);
        return true;
      } catch (error) {
        if (absent(error)) missing?.add(root);
        else unanswered();
        return false;
      }
    })
    .map(canonicalPath)
    .filter((root) => !isBroadFolder(root));
}

/** Bounded async counterpart of {@link canonicalDiscoverRoots}. */
async function canonicalDiscoverRootsAsync(
  config: Config | null,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  unanswered?: () => void,
  missing?: Set<string>,
  identities?: Map<string, string>,
): Promise<string[]> {
  const { roots, invalid } = configuredRoots(config, env);
  if (invalid.length) unanswered?.();
  const resolved: string[] = [];
  for (const root of roots) {
    signal?.throwIfAborted();
    const present = await within(
      root,
      () =>
        stat(root).catch((error: unknown) => {
          if (absent(error)) missing?.add(root);
          throw error;
        }),
      unanswered,
      signal,
    );
    if (present === null) continue;
    const canonical = await within(root, () => nativeRealpath(root), unanswered, signal);
    if (canonical === null && identities) continue;
    const chosen = canonical ?? resolve(root);
    if (canonical !== null && identities) {
      identities.set(root, canonical);
      identities.set(canonical, canonical);
    }
    if (!isBroadFolder(chosen)) resolved.push(chosen);
  }
  return resolved;
}
/** The `maintenance.managedFolders` entries that do not name a folder, for doctor to report. */
export function missingDiscoverRoots(config: Config | null, env: NodeJS.ProcessEnv): string[] {
  return configuredRoots(config, env).roots.filter((root) => {
    try {
      return !statSync(root).isDirectory();
    } catch {
      return true;
    }
  });
}

/** The home directory, any folder holding it (such as `/Users`) and the filesystem root are too broad to manage. */
export function isBroadFolder(folder: string, home: string = canonicalPath(homedir())): boolean {
  return folder === parse(folder).root || home === folder || home.startsWith(`${folder}${sep}`);
}

/** The `maintenance.managedFolders` entries that name a too broad folder once symlinks resolve, which discovery ignores. */
export function broadDiscoverRoots(config: Config | null, env: NodeJS.ProcessEnv): string[] {
  return configuredRoots(config, env).roots.filter((root) => existsSync(root) && isBroadFolder(canonicalPath(root)));
}

const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}${sep}`);

function missingRootMayBeAliased(root: string): boolean {
  for (let path = root; path !== dirname(path); path = dirname(path)) {
    try {
      return lstatSync(path).isSymbolicLink() || realpathSync(path) !== path;
    } catch (error) {
      if (!absent(error)) return true;
    }
  }
  return false;
}

/**
 * Whether Stim acts on a discovered linked worktree: it lies in its repository's own main checkout folder, in a folder
 * that holds a known project, or in a `maintenance.managedFolders` folder, and not in a protected location. A path inside
 * a `maintenance.managedFolders` folder is never protected.
 */
export function worktreeInScope(
  path: string,
  { main, folders, roots }: { main: string; folders: readonly string[]; roots: readonly string[] },
  isProtected: (path: string) => boolean = isProtectedLocation,
): boolean {
  return (
    roots.some((folder) => inside(path, folder)) ||
    (!isProtected(path) && [main, ...folders].some((folder) => inside(path, folder)))
  );
}

interface Discovery {
  found: DiscoveredCheckout[];
  children: DiscoveryChild[];
  /** Worktrees and folders the discovery reached that Stim does not manage: listed, never acted on. */
  outside: { path: string; from: string }[];
}

/**
 * The checkouts this Stim home discovers beyond its registered workspaces: linked worktrees of the repositories of its
 * projects (`git worktree list`) inside the folders Stim manages, recognised direct children of the folders holding
 * those checkouts, and recognised direct children of `maintenance.managedFolders`. With automatic discovery, a linked
 * worktree of such a repository elsewhere, a home dot-folder included, is reduce only. Nothing under the system
 * temporary directory is included unless it lies inside a `maintenance.managedFolders` folder, no other child of a home
 * dot-folder is, and the full scan's finds are never included (`unmanagedScanFinds` reports them). A scoped
 * STIM_HOME discovers only from that setting, so a scratch home never reaches the repositories of another. Discovery
 * registers and writes nothing. A plain Node checkout
 * is never returned, except a linked worktree of a Node repository with `nodeWorktrees`.
 */
export async function discoverCheckouts(
  config: Config | null,
  known: readonly string[],
  operation?: StimContext,
  { nodeWorktrees = false }: { nodeWorktrees?: boolean } = {},
): Promise<DiscoveredCheckout[]> {
  // @ref LLP 0004#plain-node-checkouts -- only the finished-worktree check asks for them
  return (await discovery(config, known, operation)).found.filter(
    (checkout) => !checkout.node || (nodeWorktrees && checkout.node === 'linked'),
  );
}

/** What discovery reached outside the folders Stim manages. */
export async function discoveredOutside(
  config: Config | null,
  known: readonly string[],
  operation?: StimContext,
): Promise<Discovery['outside']> {
  return (await discovery(config, known, operation)).outside;
}

const memo = new WeakMap<StimContext, Promise<Discovery>>();

function discovery(config: Config | null, known: readonly string[], operation?: StimContext): Promise<Discovery> {
  if (!operation) return computeDiscovered(config, known, operation);
  let found = memo.get(operation);
  if (!found) memo.set(operation, (found = computeDiscovered(config, known, operation)));
  return found;
}

export type RepositoryListing = Awaited<ReturnType<typeof resolveSourceCheckoutAsync>>;

type DiscoveryRepository = { entries: { path: string }[]; main: string; node?: true; prunableTargets?: string[] };

interface TargetedDiscovery {
  paths: Set<string>;
  identities: Map<string, string>;
  roots: string[];
  known: string[];
  read: (root: string) => Promise<DiscoveryRepository | null>;
  requested: Map<string, string>;
  unanswered?: () => void;
}

async function scopeIdentity(
  path: string,
  identities: Map<string, string>,
  unanswered?: () => void,
  missing?: Set<string>,
  signal?: AbortSignal,
): Promise<string | null> {
  const previous = identities.get(path);
  if (previous !== undefined) return previous;
  const identity = await within(
    path,
    () =>
      nativeRealpath(path).catch((error: unknown) => {
        if (absent(error)) missing?.add(path);
        throw error;
      }),
    unanswered,
    signal,
  );
  if (identity !== null) {
    identities.set(path, identity);
    identities.set(identity, identity);
  }
  return identity;
}

const GIT_DISCOVERY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

/** Whether git run in `folder` reaches the worktree root above it: no variable redirects or stops it, nor a mount point. */
async function gitReachesRoot(folder: string, worktree: string, operation?: StimContext): Promise<boolean> {
  if (GIT_DISCOVERY_ENV.some((name) => operation?.env[name])) return false;
  const device = async (path: string) =>
    (await within(path, () => stat(path), undefined, operation?.signal))?.dev ?? null;
  const own = await device(folder);
  return own !== null && own === (await device(worktree));
}

/** One targeted check asks git once per repository: every worktree of a repository gets the same list. */
async function listRepository(
  root: string,
  listings: Map<string, RepositoryListing>,
  list: () => Promise<RepositoryListing>,
  operation?: StimContext,
): Promise<RepositoryListing> {
  const commonDir = await within(root, () => gitCommonDirOnDiskAsync(root), undefined, operation?.signal);
  const shared = commonDir === null ? undefined : listings.get(commonDir);
  const holder = shared?.entries
    .filter((entry) => inside(root, entry.path))
    .toSorted((a, b) => b.path.length - a.path.length)[0];
  if (
    shared &&
    holder &&
    !holder.bare &&
    !holder.prunable &&
    (holder.path === root || (await gitReachesRoot(root, holder.path, operation)))
  )
    return shared;
  const listing = await list();
  if (commonDir !== null && !('refusal' in listing)) listings.set(commonDir, listing);
  return listing;
}

async function readRepository(
  root: string,
  operation?: StimContext,
  targets?: ReadonlySet<string>,
  unanswered?: () => void,
  managedRoots: readonly string[] = [],
  listings?: Map<string, RepositoryListing>,
): Promise<DiscoveryRepository | null> {
  operation?.signal.throwIfAborted();
  const list = () =>
    resolveSourceCheckoutAsync(root, {
      env: operation?.env ?? {},
      signal: operation?.signal,
      declareFor: operation,
      cache: targets ? false : undefined,
      timeoutMs: targets ? READ_TIMEOUT_MS : undefined,
      onReadFailure:
        unanswered &&
        ((error) => {
          if (
            !(
              error instanceof Error &&
              'stderr' in error &&
              /^fatal: not a git repository \(or any (?:of the parent directories\): \.git|parent up to mount point [^\r\n]+\))\r?$/m.test(
                String(error.stderr),
              )
            )
          )
            unanswered();
        }),
    });
  const { entries, ...source } = listings ? await listRepository(root, listings, list, operation) : await list();
  if ('refusal' in source) {
    if (entries.length) unanswered?.();
    return null;
  }
  const homes = darwinPrivacyHomes();
  const allowedByExplicit = (path: string): boolean =>
    inside(path, root) || inside(root, path) || managedRoots.some((managed) => inside(path, managed));
  const kept: { path: string }[] = [];
  for (const entry of entries) {
    if (entry.bare || entry.prunable) continue;
    if (targets) {
      if (entry.path === source.path || targets.has(entry.path) || inside(root, entry.path)) kept.push(entry);
    } else if (
      !(isMacosPrivacyPath(entry.path, homes) && !allowedByExplicit(entry.path)) &&
      (await within(entry.path, () => stat(entry.path), undefined, operation?.signal)) !== null
    ) {
      kept.push(entry);
    }
  }
  return {
    entries: kept,
    main: source.path,
    prunableTargets: unanswered
      ? entries.filter((entry) => !entry.bare && entry.prunable && targets?.has(entry.path)).map(({ path }) => path)
      : undefined,
  };
}

export async function targetedCheckouts(
  config: Config | null,
  known: readonly string[],
  roots: readonly string[],
  operation?: StimContext,
  {
    nodeWorktrees = false,
    unanswered,
    listings = new Map(),
  }: { nodeWorktrees?: boolean; unanswered?: () => void; listings?: Map<string, RepositoryListing> } = {},
): Promise<DiscoveredCheckout[]> {
  if (!roots.length) return [];
  const scoped = isScopedHome(operation?.env);
  const env = operation?.env ?? {};
  const automatic = !scoped && autoDiscoverEnabled(config, env);
  const missingFolders = unanswered ? new Set<string>() : undefined;
  const paths = new Set<string>();
  const identities = new Map<string, string>();
  const configured = await canonicalDiscoverRootsAsync(
    config,
    env,
    operation?.signal,
    unanswered,
    missingFolders,
    identities,
  );
  const repositories = new Map<string, DiscoveryRepository | null>();
  const read = async (root: string) => {
    if (repositories.has(root)) return repositories.get(root) ?? null;
    const repository = await readRepository(root, operation, paths, unanswered, selection.roots, listings);
    const main = repository
      ? await scopeIdentity(repository.main, identities, unanswered, undefined, operation?.signal)
      : null;
    const current = repository && main !== null ? Object.assign({}, repository, { main }) : null;
    repositories.set(root, current);
    if (current) repositories.set(current.main, current);
    return current;
  };
  const selection: TargetedDiscovery = {
    paths,
    identities,
    roots: [],
    known: [],
    read,
    requested: new Map(),
    unanswered,
  };
  for (const folder of configured) {
    const identity = await scopeIdentity(folder, selection.identities, unanswered, missingFolders, operation?.signal);
    if (identity !== null) selection.roots.push(identity);
  }
  if (missingFolders?.size) {
    const missing = [...missingFolders];
    if (missing.some((folder) => roots.some((root) => inside(root, folder)))) unanswered?.();
    else if (missing.some(missingRootMayBeAliased)) {
      for (const root of roots) {
        operation?.signal.throwIfAborted();
        if ((await scopeIdentity(root, identities, unanswered, undefined, operation?.signal)) !== null) continue;
        unanswered?.();
        break;
      }
    }
  }
  if (!automatic && !selection.roots.length) return [];
  const wanted = selection.requested;
  for (const root of roots) {
    operation?.signal.throwIfAborted();
    const identity = await scopeIdentity(root, selection.identities, unanswered, undefined, operation?.signal);
    if (identity === null) {
      if (automatic || selection.roots.some((folder) => inside(root, folder))) unanswered?.();
      continue;
    }
    if (!automatic && !selection.roots.some((folder) => inside(identity, folder))) continue;
    wanted.set(identity, root);
    selection.paths.add(identity);
    selection.paths.add(root);
  }
  if (!wanted.size) return [];
  const missing = new Set<string>();
  for (const root of new Set([...known, ...Object.keys(config?.projects ?? {})])) {
    const identity = await scopeIdentity(root, selection.identities, unanswered, missing, operation?.signal);
    if (identity === null) {
      if (missing.has(root)) continue;
      return [];
    }
    selection.known.push(identity);
  }
  if (!scoped)
    for (const root of wanted.keys()) {
      const repository = await read(root);
      if (repository) selection.paths.add(repository.main);
    }
  const { found, children } = await computeDiscovered(config, known, operation, undefined, selection);
  if (unanswered) {
    const classified = new Set(found.map(({ path }) => path));
    const uncertainChildren = new Set(
      children
        .filter(
          ({ origin, path, recognised, node }) =>
            origin === 'root' || (origin === 'sibling' && !recognised && !node && !repositories.get(path)),
        )
        .map(({ path }) => path),
    );
    for (const path of wanted.keys()) {
      if (classified.has(path) || selection.known.some((root) => touches(path, root))) continue;
      if (
        uncertainChildren.has(path) ||
        (selection.roots.some((root) => inside(path, root)) && recognition(path) !== true)
      ) {
        unanswered();
        break;
      }
    }
  }
  return found.flatMap((checkout) => {
    const original = wanted.get(checkout.path);
    return (!checkout.node || (nodeWorktrees && checkout.node === 'linked')) && original !== undefined
      ? [Object.assign({}, checkout, { path: original })]
      : [];
  });
}

async function computeDiscovered(
  config: Config | null,
  known: readonly string[],
  operation?: StimContext,
  automaticOverride?: boolean,
  targeted?: TargetedDiscovery,
): Promise<Discovery> {
  const env = operation?.env ?? {};
  const scoped = isScopedHome(operation?.env);
  const automatic = !scoped && (automaticOverride ?? autoDiscoverEnabled(config, env));
  const canonicalRoots = targeted?.roots ?? (await canonicalDiscoverRootsAsync(config, env, operation?.signal));
  const homes = darwinPrivacyHomes();
  const canonicalOf = (path: string) =>
    targeted ? Promise.resolve(path) : boundedCanonical(path, operation?.signal, homes, canonicalRoots);
  const targets = targeted?.paths;
  const repositories: DiscoveryRepository[] = [];
  const folders = new Map<string, string>();
  const children: DiscoveryChild[] = [];
  const read =
    targeted?.read ?? ((root: string) => readRepository(root, operation, undefined, undefined, canonicalRoots));
  if (automatic) {
    const seen = new Set<string>();
    for (const root of Object.keys(config?.projects ?? {}).filter(isAbsolute)) {
      const current = targeted ? targeted.identities.get(root) : root;
      if (!current) {
        targeted?.unanswered?.();
        continue;
      }
      if (!targeted && (await within(root, () => stat(root), undefined, operation?.signal)) === null) continue;
      const repository = await read(current);
      if (!repository) {
        targeted?.unanswered?.();
        continue;
      }
      const holder = targeted
        ? repository.entries
            .filter((entry) => inside(current, entry.path))
            .toSorted((a, b) => b.path.length - a.path.length)[0]
        : matchWorktreeEntry(repository.entries, root);
      const holderCanonical = await canonicalOf(holder?.path ?? repository.main);
      const mainCanonical = await canonicalOf(repository.main);
      for (const folder of [dirname(holderCanonical), dirname(mainCanonical)])
        if (!isBroadFolder(folder) && !isMacosPrivacyPath(folder, homes)) folders.set(folder, repository.main);
      if (!seen.has(repository.main)) {
        seen.add(repository.main);
        repositories.push(repository);
      }
    }
  }
  for (const [folder, from] of folders)
    children.push(...(await childrenOf(folder, 'sibling', from, operation, targets, targeted?.unanswered)));
  for (const root of canonicalRoots)
    children.push(...(await childrenOf(root, 'root', root, operation, targets, targeted?.unanswered)));
  if (!scoped) {
    const seen = new Set(repositories.map(({ main }) => main));
    const reached = new Set<string>();
    for (const repo of repositories) for (const { path } of repo.entries) reached.add(await canonicalOf(path));
    const byKind = (node?: NodeCheckout) => children.filter((child) => (node ? child.node === node : child.recognised));
    for (const child of [...byKind(), ...byKind('source'), ...byKind('linked')]) {
      if (reached.has(child.path)) continue;
      const repository = await read(child.path);
      if (!repository || seen.has(repository.main)) continue;
      seen.add(repository.main);
      for (const { path } of repository.entries) reached.add(await canonicalOf(path));
      repositories.push(child.node ? { ...repository, node: true } : repository);
    }
  }
  const worktrees: { path: string; from: string; node?: NodeCheckout; reduceOnly?: true }[] = [];
  const outside: Discovery['outside'] = [];
  for (const { entries, main, node, prunableTargets } of repositories) {
    const kind = node ? { node: 'linked' as const } : {};
    const canonicalMain = await canonicalOf(main);
    const inScope = (path: string) =>
      automatic
        ? worktreeInScope(path, {
            main: canonicalMain,
            folders: [...folders.keys()],
            roots: canonicalRoots,
          })
        : canonicalRoots.some((root) => inside(path, root));
    if (prunableTargets?.some(inScope)) targeted?.unanswered?.();
    for (const entry of entries) {
      if (targets && !targets.has(entry.path)) continue;
      const path = await canonicalOf(entry.path);
      if (path === canonicalMain) continue;
      if (inScope(path)) worktrees.push({ path, from: main, ...kind });
      // @ref LLP 0004#a-linked-worktree-in-another-tools-folder-is-reduced -- reduce only, inside the home directory only
      else if (!node && automatic && isHomeLocation(path)) worktrees.push({ path, from: main, reduceOnly: true });
      else if (!node) outside.push({ path, from: main });
    }
  }
  const allowed = children.filter(
    (child) => canonicalRoots.some((root) => inside(child.path, root)) || !isProtectedLocation(child.path),
  );
  const knownRoots = targeted?.known ?? [];
  if (!targeted) {
    for (const path of known) knownRoots.push(await boundedCanonical(path, operation?.signal, homes, canonicalRoots));
  }
  const everything = selectDiscovered({ known: knownRoots, worktrees, children: allowed });
  const listed = new Set(everything.map(({ path }) => path));
  const coveredByKnown = (path: string) => knownRoots.some((root) => inside(path, root) || inside(root, path));
  return {
    found: everything,
    children: allowed,
    outside: outside.filter(({ path }) => !listed.has(path) && !coveredByKnown(path)),
  };
}

/** What the last full scan found that this Stim home does not fully manage. */
export interface UnmanagedScanFinds {
  /** The `ranAt` of the scan result these were classified from. */
  scanRanAt: number;
  /** Scan finds outside a home dot-folder that were not covered by the census. */
  scanFinds: string[];
  /** Scan finds under a home dot-folder that were not covered by the census. */
  dotFolder: string[];
  /**
   * With `maintenance.autoDiscover` off, the checkouts automatic discovery would reach (siblings and linked worktrees of
   * known repositories) that no route reaches now: Stim does nothing with them.
   */
  untracked: string[];
  /** Finds, of either kind, whose validity a read that did not answer left unestablished: neither managed nor gone. */
  unchecked: string[];
  /** The existing, non-broad `maintenance.managedFolders` folders with symlinks resolved, as this classification used. */
  canonicalRoots: string[];
  /** The `maintenance.autoDiscover` value this classification used. */
  autoDiscover: boolean;
}

const touches = (path: string, other: string): boolean =>
  path === other || path.startsWith(`${other}${sep}`) || other.startsWith(`${path}${sep}`);

// @ref LLP 0004#tool-folders-and-the-full-scan -- the scan reports, it never selects
/**
 * The scan finds that are not managed through another route: a find, in a home dot-folder or not, is unmanaged unless a
 * registered project, a discovered checkout or an untracked checkout touches it. Discovery never selects a scan find, so
 * no pass acts on one. With `maintenance.autoDiscover` off it also computes what automatic discovery would select and
 * lists what it adds as `untracked`; this is the one place that runs automatic discovery while the setting is off, in the
 * daemon's census, not in a pass. `untrackedBefore`, the list an earlier census computed, is reused instead of computing
 * it again. Lying inside a `maintenance.managedFolders` folder is not coverage: discovery reaches only the direct
 * children of a root and the worktrees git lists, and a find it did not select stays listed. Each find is revalidated
 * (`scanEntryValid`); one whose revalidation did not answer is `unchecked` (when no route covers it), never dropped. A
 * scoped STIM_HOME scans nothing and so finds nothing. Null when there is no usable scan result.
 *
 * It computes discovery anew rather than through the per-operation memo the passes share, and returns the `ranAt` of
 * the one scan result it reads, so the census records the scan it classified.
 */
export async function unmanagedScanFinds(
  config: Config | null,
  known: readonly string[],
  operation: StimContext,
  { untrackedBefore }: { untrackedBefore?: readonly string[] } = {},
): Promise<UnmanagedScanFinds | null> {
  const scan = readDiscoveryScan();
  if (!scan) return null;
  const automatic = autoDiscoverEnabled(config, operation.env);
  if (isScopedHome(operation.env))
    return {
      scanRanAt: scan.ranAt,
      scanFinds: [],
      dotFolder: [],
      untracked: [],
      unchecked: [],
      canonicalRoots: [],
      autoDiscover: automatic,
    };
  const found = (await computeDiscovered(config, known, operation)).found.filter((checkout) => !checkout.node);
  const managed = new Set(found.map(({ path }) => path));
  const knownRoots = known.map(canonicalPath);
  // @ref LLP 0004#automatic-discovery-is-off-by-default -- the census lists what turning it on would add
  const untracked = automatic
    ? []
    : untrackedBefore
      ? untrackedBefore.filter((path) => !managed.has(path) && !knownRoots.some((root) => touches(path, root)))
      : (await computeDiscovered(config, known, operation, true)).found
          // @ref LLP 0004#a-linked-worktree-in-another-tools-folder-is-reduced -- never offered to maintenance.managedFolders
          .filter(
            (checkout) =>
              !checkout.node &&
              !managed.has(checkout.path) &&
              !(checkout.reduceOnly && !knownRoots.some((root) => touches(checkout.path, root))),
          )
          .map(({ path }) => path);
  const home = canonicalPath(homedir());
  const roots = canonicalDiscoverRoots(config, operation.env);
  const rules = { home, isCheckout: recognition, skip: scanSkipper(home) };
  const ancestors = new Map();
  const covered = (path: string): boolean =>
    !isAbsolute(path) ||
    knownRoots.some((root) => touches(path, root)) ||
    found.some((checkout) => touches(path, checkout.path)) ||
    untracked.some((checkout) => touches(path, checkout));
  const scanFinds: string[] = [];
  const dotFolder: string[] = [];
  const unchecked: string[] = [];
  for (const [path, dot] of [
    ...scan.found.map((find) => [find, false] as const),
    ...scan.dotFolderFound.map((find) => [find, true] as const),
  ]) {
    operation.signal.throwIfAborted();
    if (covered(path)) continue;
    const state = await scanEntryValid(path, { ...rules, ancestors });
    if (state === 'pending') unchecked.push(path);
    else if (state === 'valid' && (dot || roots.some((root) => inside(path, root)) || !isProtectedLocation(path)))
      (dot ? dotFolder : scanFinds).push(path);
  }
  return {
    scanRanAt: scan.ranAt,
    scanFinds: scanFinds.toSorted(),
    dotFolder: dotFolder.toSorted(),
    untracked,
    unchecked: unchecked.toSorted(),
    canonicalRoots: roots,
    autoDiscover: automatic,
  };
}
