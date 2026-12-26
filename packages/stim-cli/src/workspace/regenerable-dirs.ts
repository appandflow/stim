import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isRepositoryFolder } from '@stim-cli/core/state';
import { canonicalPath } from '../commands/gc/paths.ts';
import { projectOutputs } from '../integrations/project-outputs.ts';
import { answered, Unanswered } from './bounded-read.ts';
import { gitQuietAsync } from './git.ts';
import { rescueBeforeDelete } from './rescue.ts';
import { APP_DEPENDENCIES } from './project-files.ts';
import { othersRunningAsync, readRunningProcessesAsync, runningFromReason } from './running-from.ts';

export type ArtifactKind = 'build' | 'dependencies';

/**
 * Directories that hold only what a build or an install regenerates, relative to an app or package root. ios/build is
 * not one: `pod install` writes the codegen output (build/generated/ios) and, on React Native 0.88, the podspec
 * facades (scripts/cocoapods/rncore_facades.rb) there, the Pods project references them, and only `pod install`
 * recreates them.
 */
export const ARTIFACT_DIRS: Record<ArtifactKind, readonly string[]> = {
  build: ['android/app/build', 'android/build', 'android/.gradle', '.build'],
  dependencies: ['node_modules', 'ios/Pods'],
};

export type DirRead =
  | { names: string }
  | { directory: string }
  | { signature: string }
  | { manifest: string }
  | { text: string };
export type DirReads<T> = Generator<DirRead, T, string[] | boolean>;

function* namesIn(path: string): DirReads<string[]> {
  const names = yield { names: path };
  return Array.isArray(names) ? names : [];
}

function* declaredPackages(path: string): DirReads<string[] | null> {
  const names = yield { manifest: path };
  return Array.isArray(names) ? names : null;
}

function* textOf(path: string): DirReads<string | null> {
  const text = yield { text: path };
  return Array.isArray(text) ? (text[0] ?? null) : null;
}

function* realDirectory(path: string): DirReads<boolean> {
  return (yield { directory: path }) === true;
}

const CACHEDIR_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';

export function signatureHeads(text: string): boolean {
  return text.startsWith(CACHEDIR_SIGNATURE);
}

const MANIFEST_DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];

/** The packages `text`, a `package.json`, declares in its dependencies, devDependencies or peerDependencies; false when it is not a JSON object. */
export function declaredPackagesText(text: string): string[] | false {
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return false;
  }
  if (!pkg || typeof pkg !== 'object') return false;
  return MANIFEST_DEPENDENCY_FIELDS.flatMap((field) => {
    const declared: unknown = Reflect.get(pkg, field);
    return declared && typeof declared === 'object' ? Object.keys(declared) : [];
  });
}

function answerSync(read: DirRead): string[] | boolean {
  try {
    if ('manifest' in read) return declaredPackagesText(readFileSync(read.manifest, 'utf8'));
    if ('text' in read) return [readFileSync(read.text, 'utf8')];
    if ('signature' in read) return signatureHeads(readFileSync(read.signature, 'utf8').slice(0, 64));
    return 'names' in read ? readdirSync(read.names) : lstatSync(read.directory).isDirectory();
  } catch {
    return 'names' in read ? [] : false;
  }
}

async function answerAsync(read: DirRead, signal?: AbortSignal): Promise<string[] | boolean> {
  try {
    const start = async () => {
      if ('manifest' in read) return declaredPackagesText(await readFile(read.manifest, 'utf8'));
      if ('text' in read) return [await readFile(read.text, 'utf8')];
      if ('signature' in read) return signatureHeads((await readFile(read.signature, 'utf8')).slice(0, 64));
      return 'names' in read ? await readdir(read.names) : (await lstat(read.directory)).isDirectory();
    };
    return signal
      ? await answered(
          'names' in read
            ? read.names
            : 'directory' in read
              ? read.directory
              : 'signature' in read
                ? read.signature
                : 'text' in read
                  ? read.text
                  : read.manifest,
          start,
          3_000,
          signal,
        )
      : await start();
  } catch (error) {
    if (error instanceof Unanswered || signal?.aborted) throw error;
    if (signal && !(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')))
      throw error;
    return 'names' in read ? [] : false;
  }
}

function readSync<T>(reads: DirReads<T>): T {
  let step = reads.next();
  while (!step.done) step = reads.next(answerSync(step.value));
  return step.value;
}

async function readAsync<T>(reads: DirReads<T>, signal?: AbortSignal): Promise<T> {
  let step = reads.next();
  while (!step.done) step = reads.next(await answerAsync(step.value, signal));
  return step.value;
}

function* existingDirsReads(root: string, dirs: readonly string[]): DirReads<string[]> {
  const found: string[] = [];
  for (const path of dirs.map((dir) => join(root, dir))) if (yield* realDirectory(path)) found.push(path);
  return found;
}

export async function nestedSwiftBuild(root: string, app: string, signal?: AbortSignal): Promise<string | null> {
  if (dirname(app) !== join(root, 'apps')) return null;
  const build = join(app, '.build');
  try {
    for (const path of [dirname(app), app, build])
      if (!(await answered(path, () => lstat(path), 3_000, signal)).isDirectory()) return null;
    const manifest = join(app, 'Package.swift');
    return (await answered(manifest, () => lstat(manifest), 3_000, signal)).isFile() ? build : null;
  } catch (error) {
    if (error instanceof Unanswered) throw error;
    signal?.throwIfAborted();
    return null;
  }
}

const DERIVED_DATA_NAME = '.dd';
const CXX_NAME = '.cxx';
const NOT_SCANNED = new Set(['node_modules', 'Pods', '.git', '.worktrees', ...ARTIFACT_DIRS.build]);
const ANDROID_OUTPUT = new Set(['build', '.gradle']);

function* derivedDataLayout(dir: string): DirReads<boolean> {
  const names = yield* namesIn(dir);
  if (!names.includes('Build') || !(yield* realDirectory(join(dir, 'Build')))) return false;
  const build = yield* namesIn(join(dir, 'Build'));
  if (!build.includes('Products') && !build.includes('Intermediates.noindex')) return false;
  for (const name of names)
    if ((name === 'ModuleCache.noindex' || name === 'Logs') && (yield* realDirectory(join(dir, name)))) return true;
  return false;
}

/**
 * Whether `dir` is laid out like an Xcode DerivedData directory: a `Build/` directory holding `Products` or
 * `Intermediates.noindex`, beside a `ModuleCache.noindex` or `Logs` directory. xcodebuild writes this layout under
 * `-derivedDataPath`, whatever the directory is called.
 */
export function isDerivedDataLayout(dir: string): boolean {
  return readSync(derivedDataLayout(dir));
}

function* cxxDirs(root: string): DirReads<string[]> {
  const android = join(root, 'android');
  const modules = (yield* namesIn(android))
    .filter((name) => !ANDROID_OUTPUT.has(name) && name !== CXX_NAME)
    .map((name) => join(android, name, CXX_NAME));
  const found: string[] = [];
  for (const path of [join(android, CXX_NAME), ...modules]) if (yield* realDirectory(path)) found.push(path);
  return found;
}

const GRADLE_BUILD = ['build.gradle', 'build.gradle.kts'];
const GRADLE_OUTPUTS = ['build', CXX_NAME];

function* gradleOutputs(module: string, names: string[]): DirReads<string[]> {
  if (!names.some((name) => GRADLE_BUILD.includes(name))) return [];
  const found: string[] = [];
  for (const name of GRADLE_OUTPUTS)
    if (names.includes(name) && (yield* realDirectory(join(module, name)))) found.push(join(module, name));
  return found;
}

const NEXT_NAME = '.next';
const NEXT_CONFIG = /^next\.config\.[cm]?[jt]s$/;

function* nextOutput(app: string, names: string[]): DirReads<string[]> {
  if (!names.includes(NEXT_NAME) || !(yield* realDirectory(join(app, NEXT_NAME)))) return [];
  if (names.some((name) => NEXT_CONFIG.test(name))) return [join(app, NEXT_NAME)];
  if (!names.includes('package.json')) return [];
  return (yield* declaredPackages(join(app, 'package.json')))?.includes('next') ? [join(app, NEXT_NAME)] : [];
}

function* moduleOutputDirs(root: string): DirReads<string[]> {
  const names = yield* namesIn(root);
  const found = yield* nextOutput(root, names);
  for (const name of names) {
    const child = join(root, name);
    if (NOT_SCANNED.has(name) || !(yield* realDirectory(child))) continue;
    const childNames = yield* namesIn(child);
    found.push(...(yield* gradleOutputs(child, childNames)), ...(yield* nextOutput(child, childNames)));
  }
  const android = join(root, 'android');
  for (const name of yield* namesIn(android)) {
    const module = join(android, name);
    if (ANDROID_OUTPUT.has(name) || name === CXX_NAME || !(yield* realDirectory(module))) continue;
    found.push(...(yield* gradleOutputs(module, yield* namesIn(module))));
  }
  return found;
}

const XCODE_BUILD = 'build';
const XCODEBUILD_ENTRIES = [
  'Build',
  'Index.noindex',
  'ModuleCache.noindex',
  'CompilationCache.noindex',
  'SDKExplicitPrecompiledModules',
];

function* xcodeProjectDir(dir: string): DirReads<boolean> {
  for (const name of yield* namesIn(dir))
    if (XCODE_CONTAINER.test(name) && (yield* realDirectory(join(dir, name)))) return true;
  return false;
}

function* xcodebuildEntry(path: string): DirReads<boolean> {
  if (!(yield* realDirectory(path))) return false;
  if (basename(path) !== 'Build') return true;
  const names = yield* namesIn(path);
  return names.includes('Products') || names.includes('Intermediates.noindex');
}

// @ref LLP 0002#build-outputs-outside-the-fixed-names -- only xcodebuild's own entries, never what pod install writes there
function* xcodeBuildOutputs(dir: string): DirReads<string[]> {
  const build = join(dir, XCODE_BUILD);
  if (!(yield* realDirectory(build)) || !(yield* xcodeProjectDir(dir))) return [];
  const names = yield* namesIn(build);
  const found: string[] = [];
  for (const name of XCODEBUILD_ENTRIES)
    if (names.includes(name) && (yield* xcodebuildEntry(join(build, name)))) found.push(join(build, name));
  for (const name of names) {
    if (XCODEBUILD_ENTRIES.includes(name) || name === 'Logs') continue;
    const path = join(build, name);
    if ((yield* realDirectory(path)) && (yield* derivedDataLayout(path))) found.push(path);
  }
  return found;
}

function* xcodeBuildDirs(root: string): DirReads<string[]> {
  return [...(yield* xcodeBuildOutputs(root)), ...(yield* xcodeBuildOutputs(join(root, 'ios')))];
}

function* derivedDataDirs(root: string): DirReads<{ path: string; named: boolean }[]> {
  const found: { path: string; named: boolean }[] = [];
  for (const name of yield* namesIn(root)) {
    if (NOT_SCANNED.has(name)) continue;
    const path = join(root, name);
    if ((yield* realDirectory(path)) && (yield* derivedDataLayout(path)))
      found.push({ path, named: name === DERIVED_DATA_NAME });
  }
  return found;
}

const CARGO_TARGET = 'target';
const wholeOutputs = () =>
  projectOutputs().flatMap(({ outputs }) => outputs.filter(({ deletedWhole }) => deletedWhole));

/** Whether a folder named `name` can be a Cargo `target/` Stim manages: `target`, or a project type's declared output. */
const cargoName = (name: string): boolean => name === CARGO_TARGET || wholeOutputs().some(({ dir }) => dir === name);

// @ref LLP 0004#plugin-folders-get-only-their-declared-build-output -- a folder only a plugin manifest recognises has only the outputs that manifest declares
/**
 * Whether the folder `root` is recognised only through a project plugin manifest: it holds every marker of a known
 * plugin, whether it is installed or not, or of a plugin `plugins` turns on, its `package.json` declares one of that
 * plugin's `packageDependencies` when it names any, and it holds none of the files by
 * which a built-in integration recognises a folder (an app `package.json`, a `Package.swift`, Gradle settings and
 * wrapper, an Xcode container) or an Exact app's `exact.mjs` and `app.json`. The fixed build-output names are another
 * framework's there: in a Godot project `android/build` is the editable Android build template.
 */
function* pluginOnlyReads(root: string): DirReads<boolean> {
  const plugins = projectOutputs();
  if (!plugins.length) return false;
  const names = yield* namesIn(root);
  const matched = plugins.filter(({ markers }) => markers.every((marker) => names.includes(marker)));
  if (!matched.length) return false;
  if (BUILT_IN_FILES.some((files) => files.every((file) => names.includes(file)))) return false;
  if (names.includes('Package.swift')) return false;
  if (names.some((name) => GRADLE_SETTINGS.includes(name)) && names.some((name) => GRADLE_WRAPPER.includes(name)))
    return false;
  for (const name of names) if (XCODE_CONTAINER.test(name) && (yield* realDirectory(join(root, name)))) return false;
  const declared = names.includes('package.json') ? yield* declaredPackages(join(root, 'package.json')) : [];
  if (declared === null) return true;
  if (APP_DEPENDENCIES.some((name) => declared.includes(name))) return false;
  return matched.some(
    ({ packageDependencies }) =>
      packageDependencies === undefined || packageDependencies.some((name) => declared.includes(name)),
  );
}

const BUILT_IN_FILES = [['exact.mjs', 'app.json']];
const GRADLE_SETTINGS = ['settings.gradle', 'settings.gradle.kts'];
const GRADLE_WRAPPER = ['gradlew', 'gradlew.bat'];
const XCODE_CONTAINER = /\.(xcodeproj|xcworkspace)$/;

function* declaredOutputDirs(root: string): DirReads<string[]> {
  const names = yield* namesIn(root);
  const found: string[] = [];
  for (const output of wholeOutputs()) {
    if (!output.beside.every((name) => names.includes(name))) continue;
    const path = join(root, output.dir);
    if (yield* realDirectory(path)) found.push(path);
  }
  return [...new Set(found)];
}

const CACHEDIR_TAG = 'CACHEDIR.TAG';
const CARGO_MANIFEST = 'Cargo.toml';
const RUSTC_INFO = '.rustc_info.json';
const FINGERPRINT = '.fingerprint';

const STIM_OWN = '.stim-';

function* isProfile(path: string, name: string): DirReads<boolean> {
  const dir = join(path, name);
  if (name.startsWith(STIM_OWN) || !(yield* realDirectory(dir))) return false;
  return (
    (yield* realDirectory(join(dir, FINGERPRINT))) ||
    ((yield* namesIn(dir)).includes('.cargo-lock') && (yield* realDirectory(join(dir, 'build'))))
  );
}

function* taggedRootTargetDirs(root: string): DirReads<string[]> {
  const path = join(root, CARGO_TARGET);
  if (!(yield* realDirectory(path))) return [];
  return (yield* namesIn(path)).includes(CACHEDIR_TAG) && (yield { signature: join(path, CACHEDIR_TAG) }) === true
    ? [path]
    : [];
}

function* untaggedRootTargetDirs(root: string): DirReads<string[]> {
  const path = join(root, CARGO_TARGET);
  if (!(yield* namesIn(root)).includes(CARGO_MANIFEST) || !(yield* realDirectory(path))) return [];
  const names = yield* namesIn(path);
  if (names.includes(RUSTC_INFO)) return [path];
  for (const name of names) if (yield* isProfile(path, name)) return [path];
  return [];
}

/**
 * The Cargo `target/` directly under `root` that Stim deletes whole: a declared project output or one with a signed
 * root tag.
 */
function* wholeCargoTargetDirsReads(root: string): DirReads<string[]> {
  const declared = yield* declaredOutputDirs(root);
  if (yield* pluginOnlyReads(root)) return declared;
  return [...new Set([...declared, ...(yield* taggedRootTargetDirs(root))])];
}

function* cargoTargetDirsReads(root: string): DirReads<string[]> {
  const whole = yield* wholeCargoTargetDirsReads(root);
  if (whole.length || (yield* pluginOnlyReads(root))) return whole;
  return yield* untaggedRootTargetDirs(root);
}

/**
 * The Cargo `target/` directly under `root` that the Cargo trims manage: a project type's declared output, one that
 * carries Cargo's `CACHEDIR.TAG` with its signature line, or one beside a `Cargo.toml` that holds files only Cargo writes
 * (a `.rustc_info.json`, or a direct child profile holding `.fingerprint`, or `.cargo-lock` and `build`). Only the
 * first two are build output; the dormant reduction deletes any of them whole but a Solana keypair folder.
 */
export function cargoTargetDirsAsync(root: string, signal?: AbortSignal): Promise<string[]> {
  return readAsync(cargoTargetDirsReads(root), signal);
}

/** Why `target` cannot go as a Cargo `target/`: Stim no longer recognises it, or its folder did not answer. Null when it can. */
export async function cargoTargetProblem(target: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const targets = await cargoTargetDirsAsync(dirname(target), signal);
    return targets.includes(target) ? null : 'it is no longer a Cargo target/ Stim recognises';
  } catch (error) {
    signal?.throwIfAborted();
    return `its folder cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const GIT_POINTER = /^gitdir:[ \t]*(.+?)[ \t]*$/m;
const LINKED_GIT_DIR = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/;

/** The checkout that holds `dir` and its repository's main checkout, or null outside a repository. */
function* checkoutReads(dir: string): DirReads<{ root: string; main: string } | null> {
  for (let root = dir; ; root = dirname(root)) {
    const git = join(root, '.git');
    if (yield* realDirectory(git)) return { root, main: root };
    const pointer = yield* textOf(git);
    if (pointer !== null) {
      const gitDir = GIT_POINTER.exec(pointer)?.[1];
      return { root, main: (gitDir && LINKED_GIT_DIR.exec(resolve(root, gitDir))?.[1]) || root };
    }
    if (dirname(root) === root) return null;
  }
}

function repositoryOutputs(text: string | null): string[] {
  try {
    const outputs: unknown = JSON.parse(text ?? '{}')?.worktree?.outputs;
    return Array.isArray(outputs) ? outputs.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/** An entry of `worktree.outputs` that Stim does not touch, and why. */
export interface RefusedOutput {
  path: string;
  reason: string;
}

// @ref LLP 0002#build-outputs-a-repository-declares -- these keep their own cleanup rules, wherever they are
/** What the folder `name`, holding `inside` and lying beside `beside`, is when no declaration may name, hold or enter it. */
function managedTree(name: string, beside: readonly string[], inside: readonly string[]): string | null {
  if (name === 'node_modules' || name === 'Pods') return 'a dependency tree';
  if (inside.includes('.git')) return 'a git checkout';
  if (inside.includes(RUSTC_INFO)) return 'a Cargo target/';
  return cargoName(name) && (beside.includes(CARGO_MANIFEST) || inside.includes(CACHEDIR_TAG))
    ? 'a Cargo target/'
    : null;
}

/** Why the declared `path` in the checkout at `top` is refused; null when it may be deleted, undefined when it is not there. */
function* declaredProblemReads(top: string, path: string): DirReads<string | null | undefined> {
  let at = top;
  for (const name of relative(top, path).split(sep)) {
    if (yield* pluginOnlyReads(at)) return `only the plugin of ${at} names build output there`;
    const beside = yield* namesIn(at);
    if (!beside.includes(name)) return undefined;
    at = join(at, name);
    const subject = at === path ? 'it' : at;
    if (!(yield* realDirectory(at))) return `${subject} is a link or not a folder`;
    const managed = managedTree(name, beside, yield* namesIn(at));
    if (managed) return `${subject} is ${managed}`;
  }
  return null;
}

/** Why the declared folder `path` stays for what it is or holds, links not followed, or null. */
async function managedInside(path: string, signal: AbortSignal | undefined): Promise<string | null> {
  const pending = [{ dir: path, beside: await readdir(dirname(path)) }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    signal?.throwIfAborted();
    const { dir, beside } = next;
    const entries = await readdir(dir, { withFileTypes: true });
    const inside = entries.map(({ name }) => name);
    const managed = managedTree(basename(dir), beside, inside);
    if (managed) return dir === path ? `it is ${managed}` : `it holds ${managed}: ${dir}`;
    for (const entry of entries) if (entry.isDirectory()) pending.push({ dir: join(dir, entry.name), beside: inside });
  }
  return null;
}

/** Why `path` in the checkout at `top` is refused for what it, or a folder above it, is; null when it is not. */
export async function declaredFolderProblem(top: string, path: string, signal?: AbortSignal): Promise<string | null> {
  return path === top ? null : ((await readAsync(declaredProblemReads(top, path), signal)) ?? null);
}

/** The folders `worktree.outputs` declares in the checkout at `checkout`, and those Stim does not touch. */
interface RepositoryOutputs {
  checkout: string;
  dirs: string[];
  refused: RefusedOutput[];
}

// @ref LLP 0002#build-outputs-a-repository-declares -- the main checkout's list, since an older worktree lacks it
/**
 * What the `worktree.outputs` at the root of the main checkout declares in the checkout that holds `from`: only what lies
 * in `scope`, or everything without it. Null when it declares nothing. An entry that does not exist is left out.
 */
function* repositoryOutputReads(from: string, scope?: string): DirReads<RepositoryOutputs | null> {
  const checkout = yield* checkoutReads(from);
  const entries = checkout ? repositoryOutputs(yield* textOf(join(checkout.main, '.stim.json'))) : [];
  if (!checkout || !entries.length) return null;
  const top = checkout.root;
  const found: RepositoryOutputs = { checkout: top, dirs: [], refused: [] };
  for (const entry of entries) {
    const path = isRepositoryFolder(entry) ? resolve(top, entry) : null;
    if (!within(path ?? top, [scope ?? top])) continue;
    const problem =
      path === null
        ? NOT_DECLARABLE
        : within(from, [path])
          ? 'it holds the app'
          : yield* declaredProblemReads(top, path);
    if (problem) found.refused.push({ path: path ?? entry, reason: problem });
    else if (path !== null && problem === null) found.dirs.push(path);
  }
  return found;
}

/** When the file that holds the `worktree.outputs` of the checkout at `root` was last written, or null without one. */
export async function outputListWrittenAt(root: string, signal?: AbortSignal): Promise<number | null> {
  const checkout = await readAsync(checkoutReads(root), signal);
  if (!checkout) return null;
  const file = join(checkout.main, '.stim.json');
  try {
    const [link, target] = await answered(file, () => Promise.all([lstat(file), stat(file)]), 3_000, signal);
    return Math.max(link.mtimeMs, target.mtimeMs);
  } catch (error) {
    if (error instanceof Unanswered) throw error;
    signal?.throwIfAborted();
    return null;
  }
}

const NOT_DECLARABLE = 'worktree.outputs takes only folders inside the repository, outside node_modules and Pods';

const within = (path: string, dirs: readonly string[]): boolean =>
  dirs.some((dir) => path === dir || path.startsWith(dir + sep));

interface BuildDirKinds {
  dirs: string[];
  /** The Cargo `target/` among `dirs`. */
  cargo: string[];
  /** Those among `dirs` that only the `worktree.outputs` of the checkout at `checkout` names. */
  declared?: { checkout: string; dirs: string[] };
  refused?: RefusedOutput[];
}

function* discoveredBuildDirKindsReads(root: string, wholeCheckout = false): DirReads<BuildDirKinds> {
  const { fixed, dirs, cargo } = yield* recognisedBuildDirReads(root);
  const outputs = yield* repositoryOutputReads(root, wholeCheckout ? undefined : root);
  if (!outputs) return { dirs, cargo };
  const { checkout, refused } = outputs;
  const own = [...new Set(outputs.dirs)].filter(
    (path) =>
      !within(path, [...fixed, ...dirs]) &&
      !within(
        path,
        outputs.dirs.filter((other) => other !== path),
      ),
  );
  return {
    dirs: [...dirs, ...own],
    cargo,
    ...(own.length ? { declared: { checkout, dirs: own } } : {}),
    ...(refused.length ? { refused } : {}),
  };
}

function* recognisedBuildDirReads(root: string): DirReads<{ fixed: string[]; dirs: string[]; cargo: string[] }> {
  if (yield* pluginOnlyReads(root)) {
    const declared = yield* declaredOutputDirs(root);
    return { fixed: [], dirs: declared, cargo: declared };
  }
  const fixed = ARTIFACT_DIRS.build.map((dir) => join(root, dir));
  const cxx = yield* cxxDirs(root);
  const modules = (yield* moduleOutputDirs(root)).filter((path) => !fixed.includes(path));
  const derived = yield* derivedDataDirs(root);
  const xcode = yield* xcodeBuildDirs(root);
  const cargo = yield* wholeCargoTargetDirsReads(root);
  const dd = derived.filter(({ named }) => named).map(({ path }) => path);
  return { fixed, dirs: [...new Set([...cxx, ...modules, ...dd, ...xcode, ...cargo])], cargo };
}

function* discoveredBuildDirsReads(root: string): DirReads<string[]> {
  return (yield* discoveredBuildDirKindsReads(root)).dirs;
}

/**
 * The directories under `root` that hold only what a build regenerates and that the fixed `ARTIFACT_DIRS.build` names
 * cannot list: the Android CMake directories `android/.cxx` and `android/<module>/.cxx`; the `build` and `.cxx` of a
 * Gradle module (a directory holding `build.gradle` or `build.gradle.kts`) directly under `root` or `android/`; a `.dd`
 * directory laid out as DerivedData; in the `build` folder beside an Xcode project at `root` or in `ios/`, a directory
 * laid out as DerivedData and each entry xcodebuild writes there (`Build` only when it holds `Products` or
 * `Intermediates.noindex`), each recognised without its siblings; a Next.js `.next` (beside a
 * `next.config.*` or a `package.json` declaring `next`) at `root` or in a directory directly under it; and a Cargo
 * `target/` directly under `root`: a project type's declared output or one that carries Cargo's `CACHEDIR.TAG` with
 * its signature line. A `.dd` that is not laid out as DerivedData is not one, nor is a `target/` anywhere else. Last
 * come the folders the repository's `worktree.outputs` declares.
 */
export function discoveredBuildDirs(root: string): string[] {
  return readSync(discoveredBuildDirsReads(root));
}

/** `discoveredBuildDirs` without blocking the event loop. */
export function discoveredBuildDirsAsync(root: string): Promise<string[]> {
  return readAsync(discoveredBuildDirsReads(root));
}

function* buildDirKindsReads(root: string, wholeCheckout?: boolean): DirReads<BuildDirKinds> {
  const fixed = (yield* pluginOnlyReads(root)) ? [] : yield* existingDirsReads(root, ARTIFACT_DIRS.build);
  const discovered = yield* discoveredBuildDirKindsReads(root, wholeCheckout);
  return { ...discovered, dirs: [...fixed, ...discovered.dirs] };
}

export function* existingBuildDirsReads(root: string): DirReads<string[]> {
  return (yield* buildDirKindsReads(root)).dirs;
}

/**
 * Every existing regenerable build directory under `root`, the fixed names and the discovered ones, with the Cargo
 * `target/` and the declared folders among them named from the same reads. `wholeCheckout` adds the declared folders outside `root` in its checkout.
 */
export function existingBuildDirKindsAsync(
  root: string,
  signal?: AbortSignal,
  { wholeCheckout }: { wholeCheckout?: boolean } = {},
): Promise<BuildDirKinds> {
  return readAsync(buildDirKindsReads(root, wholeCheckout), signal);
}

/**
 * The xcodebuild output directly under `root` that is laid out as DerivedData under a name other than `.dd`, such as
 * a rn-tester `build-device`. The project chose the name and what else uses it, so Stim reports it and never deletes it.
 * The `build` beside an Xcode project is not one: `discoveredBuildDirs` lists the entries xcodebuild writes in it.
 */
export function xcodebuildOutputDirs(root: string): string[] {
  const xcodeBuild = readSync(xcodeProjectDir(root)) ? join(root, XCODE_BUILD) : null;
  return readSync(derivedDataDirs(root))
    .filter(({ named, path }) => !named && path !== xcodeBuild)
    .map(({ path }) => path);
}

function* buildDirPathReads(path: string): DirReads<boolean> {
  return (yield* recognisedPathReads(path)) || (yield* declaredCheckoutReads(path)) !== null;
}

function* declaredCheckoutReads(path: string): DirReads<string | null> {
  const outputs = yield* repositoryOutputReads(dirname(path), path);
  return outputs?.dirs.includes(path) ? outputs.checkout : null;
}

/**
 * The checkout whose `worktree.outputs` makes `path` a build output of the app at `root`, reading no other entry; null
 * when it does not or Stim recognises `path` there without it.
 */
export async function declaredCheckoutAsync(root: string, path: string, signal?: AbortSignal): Promise<string | null> {
  const { fixed, dirs } = await readAsync(recognisedBuildDirReads(root), signal);
  return within(path, [...fixed, ...dirs]) ? null : readAsync(declaredCheckoutReads(path), signal);
}

function* recognisedPathReads(path: string): DirReads<boolean> {
  const fixed = ARTIFACT_DIRS.build.find((dir) => path.endsWith(`${sep}${dir.split('/').join(sep)}`));
  if (fixed) return !(yield* pluginOnlyReads(path.slice(0, -(fixed.length + 1))));
  const name = basename(path);
  if (name === CXX_NAME) {
    const parent = dirname(path);
    if (basename(parent) === 'android') return !(yield* pluginOnlyReads(dirname(parent)));
    if (basename(dirname(parent)) === 'android' && !(yield* pluginOnlyReads(dirname(dirname(parent))))) return true;
  }
  if (cargoName(name)) return (yield* wholeCargoTargetDirsReads(dirname(path))).includes(path);
  if (name === DERIVED_DATA_NAME) return !(yield* pluginOnlyReads(dirname(path))) && (yield* derivedDataLayout(path));
  const parent = dirname(path);
  const app =
    GRADLE_OUTPUTS.includes(name) || basename(parent) === XCODE_BUILD
      ? dirname(parent)
      : name === NEXT_NAME
        ? parent
        : null;
  if (!app) return false;
  for (const root of [app, dirname(app)]) if ((yield* recognisedBuildDirReads(root)).dirs.includes(path)) return true;
  return false;
}

/** Whether `path` is a directory that `existingBuildDirKindsAsync` lists for the checkout or app containing it. */
export function isBuildDirPath(path: string): boolean {
  if (basename(path) === DERIVED_DATA_NAME && isDerivedDataLayout(path)) return true;
  return readSync(buildDirPathReads(path));
}

/** Revalidates one saved build-output path using the current recognition rules, without discovering siblings. */
export function isBuildDirPathAsync(path: string, signal: AbortSignal): Promise<boolean> {
  return readAsync(buildDirPathReads(path), signal);
}

/** Why `paths` show a write within `idleMs` of `now`: the first whose modification time is that recent or cannot be read. */
export function recentWrite(paths: readonly string[], now: number, idleMs: number): string | null {
  for (const path of paths) {
    let written: number;
    try {
      written = lstatSync(path).mtimeMs;
    } catch {
      return `${path} cannot be read`;
    }
    if (now - written <= idleMs) return `${path} was written in that time`;
  }
  return null;
}

function recentTopWrite(path: string, recentMs: number): string | null {
  let names: string[];
  try {
    names = readdirSync(path);
  } catch {
    return `${path} cannot be listed`;
  }
  const written = recentWrite([path, ...names.map((name) => join(path, name))], Date.now(), recentMs);
  return written && `${written} (the last ${Math.round(recentMs / 60_000)} minutes)`;
}

/**
 * `root` and every submodule or nested repository from there down to `path`, which must be inside `root`. The git of one
 * lists no file inside the next.
 */
function repositoriesAbove(root: string, path: string): string[] {
  const repositories = [root];
  let at = root;
  for (const name of relative(root, path).split(sep)) {
    at = join(at, name);
    if (existsSync(join(at, '.git'))) repositories.push(at);
  }
  return repositories;
}

/**
 * Why `path`, inside the checkout at `root`, must not be deleted as a regenerable directory, or null when it is a real
 * directory inside `root` whose every file git ignores and, for a Cargo `target/`, SwiftPM `.build` or Next.js `.next`
 * deleted whole (`processes`), no other process runs from or works in that app: the project's own commands build into the same
 * directory without Stim seeing them. Where the processes cannot be listed (Windows), that directory is kept. With
 * `recentMs`, a SwiftPM `.build` is also kept when it or a top-level entry in it was written within that time, which
 * covers the gaps between builds no process outlives. `checkout` is set for a folder that checkout's `worktree.outputs`
 * declares: it is checked against the whole checkout, whatever its name, and kept when `managedTree` names it or
 * anything in it.
 */
export async function regenerableDirProblem(
  app: string,
  path: string,
  signal: AbortSignal | undefined,
  { processes = true, recentMs, checkout }: { processes?: boolean; recentMs?: number; checkout?: string } = {},
): Promise<string | null> {
  const declared = checkout !== undefined;
  const root = checkout ?? app;
  const rel = relative(root, path);
  if (!rel) return 'it is the project folder itself';
  try {
    if (!lstatSync(path).isDirectory()) return 'it is not a directory';
  } catch {
    return 'it is gone';
  }
  if (canonicalPath(path) !== join(canonicalPath(root), rel))
    return 'it or a directory above it is a link, or it lies outside its project';
  try {
    if (statSync(path).dev !== statSync(dirname(path)).dev) return 'it is a mount point';
  } catch {
    return 'it is gone';
  }
  for (const repository of repositoriesAbove(root, path)) {
    const inside = relative(repository, path) || '.';
    const tracked = await gitQuietAsync(repository, ['ls-files', '--', inside], { signal });
    if (tracked === null) return 'git cannot tell whether it holds tracked files';
    if (tracked.trim()) return 'it holds files git tracks';
    const unignored = await gitQuietAsync(repository, ['ls-files', '--others', '--exclude-standard', '--', inside], {
      signal,
    });
    if (unignored === null) return 'git cannot tell whether it ignores every file in it';
    if (unignored.trim()) return 'it holds files git does not ignore';
  }
  const unreadable = (error: unknown) => {
    signal?.throwIfAborted();
    return `its folder cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  };
  if (declared) {
    const managed = await managedInside(path, signal).catch(unreadable);
    if (managed) return managed;
  }
  if (processes) {
    const base = basename(path);
    let wholeAppBuildDir = declared || base === '.build' || base === NEXT_NAME;
    if (!wholeAppBuildDir && cargoName(base)) {
      try {
        wholeAppBuildDir = (await cargoTargetDirsAsync(dirname(path), signal)).includes(path);
      } catch (error) {
        return unreadable(error);
      }
    }
    if (wholeAppBuildDir) {
      if ((base === '.build' || declared) && recentMs !== undefined) {
        const written = recentTopWrite(path, recentMs);
        if (written) return `a build may still use it: ${written}`;
      }
      const others = await othersRunningAsync(await readRunningProcessesAsync(signal), signal);
      const running = runningFromReason(declared ? root : dirname(path), others);
      if (running) return `its app may be in use: ${running.replace(/ it\b/, ' its app')}`;
      if (base === '.build') return rescueBeforeDelete(root, { trees: [], swiftBuild: path }, signal);
    }
  }
  return null;
}
