import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  ProjectPluginAndroid,
  ProjectPluginCacheInput,
  ProjectPluginCachePlan,
  ProjectPluginFinding,
  ProjectPluginHost,
  ProjectPluginIos,
  ProjectPluginTargets,
} from 'stim/plugin';

// nitro-ui-cli 0.3.0 builds into this DerivedData folder (buildIOS.ts), so a build here reuses the CLI's own.
const DERIVED_DATA = join('.nitro', 'build');
const CONFIGURATIONS = ['Debug', 'Release'];
// Each member call, with every host.exec it awaits, has Stim's 30-second member limit.
const PREPARE_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 5_000;
const SETTINGS_TIMEOUT_MS = 25_000;
const REASON_LENGTH = 300;
const MIN_XCODE = 27;
const JSONC_BUN = [1, 3, 6];
// nitro-ui-cli 0.3.0 (buildAndroid.ts) builds only these ABIs and checks variant names with this pattern.
const NITRO_ABIS = ['arm64-v8a', 'x86_64'];
const VARIANT = /^[A-Za-z][A-Za-z0-9]*$/;
/** nitro-ui-cli 0.3.0's Gradle plugin, an included build that Gradle builds in place, writing beside its sources. */
const GRADLE_PLUGIN = join('android', 'gradle-plugin');
/**
 * Mbed TLS, which nitro-networking 0.3.0 vendors, runs scripts/config.py from its CMake configure when Python is on
 * PATH, and the modules that script imports leave their bytecode in these folders, beside their sources.
 */
const MBEDTLS = join('third-party', 'mbedtls');
const MBEDTLS_BYTECODE = [
  join('scripts', '__pycache__'),
  join('framework', 'scripts', 'mbedtls_framework', '__pycache__'),
];
const BUNDLE_TIMEOUT_MS = 20_000;
const STALE_BUNDLE_MS = 10 * 60_000;
const DEBUG_VARIANT = /^(debug|[A-Za-z0-9]+Debug)$/;
const BUN_INSTALL = 'curl -fsSL https://bun.sh/install | bash';
/**
 * Gitignored folders and files the app template, the module template (nitro-ui-cli 0.4.0 createModule.ts) and Finder
 * write. Every other gitignored entry under a keyed folder, such as a secrets xcconfig or google-services.json, is keyed.
 */
const IGNORED_OUTPUTS = new Set([
  '.DS_Store',
  '.build',
  '.cxx',
  '.gradle',
  '.idea',
  '.kotlin',
  '.swiftpm',
  'DerivedData',
  'build',
  'node_modules',
  'xcuserdata',
]);
const GENERATED = 'nitrogen/generated';
const NAME_SEGMENT = /^[A-Za-z0-9._+@-]+$/;
const MAX_INPUTS = 256;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/** The `ios` block of the app's `app.json`, with nitro-ui-cli's defaults (appConfig.ts). */
function iosConfig(root: string): { project: string; scheme: string; target: string | null } {
  let ios: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'));
    ios = isObject(parsed) ? parsed.ios : undefined;
  } catch {}
  const text = (key: string) => (isObject(ios) && typeof ios[key] === 'string' && ios[key] !== '' ? ios[key] : null);
  return {
    project: resolve(root, text('project') ?? 'ios/NitroUI.xcodeproj'),
    scheme: text('scheme') ?? 'NitroUI',
    target: text('target'),
  };
}

/** The `android` block of the app's `app.json`, with nitro-ui-cli's defaults (appConfig.ts). */
function androidConfig(root: string): {
  project: string;
  module: string;
  debugVariant: string;
  releaseVariant: string;
} {
  let android: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'));
    android = isObject(parsed) ? parsed.android : undefined;
  } catch {}
  const text = (key: string) =>
    isObject(android) && typeof android[key] === 'string' && android[key] !== '' ? android[key] : null;
  return {
    project: resolve(root, text('project') ?? 'android'),
    module: text('module') ?? 'app',
    debugVariant: text('debugVariant') ?? 'debug',
    releaseVariant: text('releaseVariant') ?? 'release',
  };
}

/**
 * The first `name` in an absolute folder of `PATH`, or null. A relative entry is skipped, so a program in the project,
 * the working folder of `host.exec`, never runs.
 */
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

/** The folder of the package `name` as Node resolves it from the folder `from`, or null. */
function packageDir(name: string, from: string): string | null {
  try {
    return dirname(createRequire(join(from, 'package.json')).resolve(`${name}/package.json`));
  } catch {
    return null;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function nitroCli(root: string): string | null {
  const dir = packageDir('nitro-ui-cli', root);
  const parsed = dir === null ? undefined : readJson(join(dir, 'package.json'));
  const bin = isObject(parsed) && isObject(parsed.bin) ? parsed.bin['nitro-ui'] : undefined;
  return dir !== null && typeof bin === 'string' ? join(dir, bin) : null;
}

/**
 * The folder of the app dependency `name` as nitro-ui-cli 0.3.0 finds it (nativeModules.ts): the first
 * `<path>/<name>/package.json` on Node's search paths from the app, whatever the package's `exports` allow.
 */
function dependencyDir(name: string, root: string): string | null {
  for (const path of createRequire(join(root, 'package.json')).resolve.paths(`${name}/package.json`) ?? [])
    if (existsSync(join(path, name, 'package.json'))) return join(path, name);
  return null;
}

/** The last `sdk.dir` of a Gradle `local.properties`, which Gradle prefers to `ANDROID_HOME`, or null. */
function localSdk(path: string): string | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const values = [...text.matchAll(/^[ \t\f]*sdk\.dir(?:[ \t\f]*[=:][ \t\f]*|[ \t\f]+)(.*?)[ \t\f\r]*$/gm)];
  const value = values.at(-1)?.[1];
  return value ? value.replace(/\\(.)/g, '$1') : null;
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const dependencyNames = (manifest: unknown, field: string): string[] =>
  isObject(manifest) && isObject(manifest[field]) ? Object.keys(manifest[field]) : [];

/**
 * The cache plan of a Debug build, after nitro-ui-cli 0.3.0's `prepare` (prepare.ts, nativeModules.ts): the native
 * project, the app manifests and lockfile, every package the build compiles or runs by content, the folders of
 * `app.json` `modules`, and the SVGs the build packages. App JavaScript stays out: a Debug app loads it from the dev
 * server and never runs the bundle it embeds.
 */
async function cachePlan(
  host: ProjectPluginHost,
  root: string,
  platform: 'ios' | 'android',
  native: string,
  env: NodeJS.ProcessEnv,
  own: { excluded?: string[]; parameters?: Record<string, unknown>; environment?: string[] } = {},
): Promise<ProjectPluginCachePlan> {
  const cli = packageDir('nitro-ui-cli', root);
  if (cli === null) return { ineligible: 'nitro-ui-cli is not installed; run bun install' };
  const packages = new Map<string, string>([['nitro-ui-cli', cli]]);
  for (const name of dependencyNames(readJson(join(cli, 'package.json')), 'dependencies')) {
    if (!name.startsWith('nitro')) continue;
    const dir = packageDir(name, cli);
    if (dir === null) return { ineligible: `nitro-ui-cli resolves no ${name}; run bun install` };
    packages.set(name, dir);
  }
  const hermes = packages.get('nitro-hermes');
  for (const name of hermes ? dependencyNames(readJson(join(hermes, 'package.json')), 'optionalDependencies') : []) {
    const dir = packageDir(name, hermes!);
    if (dir !== null) packages.set(name, dir);
  }
  const app = readJson(join(root, 'app.json'));
  const layoutEngine = isObject(app) && typeof app.layoutEngine === 'string' ? app.layoutEngine : null;
  if (layoutEngine !== null) {
    const dir = packageDir(layoutEngine, root);
    if (dir === null) return { ineligible: `app.json names the layout engine ${layoutEngine}, which is not installed` };
    packages.set(layoutEngine, dir);
  }
  const manifest = readJson(join(root, 'package.json'));
  for (const name of [
    ...dependencyNames(manifest, 'dependencies'),
    ...dependencyNames(manifest, 'optionalDependencies'),
  ]) {
    if (packages.has(name)) continue;
    const dir = dependencyDir(name, root);
    const nitro = dir === null ? undefined : readJson(join(dir, 'nitro.json'));
    if (dir !== null && isObject(nitro) && nitro.environment === 'bare') packages.set(name, dir);
  }
  const patterns =
    isObject(app) && Array.isArray(app.modules)
      ? app.modules.filter((each): each is string => typeof each === 'string')
      : ['Modules/*'];
  const folders: string[] = [];
  for (const pattern of patterns) {
    const segments = pattern.split('/');
    const stop = segments.findIndex((segment) => /[*?[\]{}!]/.test(segment));
    const folder = (stop === -1 ? segments : segments.slice(0, stop)).filter((each) => each && each !== '.');
    if (!folder.length || folder.includes('..'))
      return { ineligible: `app.json modules has the pattern ${pattern}, which matches outside one project folder` };
    folders.push(folder.join('/'));
  }
  const modules = folders.filter(
    (folder, index) =>
      folders.indexOf(folder) === index && !folders.some((other) => other !== folder && folder.startsWith(`${other}/`)),
  );
  const nested = [
    ...new Set(
      [...packages.values(), ...modules.map((folder) => join(root, folder))].map((dir) => join(dir, 'node_modules')),
    ),
  ].filter((dir) => existsSync(dir));
  const bytecode = [...packages.values()]
    .filter((dir) => existsSync(join(dir, MBEDTLS, 'scripts', 'config.py')))
    .flatMap((dir) => MBEDTLS_BYTECODE.map((each) => join(dir, MBEDTLS, each)));
  const outputs = [
    '.nitro',
    ...(own.excluded ?? []),
    ...['.gradle', '.kotlin', 'build'].map((dir) => join(cli, GRADLE_PLUGIN, dir)),
    ...bytecode,
  ];
  const visibleModules = modules.filter((folder) => !folder.split('/').includes('node_modules'));
  if (native === '..' || native.startsWith('../'))
    return { ineligible: `${native} is outside the app folder, so the plan cannot list its gitignored files` };
  const listed = await ignoredInputs(host, root, [native, ...visibleModules], [...outputs, ...nested], env);
  if (!('inputs' in listed)) return listed;
  const ignored = listed.inputs;
  // Stim takes at most 16 excluded folders; a nested node_modules past that is hashed with its package.
  if (outputs.length + listed.outputs.length > 16)
    return { ineligible: 'the gitignored folders the build reads hold more build outputs than a cache plan excludes' };
  const excluded = [...outputs, ...listed.outputs, ...nested].slice(0, 16);
  const covered = (folder: string) =>
    ignored.some((input) => folder === input.path || folder.startsWith(`${input.path}/`));
  const bun = onPath('bun', env);
  const found = bun ? await bunVersion(host, bun) : null;
  if (!bun || !found) return { ineligible: 'no Bun on PATH runs, so the build cannot be keyed by its version' };
  const bin = nitroCli(root);
  if (bin === null) return { ineligible: 'nitro-ui-cli has no nitro-ui bin; run bun install' };
  const svgs = await packagedSvgs(host, bun, bin, root, platform);
  if (!Array.isArray(svgs)) return svgs;
  const sdk = readJson(join(root, native, 'nitro-ui.json'));
  const inputs: ProjectPluginCacheInput[] = [
    { name: platform, path: native, gitVisible: true },
    { name: 'app.json', path: 'app.json' },
    { name: 'package.json', path: 'package.json' },
    { name: 'bun.lock', path: 'bun.lock', optional: true },
    ...[...packages].map(([name, path]) => ({ name: `pkg/${name}`, path })),
    ...modules
      .filter((folder) => !covered(folder))
      .map((folder) => ({
        name: `module/${folder}`,
        path: folder,
        optional: true,
        gitVisible: visibleModules.includes(folder),
      })),
    ...ignored,
  ];
  if (inputs.length > MAX_INPUTS)
    return { ineligible: `the build reads ${ignored.length} gitignored entries, more than a cache plan holds` };
  return {
    inputs,
    excluded,
    parameters: {
      bun: found.version,
      sdkVersion: isObject(sdk) ? (sdk.sdkVersion ?? null) : null,
      svgs,
      ...own.parameters,
    },
    environment: own.environment ?? [],
    relocatable: true,
  };
}

/**
 * The gitignored files and folders under `folders` that a build reads, each an input of its own: what git lists as
 * ignored, less the outputs builds write and anything under `excluded`. `outputs` are the output folders inside an
 * ignored folder, which the plan excludes.
 */
async function ignoredInputs(
  host: ProjectPluginHost,
  root: string,
  folders: string[],
  excluded: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ inputs: ProjectPluginCacheInput[]; outputs: string[] } | { ineligible: string }> {
  const git = onPath('git', env);
  if (!git) return { ineligible: 'no git is on PATH to list the gitignored files the build reads' };
  // Stim's host.exec can add environment variables but not remove them, and these point git at another repository.
  const redirect = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'].find((name) => env[name]);
  if (redirect) return { ineligible: `${redirect} is set, so git cannot list the gitignored files of this checkout` };
  const run = async (args: string[]) => {
    try {
      const ran = await host.exec(git, ['-C', root, '--no-optional-locks', ...args], { timeoutMs: PROBE_TIMEOUT_MS });
      return ran.code === 0 ? ran.stdout : null;
    } catch {
      host.signal.throwIfAborted();
      return null;
    }
  };
  const prefix = await run(['rev-parse', '--show-prefix']);
  // git status --porcelain names paths from the repository root, and lists an ignored folder as one "dir/" entry,
  // without its contents, only with --ignored=matching, which refuses --untracked-files=no.
  const listing =
    prefix === null
      ? null
      : await run([
          'status',
          '--porcelain=v1',
          '-z',
          '--no-renames',
          '--ignored=matching',
          '--untracked-files=normal',
          '--',
          ...folders,
        ]);
  if (prefix === null || listing === null)
    return { ineligible: 'git could not list the gitignored files of the native project' };
  const top = prefix.replace(/\n$/, '');
  const skipped = excluded.map((path) => resolve(root, path));
  const inputs: ProjectPluginCacheInput[] = [];
  const outputs: string[] = [];
  for (const entry of listing.split('\0')) {
    if (!entry.startsWith(`!! ${top}`)) continue;
    const path = entry.slice(3 + top.length).replace(/\/$/, '');
    const segments = path.split('/');
    const absolute = resolve(root, path);
    if (
      !path ||
      segments.some((segment) => IGNORED_OUTPUTS.has(segment)) ||
      `/${path}/`.includes(`/${GENERATED}/`) ||
      skipped.some((output) => absolute === output || absolute.startsWith(`${output}${sep}`))
    )
      continue;
    if (segments.length > 15 || !segments.every((segment) => NAME_SEGMENT.test(segment) && segment !== '@target'))
      return { ineligible: `the gitignored ${path} has a name the cache plan cannot key` };
    inputs.push({ name: `ignored/${path}`, path });
    if (entry.endsWith('/')) outputs.push(...outputsIn(path, root));
  }
  return { inputs, outputs };
}

/** The output folders anywhere in `folder`, a path from `root`. */
function outputsIn(folder: string, root: string): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const path = `${folder}/${entry.name}`;
      if (IGNORED_OUTPUTS.has(entry.name) || path.endsWith(`/${GENERATED}`)) return [path];
      return outputsIn(path, root);
    });
}

/**
 * The pins of the Swift package resolution Xcode keeps in the project's shared workspace, as package identity and
 * resolved state, or null when there is no file. SwiftPM's `originHash` covers the package references, which hold this
 * checkout's local package paths, so the whole file differs between worktrees of one app.
 */
function swiftPins(project: string): unknown[] | null | { ineligible: string } {
  const file = join(project, 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'Package.resolved');
  if (!existsSync(file)) return null;
  const parsed = readJson(file);
  const pins = isObject(parsed)
    ? (parsed.pins ?? (isObject(parsed.object) ? parsed.object.pins : undefined))
    : undefined;
  if (!Array.isArray(pins) || !pins.every(isObject))
    return { ineligible: `${basename(file)} holds no pins Stim can read` };
  return pins
    .map((pin) => ({ identity: pin.identity ?? pin.package ?? null, state: pin.state ?? null }))
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/**
 * A digest of each file of the project's shared workspace other than `Package.resolved`, by path, such as the SwiftPM
 * registry and mirror configuration, which can change what a pin resolves to.
 */
function workspaceFiles(workspace: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
      const path = join(dir, entry);
      const name = relative(workspace, path).split(sep).join('/');
      if (IGNORED_OUTPUTS.has(entry) || name === 'xcshareddata/swiftpm/Package.resolved') continue;
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else files[name] = stat?.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'unreadable';
    }
  };
  walk(workspace);
  return Object.fromEntries(Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b)));
}

/**
 * The SVGs a Debug build of the app packages, by name. nitro-ui-bundler 0.3.0 packages only the SVGs the bundle renders,
 * named by their contents, and a Debug app loads them only from there (nativeAssets.ts), so the plan bundles the app
 * the way the build does and keys the names. Bitmaps and fonts come from the dev server. Each plan bundles into a
 * folder of its own in `.nitro` and removes the ones older than any bundle can run, since Stim ends a cancelled `cache`
 * call's worker without running its `finally`.
 */
async function packagedSvgs(
  host: ProjectPluginHost,
  bun: string,
  cli: string,
  root: string,
  platform: 'ios' | 'android',
): Promise<string[] | { ineligible: string }> {
  const scratch = join(root, '.nitro');
  mkdirSync(scratch, { recursive: true });
  const sweep = lstatSync(scratch).isDirectory() ? readdirSync(scratch) : [];
  for (const entry of sweep.filter((name) => name.startsWith('stim-svgs-'))) {
    const left = join(scratch, entry);
    const modified = lstatSync(left, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - modified > STALE_BUNDLE_MS) rmSync(left, { recursive: true, force: true });
  }
  const out = mkdtempSync(join(scratch, 'stim-svgs-'));
  try {
    const assets = join(out, 'assets');
    const args = ['bundle', '--root', root, '--output', join(out, 'main.js'), '--platform', platform];
    const ran = await host.exec(bun, [cli, ...args, '--android-assets-dir', assets], {
      timeoutMs: BUNDLE_TIMEOUT_MS,
    });
    if (ran.code !== 0)
      return {
        ineligible: `bundling the app to find its SVGs failed: ${(ran.stderr.trim() || ran.stdout.trim()).replace(/\s+/g, ' ').slice(0, REASON_LENGTH)}`,
      };
    return existsSync(join(assets, 'svg')) ? readdirSync(join(assets, 'svg')).toSorted() : [];
  } catch (error) {
    host.signal.throwIfAborted();
    return { ineligible: `bundling the app to find its SVGs failed: ${firstLine(error)}` };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** The native project folder of a NitroUI app, relative to its root. */
function nativeFolder(root: string, path: string): string {
  return relative(root, path).split(sep).join('/') || '.';
}

/**
 * The Bun version at `bun`, and whether it has `Bun.JSONC`, which nitro-ui-cli 0.3.0's `prepare` calls and Bun releases
 * before 1.3.6 lack ("undefined is not an object (evaluating 'Bun.JSONC.parse')"). Null when it does not run. Only
 * `--version` runs: any other Bun invocation reads the project's bunfig.toml and runs its `preload` scripts.
 */
async function bunVersion(host: ProjectPluginHost, bun: string): Promise<{ version: string; jsonc: boolean } | null> {
  try {
    const ran = await host.exec(bun, ['--version'], { timeoutMs: PROBE_TIMEOUT_MS });
    const version = ran.code === 0 ? ran.stdout.trim() : '';
    const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
    if (!parts) return null;
    const differs = parts.findIndex((part, index) => part !== JSONC_BUN[index]);
    return { version, jsonc: differs === -1 || (parts[differs] ?? 0) > (JSONC_BUN[differs] ?? 0) };
  } catch {
    host.signal.throwIfAborted();
    return null;
  }
}

/**
 * Runs `nitro-ui prepare`, which writes `.nitro/` with this checkout's absolute paths and records the Bun it ran with
 * for the Xcode build phase that bundles the JavaScript. Throws with the reason in its first line when it fails.
 */
async function prepare(host: ProjectPluginHost, env: NodeJS.ProcessEnv, platform: 'ios' | 'android'): Promise<void> {
  const cli = nitroCli(host.root);
  if (!cli) throw new Error(`nitro-ui-cli is not installed in ${host.root}; run bun install there`);
  const bun = onPath('bun', env);
  if (!bun) throw new Error(`nitro-ui prepare needs Bun, and no bun is on PATH; install it with ${BUN_INSTALL}`);
  let ran;
  try {
    ran = await host.exec(bun, [cli, 'prepare'], { timeoutMs: PREPARE_TIMEOUT_MS });
  } catch (error) {
    host.signal.throwIfAborted();
    throw new Error(`nitro-ui prepare with ${bun} failed: ${firstLine(error)}`, { cause: error });
  }
  if (ran.code === 0) return;
  const said =
    (ran.stderr.trim() || ran.stdout.trim()).replace(/\s+/g, ' ').slice(0, REASON_LENGTH) ||
    `it exited with ${ran.code ?? 'a signal'}`;
  const found = await bunVersion(host, bun);
  const fix =
    found && !found.jsonc
      ? `this Bun has no Bun.JSONC; install a newer one with ${BUN_INSTALL} and put it first on PATH`
      : `stim doctor --platform ${platform} checks the setup`;
  throw new Error(
    `nitro-ui prepare with Bun ${found?.version ?? '(version unknown)'} at ${bun} failed: ${said}; ${fix}`,
  );
}

function bundleId(project: string): string | null {
  let pbxproj;
  try {
    pbxproj = readFileSync(join(project, 'project.pbxproj'), 'utf8');
  } catch {
    return null;
  }
  const ids = new Set(
    [...pbxproj.matchAll(/^\s*PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)"?;/gm)].map((match) => match[1] ?? ''),
  );
  const [id] = ids;
  return ids.size === 1 && id && !id.includes('$') ? id : null;
}

/**
 * The app the build made, read from Xcode's build settings for the build's own arguments as nitro-ui-cli 0.3.0 does
 * (buildIOS.ts): the scheme's one application target, or the `ios.target` app.json names.
 */
async function builtApp(
  host: ProjectPluginHost,
  xcodebuild: string,
  args: readonly string[],
  target: string | null,
): Promise<string> {
  let ran;
  try {
    ran = await host.exec(xcodebuild, [...args, '-showBuildSettings', '-json', '-quiet'], {
      timeoutMs: SETTINGS_TIMEOUT_MS,
    });
  } catch (error) {
    host.signal.throwIfAborted();
    throw new Error(`xcodebuild -showBuildSettings failed: ${firstLine(error)}`, { cause: error });
  }
  if (ran.code !== 0) throw new Error(`xcodebuild -showBuildSettings exited with ${ran.code ?? 'a signal'}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch {
    throw new Error('xcodebuild -showBuildSettings printed no JSON');
  }
  const apps = (Array.isArray(parsed) ? parsed : []).flatMap((entry: unknown) => {
    const settings = isObject(entry) && isObject(entry.buildSettings) ? entry.buildSettings : null;
    const dir = settings?.TARGET_BUILD_DIR;
    const name = settings?.FULL_PRODUCT_NAME;
    return settings?.PRODUCT_TYPE === 'com.apple.product-type.application' &&
      (target === null || (isObject(entry) && entry.target === target)) &&
      typeof dir === 'string' &&
      typeof name === 'string'
      ? [join(dir, name)]
      : [];
  });
  const [app] = apps;
  if (apps.length !== 1 || !app)
    throw new Error(
      `the scheme builds ${apps.length} application targets${target ? ` named ${target}` : ''}; set ios.target in app.json to the one to launch`,
    );
  if (!existsSync(app)) throw new Error(`xcodebuild reported ${app}, which does not exist`);
  return app;
}

function nitroIos(host: ProjectPluginHost): ProjectPluginIos {
  let built: { xcodebuild: string; args: string[]; target: string | null } | null = null;
  return {
    buildTool: 'xcodebuild',
    configurationProblem(scheme, configuration) {
      const { scheme: own } = iosConfig(host.root);
      if ((scheme === undefined || scheme === own) && (!configuration || CONFIGURATIONS.includes(configuration)))
        return null;
      return {
        message: `A NitroUI app builds the scheme app.json names (${own}) in the Debug or Release configuration.`,
        remedy:
          'Drop --scheme and --configuration, or pass Debug or Release; unset the ios.scheme and ios.configuration settings with stim settings unset when they hold other values.',
      };
    },
    bundleId: (root) => bundleId(iosConfig(root).project),
    cache({ root, configuration, env }) {
      if (configuration !== null && configuration !== 'Debug')
        return {
          ineligible: `a ${configuration} build compiles the app JavaScript into the app, which the plan leaves out`,
        };
      const { project } = iosConfig(root);
      const pins = swiftPins(project);
      if (pins !== null && !Array.isArray(pins)) return pins;
      return cachePlan(host, root, 'ios', nativeFolder(root, dirname(project)), env, {
        excluded: [nativeFolder(root, join(project, 'project.xcworkspace'))],
        parameters: { swiftPins: pins, workspaceFiles: workspaceFiles(join(project, 'project.xcworkspace')) },
      });
    },
    async build({ root, configuration, simulator, arch, env }) {
      const xcodebuild = onPath('xcodebuild', env);
      if (!xcodebuild) throw new Error('no xcodebuild is on PATH; install Xcode');
      await prepare(host, env, 'ios');
      const { project, scheme, target } = iosConfig(root);
      const args = [
        '-project',
        project,
        '-scheme',
        scheme,
        '-configuration',
        configuration ?? 'Debug',
        '-destination',
        simulator ? `platform=iOS Simulator,id=${simulator}` : 'generic/platform=iOS Simulator',
        '-derivedDataPath',
        join(root, DERIVED_DATA),
        'CODE_SIGNING_ALLOWED=NO',
        // Xcode builds every architecture for a generic destination and, without ONLY_ACTIVE_ARCH, in Release.
        ...(arch === 'all' ? [] : [`ARCHS=${arch}`, 'ONLY_ACTIVE_ARCH=YES']),
      ];
      built = { xcodebuild, args, target };
      return { argv: [xcodebuild, ...args, 'build'], env };
    },
    async result({ lines, exitCode, error }) {
      if (error) return { app: null, diagnostics: [`could not run xcodebuild: ${error}`] };
      if (exitCode !== 0) {
        const errors = lines.filter((line) => /^\S.*: error: |^error: /.test(line)).map((line) => line.trim());
        return { app: null, diagnostics: errors.length ? errors : lines.slice(-1) };
      }
      if (!built) return { app: null, diagnostics: [] };
      try {
        return { app: await builtApp(host, built.xcodebuild, built.args, built.target), diagnostics: [] };
      } catch (problem) {
        return { app: null, diagnostics: [firstLine(problem)] };
      }
    },
    doctor: async () => [
      ...(await xcodeProblem(host)),
      {
        level: 'note',
        title: 'NitroUI application',
        detail:
          'stim ios runs nitro-ui prepare with the first bun on PATH, then xcodebuild on the workspace simulator into .nitro/build, as nitro-ui ios does. A Debug launch starts nitro-ui start on the workspace port and passes its URL with -NitroUIDevServerURL; a Release launch runs without a dev server.',
        fix: null,
      },
    ],
  };
}

/**
 * The APK that `record<Variant>NitroUIApk` listed in `.nitro/android/apks/<variant>.json`, picked as nitro-ui-cli 0.3.0
 * does (buildAndroid.ts): the one element whose ABI filters all name `abi`, which a universal APK with no filters
 * always matches.
 */
function recordedApk(root: string, variant: string, abi: string | null): string {
  const metadata = join(root, '.nitro', 'android', 'apks', `${variant}.json`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metadata, 'utf8'));
  } catch (error) {
    throw new Error(`the build wrote no readable ${metadata}: ${firstLine(error)}`, { cause: error });
  }
  const elements = isObject(parsed) && Array.isArray(parsed.elements) ? parsed.elements : [];
  const apks = elements.flatMap((element: unknown) => {
    if (!isObject(element) || typeof element.outputFile !== 'string' || !Array.isArray(element.filters)) return [];
    const matches = element.filters.every(
      (filter: unknown) => isObject(filter) && filter.type === 'ABI' && filter.identifier === abi,
    );
    return matches ? [element.outputFile] : [];
  });
  const [apk] = apks;
  if (apks.length !== 1 || !apk)
    throw new Error(
      `${metadata} lists ${apks.length} APKs for ${abi ?? 'every ABI'}; the variant must build a universal APK or one APK for that ABI`,
    );
  return apk;
}

/** The lines Gradle prints under `* What went wrong:`, or its last line. */
function gradleErrors(lines: readonly string[]): string[] {
  const start = lines.findIndex((line) => line.trim() === '* What went wrong:');
  if (start === -1) return lines.slice(-1);
  const errors: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.startsWith('* ')) break;
    errors.push(line.trim());
  }
  return errors.length ? errors : lines.slice(-1);
}

function nitroAndroid(host: ProjectPluginHost): ProjectPluginAndroid {
  let built: { root: string; variant: string; abi: string | null } | null = null;
  return {
    buildTool: 'gradle',
    variantProblem(variant) {
      if (variant === null || VARIANT.test(variant)) return null;
      return {
        message: `A NitroUI app builds a Gradle variant named with letters and digits, and "${variant}" is not one.`,
        remedy:
          'Pass a variant such as debug or release, or unset the android.variant setting with stim settings unset.',
      };
    },
    cache({ root, variant, release, env }) {
      const config = androidConfig(root);
      const selected = variant ?? (release ? config.releaseVariant : config.debugVariant);
      // nitro-ui-cli 0.3.0's Gradle plugin compiles the JavaScript into any variant that is not debuggable, and a
      // debug build type is the one variant Android makes debuggable by default.
      if (release || selected !== config.debugVariant || !DEBUG_VARIANT.test(selected))
        return {
          ineligible: `only a debug variant, debug or one ending in Debug, is cached: a ${selected} build can compile the app JavaScript into the APK, which the plan leaves out`,
        };
      const properties = join(config.project, 'local.properties');
      const sdkDir = localSdk(properties);
      const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
      if (sdkDir !== null && (!sdk || realOrSame(resolve(config.project, sdkDir)) !== realOrSame(sdk)))
        return {
          ineligible: `${nativeFolder(root, properties)} names the Android SDK ${sdkDir}, and the build is keyed by ${sdk ?? 'no SDK'}`,
        };
      // nitro-ui-cli 0.3.0's Gradle plugin reads the ABI list from the nitroUIAbis Gradle property, which the
      // environment can set.
      return cachePlan(host, root, 'android', nativeFolder(root, config.project), env, {
        environment: ['ORG_GRADLE_PROJECT_nitroUIAbis'],
      });
    },
    async build({ root, variant, release, abi, env }) {
      if (process.platform === 'win32')
        throw new Error(
          'Stim runs only a native .exe for a plugin build on Windows, and NitroUI builds with gradlew.bat; build on macOS or Linux',
        );
      if (abi !== null && !NITRO_ABIS.includes(abi))
        throw new Error(`NitroUI builds only ${NITRO_ABIS.join(' and ')}, and this emulator runs ${abi}`);
      await prepare(host, env, 'android');
      const config = androidConfig(root);
      const selected = variant ?? (release ? config.releaseVariant : config.debugVariant);
      if (!VARIANT.test(selected))
        throw new Error(`app.json names the Android variant ${selected}, which NitroUI rejects`);
      const task = `:${config.module}:record${selected.charAt(0).toUpperCase()}${selected.slice(1)}NitroUIApk`;
      built = { root, variant: selected, abi };
      const gradlew = join(config.project, 'gradlew');
      // Gradle builds the project in its working folder, the app root here, unless -p names another.
      return { argv: [gradlew, '-p', config.project, task, ...(abi === null ? [] : [`-PnitroUIAbis=${abi}`])], env };
    },
    result({ lines, exitCode, error }) {
      if (error) return { apk: null, diagnostics: [`could not run Gradle: ${error}`] };
      if (exitCode !== 0) return { apk: null, diagnostics: gradleErrors(lines) };
      if (!built) return { apk: null, diagnostics: [] };
      try {
        return { apk: recordedApk(built.root, built.variant, built.abi), diagnostics: [] };
      } catch (problem) {
        return { apk: null, diagnostics: [firstLine(problem)] };
      }
    },
    doctor: () => [
      ...ndkProblem(host.root),
      {
        level: 'note',
        title: 'NitroUI application',
        detail:
          'stim android runs nitro-ui prepare with the first bun on PATH, then the Gradle wrapper task record<Variant>NitroUIApk for the emulator ABI, as nitro-ui android does. A debug launch starts nitro-ui start on the workspace port, reverses that port with adb reverse and passes its URL in the NitroUIDevServerURL extra; a release launch runs without a dev server.',
        fix: null,
      },
    ],
  };
}

/** The Android SDK folder Android Studio installs to, unless ANDROID_HOME or ANDROID_SDK_ROOT names another. */
function androidSdk(env: NodeJS.ProcessEnv): string {
  const named = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (named) return named;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Android', 'sdk');
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? homedir(), 'Android', 'Sdk');
  return join(homedir(), 'Android', 'Sdk');
}

// The Android Gradle plugin takes sdk.dir from local.properties before ANDROID_HOME.
function localSdkDir(project: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(project, 'local.properties'), 'utf8');
  } catch {
    return null;
  }
  const value = /^[ \t]*sdk\.dir[ \t]*[=:][ \t]*(.*?)[ \t]*$/m.exec(text)?.[1];
  return value ? value.replace(/\\(.)/g, '$1') : null;
}

/** A finding when the SDK lacks the NDK the app module's Gradle file pins with `ndkVersion`. */
function ndkProblem(root: string): ProjectPluginFinding[] {
  const { project, module } = androidConfig(root);
  const dir = join(project, ...module.split(':').filter(Boolean));
  let version: string | undefined;
  for (const file of ['build.gradle.kts', 'build.gradle']) {
    try {
      version = /^\s*ndkVersion\s*=?\s*["']([^"'\s]+)["']/m.exec(readFileSync(join(dir, file), 'utf8'))?.[1];
      break;
    } catch {}
  }
  if (!version) return [];
  const sdk = localSdkDir(project) ?? androidSdk(process.env);
  if (existsSync(join(sdk, 'ndk', version))) return [];
  return [
    {
      code: 'nitro-ui-ndk',
      level: 'cost',
      title: `NitroUI's Android build needs NDK ${version}`,
      detail: `The app's Gradle file sets ndkVersion ${version}, and the Android SDK at ${sdk} does not have it.`,
      fix: `sdkmanager --sdk_root="${sdk}" --install "ndk;${version}"`,
    },
  ];
}

/** A finding when the selected Xcode is older than 27, which NitroUI 0.3.0 needs for its Swift tools 6.4 packages. */
async function xcodeProblem(host: ProjectPluginHost): Promise<ProjectPluginFinding[]> {
  const xcodebuild = onPath('xcodebuild', process.env);
  let version: string | undefined;
  try {
    const ran = xcodebuild ? await host.exec(xcodebuild, ['-version'], { timeoutMs: PROBE_TIMEOUT_MS }) : null;
    version = ran?.code === 0 ? /^Xcode (\d+(?:\.\d+)*)/m.exec(ran.stdout)?.[1] : undefined;
  } catch {
    host.signal.throwIfAborted();
  }
  if (version && Number(version.split('.')[0]) >= MIN_XCODE) return [];
  return [
    {
      code: 'nitro-ui-xcode',
      level: 'cost',
      title: `NitroUI needs Xcode ${MIN_XCODE} or newer`,
      detail: version
        ? `The selected Xcode is ${version}; NitroUI's Swift packages declare Swift tools 6.4.`
        : 'xcodebuild -version did not report an Xcode version.',
      fix: `Install Xcode ${MIN_XCODE} and select it with sudo xcode-select -s /Applications/Xcode.app`,
    },
  ];
}

async function nitroDoctor(host: ProjectPluginHost): Promise<ProjectPluginFinding[]> {
  const findings: ProjectPluginFinding[] = [];
  if (!nitroCli(host.root))
    findings.push({
      code: 'nitro-ui-install',
      level: 'cost',
      title: 'This NitroUI app has no installed nitro-ui-cli',
      detail: 'Stim builds it with nitro-ui prepare from the app dependencies, which are not installed.',
      fix: 'bun install',
    });
  const bun = onPath('bun', process.env);
  const found = bun ? await bunVersion(host, bun) : null;
  if (!bun || !found)
    findings.push({
      code: 'nitro-ui-bun',
      level: 'cost',
      title: 'NitroUI needs Bun on PATH',
      detail: bun ? `${bun} does not run.` : 'No bun is on PATH; nitro-ui prepare and the native builds run with it.',
      fix: BUN_INSTALL,
    });
  else if (!found.jsonc)
    findings.push({
      code: 'nitro-ui-bun',
      level: 'cost',
      title: 'The Bun on PATH is too old for NitroUI',
      detail: `Bun ${found.version} at ${bun}, the first on PATH, has no Bun.JSONC, which nitro-ui prepare calls.`,
      fix: `${BUN_INSTALL}, then put ~/.bun/bin before ${dirname(bun)} on PATH`,
    });
  return findings;
}

export function createProjectPlugin(host: ProjectPluginHost): ProjectPluginTargets {
  return { ios: nitroIos(host), android: nitroAndroid(host), doctor: () => nitroDoctor(host) };
}
