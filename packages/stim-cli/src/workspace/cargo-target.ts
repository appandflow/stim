import { lstatSync, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { releaseReserveWhenFull } from '../disk-reserve.ts';
import { declaresPackage } from '../project-plugin.ts';
import { getExecutor } from '../exec.ts';
import { addSize, measureDirectoryAsync, type DirectorySize } from '../fs-util.ts';
import {
  projectOutputMembers,
  projectOutputs,
  type DeclaredMembers,
  type OutputClean,
  type ProjectOutputs,
} from '../integrations/project-outputs.ts';
import { pluginProjectAt } from '../integrations/plugin-projects.ts';
import { bundledProjectIds } from '../integrations/projects.ts';
import { withCargoLocks } from './cargo-lock.ts';
import { isKeypairName } from './rescue.ts';
import { cargoTargetDirsAsync, recentWrite } from './regenerable-dirs.ts';
import { othersRunningAsync, readRunningProcessesAsync, runningFromReason } from './running-from.ts';

const CARGO_PROFILE_IDLE_MS: number = 24 * 3_600_000;

const FINGERPRINT = '.fingerprint';
const UNIT_FINGERPRINT = 'fingerprint';
const PROFILE_PARTS = [FINGERPRINT, 'deps', 'build', 'incremental'];
/** The files Cargo itself writes in a target triple directory; any other entry there belongs to something else. */
const CARGO_TRIPLE_FILES = new Set(['CACHEDIR.TAG', '.rustc_info.json', '.cargo-lock']);
/** Cargo 1.97 locks the build and artifact directories separately and takes .cargo-lock for older Cargo. */
export const PROFILE_LOCKS: readonly string[] = ['.cargo-lock', '.cargo-build-lock', '.cargo-artifact-lock'];
const CACHEDIR_TAG = 'CACHEDIR.TAG';

/** What the project types' declared outputs (`projectOutputs`) tell the trims and the remover, read once per pass. */
interface OutputRules {
  declared: { project: ProjectOutputs; output: ProjectOutputs['outputs'][number] }[];
  unentered: ReadonlySet<string>;
  /** The lock files Cargo and project types take in a `target/`, which a delete leaves in place. */
  lockFiles: ReadonlySet<string>;
  notProfiles: ReadonlySet<string>;
}

let rulesRead: { from: readonly ProjectOutputs[]; rules: OutputRules } | null = null;

function outputRules(): OutputRules {
  const from = projectOutputs();
  if (rulesRead?.from === from) return rulesRead.rules;
  const declared = from.flatMap((project) => project.outputs.map((output) => ({ project, output })));
  rulesRead = {
    from,
    rules: {
      declared,
      unentered: new Set(declared.flatMap(({ output }) => output.unenteredDirs)),
      lockFiles: new Set([...PROFILE_LOCKS, ...declared.flatMap(({ output }) => output.keptFiles)]),
      notProfiles: new Set(declared.flatMap(({ output }) => output.notProfiles)),
    },
  };
  return rulesRead.rules;
}

// @ref LLP 0023#project-plugin-manifest-data -- a known plugin's data is served only by the members of that package
/**
 * The declared outputs whose code Stim does not run: those of a project plugin with no members among `members`, since
 * `plugins` does not name it or its manifest names no module, and Stim's copy of a known plugin's data while no member
 * of that package is among them. Stim keeps what they claim instead of reading or cleaning it.
 */
const withoutCode = ({ declared }: OutputRules, members: readonly DeclaredMembers[]) =>
  declared.filter(
    ({ project }) =>
      !members.some(
        (each) => each.project.plugin === project.plugin && (project.known || each.project.id === project.id),
      ),
  );

function ownedEntry(target: string, { declared }: OutputRules): { name: string; entry: string } | undefined {
  for (const { project, output } of declared) {
    const entry = output.ownedEntries.find((name) => lstatSync(join(target, name), { throwIfNoEntry: false }));
    if (entry) return { name: project.name, entry };
  }
  return undefined;
}

/** What an earlier engine's staged trim left, which may hold records it moved aside; nothing removes it automatically. */
const staging = (name: string): boolean => name === '.stim-trimmed' || name.startsWith('.stim-not-restored-');
const CANNOT_READ = 'the files processes hold open cannot be read';
const DEADLINE_KEPT = 'the rest was left at the build headroom deadline';
/** Solana's `cargo build-sbf` and Anchor keep each program's private key in `deploy/<program>-keypair.json`. */
const KEYPAIR_DIR = 'deploy';
const isKeypairDir = (name: string): boolean => name.toLowerCase() === KEYPAIR_DIR;

/**
 * The top-level entries of `target` the dormant delete removes (`output`), and those it keeps (`kept`): a symbolic link,
 * which a delete must not go through, a `deploy/` directory holding a `*-keypair.json`, both names in any letter case,
 * Cargo's `CACHEDIR.TAG`, which Cargo writes only when it creates the `target/` and by which Stim recognises it, and an
 * earlier engine's `.stim-trimmed` or `.stim-not-restored-*`.
 * Null when `target` cannot be listed.
 */
async function targetEntries(target: string): Promise<{ output: string[]; kept: string[] } | null> {
  const entries = await readdir(target, { withFileTypes: true }).catch(() => null);
  if (!entries) return null;
  const output: string[] = [];
  const kept: string[] = [];
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const keypairs = isKeypairDir(entry.name) && entry.isDirectory() && (await holdsKeypair(join(target, entry.name)));
    (entry.isSymbolicLink() || keypairs || entry.name === CACHEDIR_TAG || staging(entry.name) ? kept : output).push(
      entry.name,
    );
  }
  return { output, kept };
}

/** Why a `target/` for which `removablePaths` lists nothing stays. */
export const NOTHING_TO_REMOVE = 'it holds nothing the Cargo delete removes';

/**
 * What the dormant delete would remove from `target`, as absolute paths: each top-level entry of `targetEntries`' output
 * but one that holds only what the remover leaves (lock files, keypairs and links). For a `target/` a project type's own
 * cleaner deletes it is an upper bound, since that cleaner decides at the delete what goes; Stim does not run it to plan,
 * because a run may write the project's records into the `target/` and make it look used.
 */
export async function removablePaths(target: string): Promise<{ paths: string[] } | { kept: string }> {
  const names = await removableEntries(target, outputRules());
  return names ? { paths: names.map((name) => join(target, name)) } : { kept: `${target} cannot be listed` };
}

/** The top-level entries of `target` that `removablePaths` lists, or null when `target` cannot be listed. */
async function removableEntries(target: string, rules: OutputRules): Promise<string[] | null> {
  const entries = await targetEntries(target);
  if (!entries) return null;
  const output: string[] = [];
  for (const name of entries.output) if (!(await leftAlone(join(target, name), rules))) output.push(name);
  return output;
}

// @ref LLP 0023#project-plugin-manifest-data -- only a known plugin's own package, installed by Stim, cleans what its row claims
/**
 * Whose cleaner may clean `dir`, the output folder of the project whose files `app` holds beside it, each of any kind: a
 * link counts too. A folder a known plugin's row claims goes only to a member of that package Stim installed whose
 * manifest claims it too, and any other folder to the first member in `plugins` order that claims it. `kept` names the
 * project whose folder stays whole instead: the known row with no such member, or a plugin's declared output whose code
 * Stim does not run (`withoutCode`), even when another plugin's cleaner also claims it, or the cleaner's project when
 * `app` declares none of its package dependencies or, for a folder no known row claims, another plugin serves `app`
 * (`pluginProjectAt`).
 */
function outputCleaner(
  app: string,
  dir: string,
  rules: OutputRules,
  members: readonly DeclaredMembers[],
): { cleaner: DeclaredMembers | undefined } | { kept: ProjectOutputs } {
  const claims = (project: ProjectOutputs): boolean =>
    project.outputs.some(
      (output) =>
        output.dir === dir &&
        output.beside.every((name) => lstatSync(join(app, name), { throwIfNoEntry: false }) !== undefined),
    );
  const known = rules.declared.find(({ project }) => project.known && claims(project))?.project;
  const own =
    known && members.find((each) => each.stimInstalled && each.project.plugin === known.plugin && claims(each.project));
  const kept = known && !own ? known : withoutCode(rules, members).find(({ project }) => claims(project))?.project;
  if (kept) return { kept };
  const cleaner = own ?? members.find(({ project }) => claims(project));
  if (!cleaner) return { cleaner };
  // @ref LLP 0023#project-plugin-detection -- a cleaner runs only for a project its package dependencies match and no other plugin serves
  const dependencies = cleaner.project.packageDependencies;
  const served = pluginProjectAt(app, bundledProjectIds())?.package;
  return (dependencies && !declaresPackage(app, dependencies)) || (!own && served && served !== cleaner.project.plugin)
    ? { kept: cleaner.project }
    : { cleaner };
}

/** Why the project type `name`'s cleaner removed nothing, for a kept detail. */
function cleanerKept(name: string, report: OutputClean): string {
  if ('unknown' in report) return `${name}'s clean ended without a report: ${report.unknown}`;
  if ('unsupported' in report) return `${name}'s cleaner cannot run, so Stim keeps it: ${report.unsupported}`;
  if (report.status === 'busy') return `${name} reports it in use: ${report.held.join(', ')}`;
  return `${name}'s cleaner ${report.status === 'refused' ? 'refuses it' : 'failed'}: ${report.error ?? 'no reason given'}`;
}

/**
 * Whether the remover would leave everything at `path`: it holds nothing but lock files, keypairs and links, and is not
 * an empty directory, which the remover removes.
 */
async function leftAlone(path: string, rules: OutputRules): Promise<boolean> {
  const stat = await lstat(path).catch(() => null);
  if (!stat) return true;
  if (!stat.isDirectory()) return kept(basename(path), rules);
  if (rules.unentered.has(basename(path))) return true;
  const names = await readdir(path).catch(() => null);
  if (!names) return true;
  if (!names.length) return false;
  for (const name of names) if (!(await leftAlone(join(path, name), rules))) return false;
  return true;
}

/** Whether the directory at `path` holds a `*-keypair.json` in any letter case, or cannot be read to tell. */
async function holdsKeypair(path: string): Promise<boolean> {
  const names = await readdir(path).catch(() => null);
  return !names || names.some(isKeypairName);
}

const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';

export interface CargoProfile {
  /** The profile directory relative to `target/`: `debug` or `<triple>/<profile>`. */
  path: string;
  /** When a build last wrote it or a project type's records last date it, in ms, or null when that cannot be read. */
  lastUsedMs: number | null;
}

/**
 * The profile directories no build has written or read for `idleMs`, as the paths to remove: a profile alone, or a
 * target triple whole once every profile in it qualifies and the triple holds nothing else (`extras` names the
 * triples that do). A profile whose last use is unknown stays.
 */
export function staleCargoPaths(
  profiles: readonly CargoProfile[],
  extras: ReadonlySet<string>,
  now: number,
  idleMs: number = CARGO_PROFILE_IDLE_MS,
): string[] {
  const stale = (profile: CargoProfile) => profile.lastUsedMs !== null && now - profile.lastUsedMs > idleMs;
  const triples = new Map<string, CargoProfile[]>();
  for (const profile of profiles) {
    const slash = profile.path.indexOf('/');
    if (slash > 0)
      triples.set(profile.path.slice(0, slash), [...(triples.get(profile.path.slice(0, slash)) ?? []), profile]);
  }
  const paths: string[] = [];
  for (const profile of profiles) {
    if (!stale(profile)) continue;
    const triple = profile.path.includes('/') ? profile.path.slice(0, profile.path.indexOf('/')) : null;
    if (triple === null) paths.push(profile.path);
    else if (!(triples.get(triple) ?? []).every(stale) || extras.has(triple)) paths.push(profile.path);
    else if (!paths.includes(triple)) paths.push(triple);
  }
  return paths.filter((path) => !paths.some((other) => path.startsWith(`${other}/`)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

function entriesOf(path: string): Dirent[] | null {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return null;
  }
}

function subdirectories(path: string): Dirent[] | null {
  return entriesOf(path)?.filter((entry) => entry.isDirectory()) ?? null;
}

/** Whether Cargo built in `dir`: it holds `.fingerprint/`, or since Cargo 1.100 `build/` beside a `.cargo-lock`. */
function isProfile(dir: string): boolean {
  const entry = (name: string) => lstatSync(join(dir, name), { throwIfNoEntry: false });
  try {
    return (
      entry(FINGERPRINT)?.isDirectory() === true ||
      (entry('build')?.isDirectory() === true && entry('.cargo-lock')?.isFile() === true)
    );
  } catch {
    return false;
  }
}

/** The paths of the directories in `path`; throws when it cannot be listed. */
const directoriesIn = (path: string): string[] =>
  readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => join(path, name));

/**
 * The files Cargo 1.100 rewrites when it compiles a unit, since nothing above `build/<package>/<hash>/` shows a rebuild,
 * or null when a directory there cannot be listed. None without `build`.
 */
function unitStamps(profile: string): string[] | null {
  const build = join(profile, 'build');
  try {
    if (!lstatSync(build, { throwIfNoEntry: false })?.isDirectory()) return [];
    return directoriesIn(build)
      .flatMap(directoriesIn)
      .map((unit) => join(unit, UNIT_FINGERPRINT, 'invoked.timestamp'));
  } catch {
    return null;
  }
}

function profilePaths(
  target: string,
  { notProfiles }: OutputRules,
): { profiles: string[]; extras: Set<string> } | null {
  const profiles: string[] = [];
  const extras = new Set<string>();
  const top = subdirectories(target);
  if (!top) return null;
  for (const first of top) {
    if (notProfiles.has(first.name) || staging(first.name)) continue;
    if (isProfile(join(target, first.name))) {
      profiles.push(first.name);
      continue;
    }
    const inner = entriesOf(join(target, first.name));
    if (!inner) return null;
    for (const second of inner) {
      if (second.isDirectory() && isProfile(join(target, first.name, second.name)))
        profiles.push(`${first.name}/${second.name}`);
      else if (second.isDirectory() || !CARGO_TRIPLE_FILES.has(second.name)) extras.add(first.name);
    }
  }
  return { profiles, extras };
}

// @ref LLP 0005#the-size-cap -- modification times only; APFS records no reads
function newestMtime(profile: string): number | null {
  const stamps = unitStamps(profile);
  if (!stamps) return null;
  let newest = -Infinity;
  for (const path of [profile, ...PROFILE_PARTS.map((part) => join(profile, part)), ...stamps]) {
    try {
      newest = Math.max(newest, statSync(path).mtimeMs);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || path === profile) return null;
    }
  }
  return newest;
}

/**
 * When Cargo last built a unit in `profile` of `target`, in ms, or null when it holds none or no Cargo lock file. A unit
 * is an entry of `.fingerprint/`, or since Cargo 1.100 a `build/<package>/<hash>/` with a `fingerprint/`.
 */
export function cargoProfileBuiltAt(target: string, profile: string): number | null {
  const dir = join(target, profile);
  if (!lstatSync(join(dir, '.cargo-lock'), { throwIfNoEntry: false })?.isFile()) return null;
  const below = (path: string) => (subdirectories(path) ?? []).map(({ name }) => join(path, name));
  const units = [
    ...below(join(dir, FINGERPRINT)),
    ...below(join(dir, 'build'))
      .flatMap(below)
      .map((unit) => join(unit, 'fingerprint')),
  ];
  const built = units.flatMap((unit) => {
    const at = lstatSync(join(unit, 'invoked.timestamp'), { throwIfNoEntry: false })?.mtimeMs;
    return at === undefined ? [] : [at];
  });
  return built.length ? built.reduce((newest, at) => Math.max(newest, at)) : null;
}

/** Why the use records in `target` cannot be read: a project plugin's records, which only its module reads; null when it holds none. */
function unreadRecord(target: string, rules: OutputRules, members: readonly DeclaredMembers[]): string | null {
  for (const { project, output } of withoutCode(rules, members))
    if (output.useRecord !== null && lstatSync(join(target, output.useRecord), { throwIfNoEntry: false }))
      return recordReason(project, output.useRecord);
  return null;
}

const recordReason = (project: ProjectOutputs, record: string): string =>
  `${project.name}'s ${record} dates its use, and only the plugin ${project.plugin}'s code, which Stim does not load here, reads it`;

/**
 * What of a Cargo `target/` no build used for a day, as paths relative to it, or why that cannot be told. A profile is
 * in use when a build wrote its directories or a project type's records (`members`) date it that recently; reads leave
 * no trace here, since APFS records an access time only for the first read after a write. Anything unreadable is in use.
 */
export async function staleCargoTargetPaths(
  target: string,
  members: readonly DeclaredMembers[],
  now: number,
  idleMs: number = CARGO_PROFILE_IDLE_MS,
  signal?: AbortSignal,
): Promise<{ paths: string[] } | { refusal: string }> {
  const rules = outputRules();
  const listed = profilePaths(target, rules);
  if (!listed) return { refusal: `${target} cannot be listed` };
  const recorded: ReadonlyMap<string, number>[] = [];
  for (const { members: code } of members) {
    const use = await code.outputUse(target, { signal });
    if ('unknown' in use) return { refusal: use.unknown };
    recorded.push(use.lastUse);
  }
  const unread = unreadRecord(target, rules, members);
  if (unread) return { refusal: unread };
  const profiles: CargoProfile[] = listed.profiles.map((path) => {
    const written = newestMtime(join(target, path));
    return {
      path,
      lastUsedMs: written === null ? null : Math.max(written, ...recorded.map((uses) => uses.get(path) ?? 0)),
    };
  });
  return { paths: staleCargoPaths(profiles, listed.extras, now, idleMs) };
}

/** The profile directories of `target/` as absolute paths, or null when it cannot be listed. */
export function cargoProfileDirs(target: string): string[] | null {
  return profilePaths(target, outputRules())?.profiles.map((path) => join(target, path)) ?? null;
}

const folded = (path: string): string => (FOLD_CASE ? path.toLowerCase() : path);

/**
 * The absolute paths under `target` that `lsof -Fn` lists as open, a working directory or an executable, and `ps`
 * lists in a command line. On a case-insensitive volume the comparison ignores case, since lsof reports the on-disk
 * case and a command line the case the caller typed.
 */
function targetPathsInUse(target: string, lsofNames: string, commandLines: string): string[] {
  const prefix = `${folded(target)}/`;
  const found = new Set<string>();
  for (const line of lsofNames.split('\n')) {
    const name = folded(line.slice(1));
    if (line.startsWith('n') && (name === folded(target) || name.startsWith(prefix))) found.add(name);
  }
  for (const line of commandLines.split('\n')) {
    const text = folded(line);
    for (let at = text.indexOf(prefix); at !== -1; at = text.indexOf(prefix, at + 1)) {
      const end = text.slice(at).search(/\s/);
      found.add(end === -1 ? text.slice(at) : text.slice(at, at + end));
    }
  }
  return [...found];
}

/** Whether a path in `used` is `dir` or inside it. */
function inUse(used: readonly string[], dir: string): boolean {
  const name = folded(dir);
  return used.some((path) => path === name || path.startsWith(`${name}/`));
}

/**
 * The paths under `target` a running process executes from or holds open, from one `lsof` and one `ps` read; process
 * evidence that cannot be read keeps everything.
 */
async function readTargetUse(
  target: string,
  signal?: AbortSignal,
  lowPriority = false,
): Promise<{ used: string[] } | { kept: string }> {
  const exec = getExecutor();
  try {
    const run = (file: string, args: string[], timeoutMs: number) =>
      lowPriority
        ? exec.runFileAsync('nice', ['-n', '19', file, ...args], { timeoutMs, signal })
        : exec.runFileAsync(file, args, { timeoutMs, signal });
    const lsof = await run('lsof', ['-nP', '-w', '-Fn'], 60_000);
    const ps = await run('ps', ['-axww', '-o', 'args='], 30_000);
    return { used: targetPathsInUse(target, lsof, ps) };
  } catch {
    signal?.throwIfAborted();
    return { kept: CANNOT_READ };
  }
}

/**
 * The `<profile>/incremental` directories to remove, largest first, until `needBytes` are covered; all of them when
 * they cannot cover it.
 */
function selectIncremental(candidates: readonly { path: string; bytes: number }[], needBytes: number): string[] {
  const chosen: string[] = [];
  let covered = 0;
  for (const { path, bytes } of candidates.toSorted((a, b) => b.bytes - a.bytes)) {
    if (covered >= needBytes) break;
    chosen.push(path);
    covered += bytes;
  }
  return chosen;
}

export interface CargoTrimResult {
  /** Bytes measured before the removal; 0 when the trim did not measure. */
  bytes: number;
  removed: string[];
  kept: string[];
  /** Set when the target's volume was full and the maintenance disk reserve was released before the trim. */
  reserveReleased?: boolean;
  /** Set when a size walk of a removed path timed out, so `bytes` is a lower bound. */
  partial?: true;
}

async function sizeOf(path: string, signal?: AbortSignal, lowPriority = false): Promise<DirectorySize> {
  return (await measureDirectoryAsync(path, { timeoutMs: 120_000, signal, lowPriority })) ?? { bytes: 0 };
}

/** The bytes a trim counts toward what it must cover: none for a walk that timed out. */
const plannedBytes = ({ bytes, partial }: DirectorySize): number => (partial ? 0 : bytes);

/** Whether the remover leaves the file `name` in place: a lock file Cargo or a project type takes, or a keypair. */
const kept = (name: string, { lockFiles }: OutputRules): boolean => lockFiles.has(name) || isKeypairName(name);

/** What a removal left that is worth reporting: anything but the lock files it always leaves. */
const reported = (left: readonly string[], { lockFiles, unentered }: OutputRules): string[] =>
  left.filter((path) => !lockFiles.has(basename(path)) && !unentered.has(basename(path)));

/** Raised under the Cargo locks to stop a trim or delete and keep the rest of the target, with the reason as message. */
class KeepTarget extends Error {}

// @ref LLP 0005#one-remover -- never through a link, never onto another device, never a lock file or a keypair
/**
 * Removes `path` in place, deepest first: a symbolic link is unlinked and never followed, a directory on a device other
 * than `dev` and a folder a project type declares unentered are not entered, a lock file Cargo or a project type takes
 * and a `*-keypair.json` (any case) are never unlinked, and a directory goes once it is empty. The contents of a
 * `.fingerprint` go before its siblings, so a build after a delete stopped part way rebuilds every unit and reruns its
 * build scripts, and the emptied `.fingerprint` goes after them, so such a profile is still listed and trimmed again. A path already
 * gone counts as removed. In the layout of Cargo 1.100 each unit's `fingerprint` goes before its other files, and the
 * profile's `build` last. Returns the paths it left because of those rules; a directory a build filled again meanwhile
 * stays too. With `keepDir` a directory's contents go but the directory stays.
 */
async function removeInPlace(
  path: string,
  dev: number,
  rules: OutputRules,
  signal?: AbortSignal,
  keepDir = false,
): Promise<string[]> {
  signal?.throwIfAborted();
  const stat = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return [];
  const name = basename(path);
  if (!stat.isDirectory()) {
    if (kept(name, rules)) return [path];
    await unlink(path).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    return [];
  }
  if (stat.dev !== dev || rules.unentered.has(name)) return [path];
  const names = await readdir(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (!names) return [];
  const left: string[] = [];
  if (names.includes(FINGERPRINT))
    left.push(...(await removeInPlace(join(path, FINGERPRINT), dev, rules, signal, true)));
  const rank = (child: string) => (child === UNIT_FINGERPRINT ? -1 : ['build', FINGERPRINT].indexOf(child) + 1);
  for (const child of names.toSorted((a, b) => rank(a) - rank(b)))
    left.push(...(await removeInPlace(join(path, child), dev, rules, signal)));
  if (left.length || keepDir) return left;
  await rmdir(path).catch((error: unknown) => {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
  });
  return [];
}

/** The canonical path and the device and inode of the directory a trim or delete was admitted with. */
export interface AdmittedTarget {
  path: string;
  dev: number;
  ino: number;
}

/** The canonical path and identity of the directory at `registered` now, or why it has none. */
export async function admitCargoTarget(registered: string): Promise<AdmittedTarget | { kept: string }> {
  let path: string;
  try {
    path = realpathSync.native(registered);
  } catch {
    return { kept: `${registered} cannot be resolved to its on-disk path` };
  }
  const stat = await lstat(path).catch(() => null);
  return stat?.isDirectory() ? { path, dev: stat.dev, ino: stat.ino } : { kept: `${registered} is not a directory` };
}

// @ref LLP 0005#one-remover -- one identity check under the locks
/**
 * Throws `KeepTarget` when `registered` no longer names the `admitted` directory: it is not a directory now, is another
 * directory (device and inode), or resolves to another path. Run under the Cargo locks that cover the removal.
 */
async function refuseMoved(registered: string, admitted: AdmittedTarget): Promise<void> {
  const stat = await lstat(registered).catch(() => null);
  if (!stat?.isDirectory()) throw new KeepTarget(`${registered} is no longer a directory, so Stim left it`);
  if (
    stat.dev !== admitted.dev ||
    stat.ino !== admitted.ino ||
    (await realpath(registered).catch(() => null)) !== admitted.path
  )
    throw new KeepTarget(`${registered} is no longer the directory Stim checked, so Stim left it`);
}

/** The lock files of `profile` that exist, or null when it has no `.cargo-lock`, which keeps it. */
function profileLocks(profile: string): string[] | null {
  const locks = PROFILE_LOCKS.map((name) => join(profile, name)).filter(
    (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
  );
  return locks.some((path) => basename(path) === '.cargo-lock') ? locks : null;
}

/**
 * The Cargo lock paths of `target` that exist, whatever they are: in each top-level entry and in each directory directly
 * in one. One that is not a regular file keeps the target in `withCargoLocks`.
 */
function targetLocks(target: string): string[] {
  const locks: string[] = [];
  for (const top of subdirectories(target) ?? []) {
    const dir = join(target, top.name);
    for (const at of [dir, ...(subdirectories(dir) ?? []).map((inner) => join(dir, inner.name))])
      for (const name of PROFILE_LOCKS)
        if (lstatSync(join(at, name), { throwIfNoEntry: false })) locks.push(join(at, name));
  }
  return locks;
}

interface CargoTrimOptions {
  needBytes: number;
  /** The directory the caller admitted (`admitCargoTarget`); the trim keeps the target once `registeredTarget` names another. */
  admitted?: AdmittedTarget;
  incremental?: 'toNeed' | 'all';
  /**
   * Keep the whole target while a process uses any path in it or a build holds any of its Cargo locks, and hold every
   * lock for the whole trim; the size cap at normal pressure. Without it a busy path or profile keeps only itself.
   */
  idleOnly?: boolean;
  /** A profile no build wrote for this long goes whole; default a day. */
  profileIdleMs?: number;
  lowPriority?: boolean;
  now?: number;
  signal?: AbortSignal;
  /** Stops the trim between steps that completed; a step in flight finishes. */
  stop?: AbortSignal;
  /** Whether to walk what is removed to report its bytes; false reports 0. Default true. */
  measure?: boolean;
}

// @ref LLP 0005#the-size-cap -- deleted in place under Cargo's own locks
/**
 * Removes the stale profiles and target triples of `target`, then, while `needBytes` are not covered, the `incremental`
 * directory of each remaining profile, largest first, in place under the profile's Cargo locks, taken exclusively and
 * without waiting. A path a process executes from or holds open stays, and so does a profile whose lock a build holds or
 * that has no `.cargo-lock`; with `idleOnly` either keeps the whole target. Sizes are measured before the locks.
 */
export async function trimCargoTarget(
  registeredTarget: string,
  {
    needBytes,
    incremental = 'toNeed',
    idleOnly = false,
    profileIdleMs = CARGO_PROFILE_IDLE_MS,
    lowPriority = false,
    now = Date.now(),
    signal,
    stop,
    measure = true,
    admitted: given,
  }: CargoTrimOptions,
): Promise<CargoTrimResult> {
  const result: CargoTrimResult = { bytes: 0, removed: [], kept: [] };
  const keep = (why: string): CargoTrimResult => ({ ...result, kept: [...result.kept, why] });
  const admitted = given ?? (await admitCargoTarget(registeredTarget));
  if ('kept' in admitted) return keep(admitted.kept);
  const { path: target, dev } = admitted;
  if (!entriesOf(target)) return keep(`${target} cannot be listed`);
  if (await releaseReserveWhenFull(target)) result.reserveReleased = true;
  const first = await readTargetUse(target, signal, lowPriority);
  if ('kept' in first) return keep(first.kept);
  const { used } = first;
  if (idleOnly && used.length) return keep(`a process uses ${used[0]}, and the cap trims an idle target/ only`);
  const rules = outputRules();
  const stale = await staleCargoTargetPaths(target, await projectOutputMembers(), now, profileIdleMs, signal);
  if ('refusal' in stale) return keep(stale.refusal);
  const profilesAt = (dir: string): string[] =>
    isProfile(dir) ? [dir] : (subdirectories(dir) ?? []).map((entry) => join(dir, entry.name));
  type Step = { dir: string; label: string; profiles: string[]; size: DirectorySize };
  const steps: Step[] = [];
  for (const path of stale.paths) {
    const dir = join(target, path);
    steps.push({
      dir,
      label: path,
      profiles: profilesAt(dir),
      size: measure ? await sizeOf(dir, signal, lowPriority) : { bytes: 0 },
    });
  }
  const covered = steps
    .filter(({ dir, profiles }) => !inUse(used, dir) && profiles.every((profile) => profileLocks(profile)))
    .reduce((sum, { size }) => sum + plannedBytes(size), 0);
  if (incremental === 'all' || covered < needBytes) {
    const gone = stale.paths.map((path) => join(target, path));
    const candidates: { path: string; bytes: number }[] = [];
    const sizes = new Map<string, DirectorySize>();
    for (const profile of cargoProfileDirs(target) ?? []) {
      if (gone.some((path) => profile === path || profile.startsWith(`${path}/`))) continue;
      const dir = join(profile, 'incremental');
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (incremental === 'toNeed' && inUse(used, profile)) continue;
      const size = measure || incremental === 'toNeed' ? await sizeOf(dir, signal, lowPriority) : { bytes: 0 };
      sizes.set(dir, size);
      candidates.push({ path: dir, bytes: plannedBytes(size) });
    }
    const chosen =
      incremental === 'all' ? candidates.map(({ path }) => path) : selectIncremental(candidates, needBytes - covered);
    for (const path of chosen)
      steps.push({
        dir: path,
        label: path.slice(target.length + 1),
        profiles: [dirname(path)],
        size: sizes.get(path) ?? { bytes: 0 },
      });
  }
  const step = async ({ dir, label, profiles, size }: Step): Promise<void> => {
    signal?.throwIfAborted();
    if (inUse(used, dir)) {
      result.kept.push(`${label}: a process uses it`);
      return;
    }
    const locks: string[] = [];
    for (const profile of profiles) {
      const found = profileLocks(profile);
      if (!found) {
        result.kept.push(`${label}: ${basename(profile)} has no .cargo-lock to take`);
        return;
      }
      locks.push(...found);
    }
    const done = await withCargoLocks(
      idleOnly ? [] : locks,
      async () => {
        await refuseMoved(registeredTarget, admitted);
        return removeInPlace(dir, dev, rules, signal);
      },
      signal,
    );
    if ('kept' in done) {
      result.kept.push(`${label}: ${done.kept}`);
      return;
    }
    addSize(result, size);
    result.removed.push(label);
    const left = reported(done.value, rules);
    if (left.length) result.kept.push(`${label}: left ${left.join(', ')}`);
  };
  const trim = async (): Promise<void> => {
    for (const next of steps) {
      if (stop?.aborted === true) {
        result.kept.push(DEADLINE_KEPT);
        return;
      }
      await step(next);
    }
  };
  if (!steps.length) return result;
  try {
    if (!idleOnly) {
      await trim();
      return result;
    }
    const held = await withCargoLocks(targetLocks(target), trim, signal);
    return 'kept' in held ? keep(`${held.kept}, and the cap trims an idle target/ only`) : result;
  } catch (error) {
    if (error instanceof KeepTarget) return keep(error.message);
    throw error;
  }
}

/**
 * Why `target` shows use within `idleMs`: a modification time that recent, or one that cannot be read, on the `target/`
 * itself or in a top-level entry (`recentEntryUse`), or a project type's records (`members`) of that time. Null when all
 * of it went unwritten that long.
 */
export async function recentTargetUse(
  target: string,
  members: readonly DeclaredMembers[],
  now: number,
  idleMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const entries = entriesOf(target);
  if (!entries) return `${target} cannot be listed`;
  const root = recentWrite([target], now, idleMs);
  if (root) return root;
  for (const { name } of entries) {
    const why = await recentEntryUse(target, name, members, now, idleMs, signal);
    if (why) return why;
  }
  return null;
}

// @ref LLP 0023#project-plugin-output-members -- a whole delete reads a named plugin's records even without use dating
/**
 * Why a project plugin's records in `target` keep it from a whole delete that dates no other use: its `outputUse`
 * cannot read them, or they date a use within a day. Null when `target` holds no record of a plugin among `members`.
 * The records of `beside`, the project whose cleaner the delete goes to, are left to that cleaner, which judges each
 * unit by them, when Stim installed its plugin.
 */
async function recordedUse(
  target: string,
  members: readonly DeclaredMembers[],
  now: number,
  beside: DeclaredMembers | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const declared of members) {
    // @ref LLP 0023#project-plugin-output-members -- only the cleaner of a plugin Stim installed judges its own records
    if (declared === beside && declared.stimInstalled) continue;
    const { project, members: code } = declared;
    const holds = project.outputs.some(
      ({ useRecord }) => useRecord !== null && lstatSync(join(target, useRecord), { throwIfNoEntry: false }),
    );
    if (!holds) continue;
    const use = await code.outputUse(target, { signal });
    if ('unknown' in use) return use.unknown;
    if ([...use.lastUse.values()].some((at) => now - at <= CARGO_PROFILE_IDLE_MS)) return use.recent;
  }
  return null;
}

/**
 * Why the top-level entry `name` of `target` shows use within `idleMs`: its own modification time, each of its direct
 * children's, a profile in it or directly inside it with its `.fingerprint`, `deps`, `build` and `incremental`, or, for
 * the entry a project type declares holds its records (`useRecord`), a use those records date that recently.
 */
async function recentEntryUse(
  target: string,
  name: string,
  members: readonly DeclaredMembers[],
  now: number,
  idleMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const path = join(target, name);
  const inner = lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? entriesOf(path) : [];
  if (!inner) return `${path} cannot be listed`;
  const written = recentWrite([path, ...inner.map((entry) => join(path, entry.name))], now, idleMs);
  if (written) return written;
  for (const { project, members: code } of members) {
    if (!project.outputs.some(({ useRecord }) => useRecord === name)) continue;
    const use = await code.outputUse(target, { signal });
    if ('unknown' in use) return use.unknown;
    if ([...use.lastUse.values()].some((at) => now - at <= idleMs)) return use.recent;
  }
  const record = withoutCode(outputRules(), members).find(({ output }) => output.useRecord === name);
  if (record) return recordReason(record.project, name);
  const profiles = isProfile(path)
    ? [name]
    : inner
        .filter((entry) => entry.isDirectory() && isProfile(join(path, entry.name)))
        .map((entry) => `${name}/${entry.name}`);
  for (const profile of profiles) {
    const used = newestMtime(profile === name ? path : join(path, profile.slice(name.length + 1)));
    if (used === null) return `the last use of its ${profile} profile cannot be read`;
    if (now - used <= idleMs) return `a build used its ${profile} profile in that time`;
  }
  return null;
}

interface DeleteOptions {
  /**
   * How long the target must show no use (`recentTargetUse`); left out by a caller that already found it unused, which
   * still reads a project plugin's records (`recordedUse`).
   */
  idleMs?: number;
  signal?: AbortSignal;
}

const pluginOutputKept = (target: string, project: ProjectOutputs): string =>
  `it is the ${basename(target)}/ of the ${project.name} project beside it, which the plugin ${project.plugin} declares, and Stim deletes a plugin's output only through the plugin's code, which it does not load here`;

const ownedEntryKept = ({ name, entry }: { name: string; entry: string }): string =>
  `it holds ${name}'s ${entry} but no ${name} app beside it, so it may be shared by ${name} apps`;

/**
 * Why `deleteCargoTarget` keeps `target` whole for who owns it, read without deleting anything: a plugin's declared
 * output whose code Stim does not run, or an entry a project type owns with no such project beside it. Null otherwise.
 */
export async function ownerKeep(target: string): Promise<string | null> {
  const rules = outputRules();
  const owner = outputCleaner(dirname(target), basename(target), rules, await projectOutputMembers());
  if ('kept' in owner) return pluginOutputKept(target, owner.kept);
  if (owner.cleaner) return null;
  const owned = ownedEntry(target, rules);
  return owned ? ownedEntryKept(owned) : null;
}

// @ref LLP 0005#the-dormant-reduction-deletes-an-idle-target-whole -- in place under every profile's Cargo locks
/**
 * Deletes everything in `target` the remover may delete, every top-level entry but a symbolic link and a `deploy/`
 * holding a keypair, that holds anything the remover removes (`removableEntries`), in place under all its Cargo locks,
 * once it is still a Cargo `target/` Stim recognises, shows no use within `idleMs` (`recentTargetUse`), and no process
 * uses any path in it. A `target/` beside a project type's own files goes to that type's cleaner instead
 * (`cleanThrough`), and one holding an entry a project type declares it owns there (`ownedEntry`) with no such project
 * beside it stays. Lock files and keypairs stay, and so does the `target/` while anything is left in it.
 */
export async function deleteCargoTarget(
  registeredTarget: string,
  { idleMs, signal }: DeleteOptions,
): Promise<CargoTrimResult> {
  const result: CargoTrimResult = { bytes: 0, removed: [], kept: [] };
  const keep = (why: string): CargoTrimResult => ({ ...result, kept: [...result.kept, why] });
  if (!(await cargoTargetDirsAsync(dirname(registeredTarget))).includes(registeredTarget))
    return keep('it is no longer a Cargo target/ Stim recognises');
  const admitted = await admitCargoTarget(registeredTarget);
  if ('kept' in admitted) return keep(admitted.kept);
  const { path: target, dev } = admitted;
  const members = await projectOutputMembers();
  const app = dirname(target);
  const rules = outputRules();
  const owner = outputCleaner(app, basename(target), rules, members);
  const cleaner = 'cleaner' in owner ? owner.cleaner : undefined;
  const backoff = cleaner && cleanerBackoff(target);
  if (backoff) return keep(backoff);
  const blocked =
    idleMs === undefined
      ? await recordedUse(target, members, Date.now(), cleaner, signal)
      : await recentTargetUse(target, members, Date.now(), idleMs, signal);
  if (blocked) return keep(blocked);
  const unread = unreadRecord(target, rules, members);
  if (unread) return keep(unread);
  if (await releaseReserveWhenFull(target)) result.reserveReleased = true;
  const names = await removableEntries(target, rules);
  if (!names) return keep(`${target} cannot be listed`);
  if (!names.length) return result;
  const first = await readTargetUse(target, signal);
  if ('kept' in first) return keep(first.kept);
  if (first.used.length) return keep(`a process uses ${first.used[0]}`);
  // @ref LLP 0005#which-targets-stim-manages -- a plugin's declared output beside its project is kept whole, even when another plugin's cleaner also claims it
  if ('kept' in owner) return keep(pluginOutputKept(target, owner.kept));
  if (cleaner) {
    const entries = entriesOf(target);
    if (!entries) return keep(`${target} cannot be listed`);
    const staged = entries.find((entry) => staging(entry.name));
    if (staged)
      return keep(
        `it holds ${staged.name} from an earlier Stim, which ${cleaner.project.name}'s cleaner would remove with what it stages`,
      );
    return cleanThrough(cleaner, app, target, result, signal);
  }
  const owned = ownedEntry(target, rules);
  if (owned) return keep(ownedEntryKept(owned));
  const sizes = new Map<string, DirectorySize>();
  for (const name of names) sizes.set(name, await sizeOf(join(target, name), signal));
  let done: Awaited<ReturnType<typeof withCargoLocks<string[]>>>;
  try {
    done = await withCargoLocks(
      targetLocks(target),
      async () => {
        await refuseMoved(registeredTarget, admitted);
        const left: string[] = [];
        for (const name of names) left.push(...(await removeInPlace(join(target, name), dev, rules, signal)));
        return left;
      },
      signal,
    );
  } catch (error) {
    if (error instanceof KeepTarget) return keep(error.message);
    throw error;
  }
  if ('kept' in done) return keep(done.kept);
  result.removed.push(...names);
  for (const name of names) addSize(result, sizes.get(name));
  const left = reported(done.value, rules);
  if (left.length) result.kept.push(`left ${left.join(', ')}`);
  await rmdir(target).catch(() => {});
  return result;
}

/** When a project type's cleaner last kept each target without removing anything, so a pass within a day asks no more. */
const cleanerKeptAt = new Map<string, { at: number; project: string }>();

/** Why the canonical `target` stays without any check: its project type's cleaner kept it less than a day ago. */
export function cleanerBackoff(target: string): string | null {
  const last = cleanerKeptAt.get(target);
  if (!last || Date.now() - last.at >= CARGO_PROFILE_IDLE_MS) return null;
  return `${last.project}'s cleaner kept it ${Math.round((Date.now() - last.at) / 60_000)} minutes ago; Stim asks again after a day`;
}

// @ref LLP 0005#exact-apps-clean-through-exact -- Stim checks the app is idle, Exact decides what goes
/**
 * Hands the idle app `app`'s `target/` (`target`, canonical) to its project type's cleaner, once no process runs from or
 * works in the app: a dev server or a running app holds no lock the cleaner could see. An unsupported cleaner, or a busy
 * or refused clean, keeps the target. A dry run first lists what goes, which Stim measures; the
 * clean then removes it all or nothing. A failed clean, or one that ends without a report, throws: what it removed is
 * not known. A keep without a removal is not asked again for a day.
 */
async function cleanThrough(
  { project, members }: DeclaredMembers,
  app: string,
  target: string,
  result: CargoTrimResult,
  signal?: AbortSignal,
): Promise<CargoTrimResult> {
  const keep = (why: string): CargoTrimResult => ({ ...result, kept: [...result.kept, why] });
  const keptByCleaner = (why: string): CargoTrimResult => {
    cleanerKeptAt.set(target, { at: Date.now(), project: project.name });
    return keep(why);
  };
  const running = runningFromReason(app, await othersRunningAsync(await readRunningProcessesAsync(signal), signal));
  if (running) return keep(`its app may be in use: ${running.replace(/ it\b/, ' its app')}`);
  const options = signal ? { signal } : {};
  const planned = await members.cleanOutput(target, { ...options, dryRun: true });
  if (!('status' in planned) || planned.status !== 'ok') return keptByCleaner(cleanerKept(project.name, planned));
  if (!planned.remove.length) return keptByCleaner(`${project.name}'s cleaner lists nothing its builds remake`);
  const sizes = new Map<string, DirectorySize>();
  for (const path of planned.remove) sizes.set(path, await sizeOf(path, signal));
  const report = await members.cleanOutput(target, options);
  if ('unknown' in report || ('status' in report && report.status === 'failed'))
    throw new Error(
      'unknown' in report
        ? `${cleanerKept(project.name, report)}; what it removed is not known`
        : `${cleanerKept(project.name, report)}; it had removed ${report.remove.length ? report.remove.join(', ') : 'nothing'}`,
    );
  if ('unsupported' in report || report.status === 'busy' || report.status === 'refused')
    return keptByCleaner(cleanerKept(project.name, report));
  cleanerKeptAt.delete(target);
  result.removed.push(
    ...report.remove.map((path) => (path.startsWith(`${target}/`) ? path.slice(target.length + 1) : path)),
  );
  for (const path of report.remove) addSize(result, sizes.get(path));
  return result;
}
