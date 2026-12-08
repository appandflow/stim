import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  getConfigPath,
  isPathPrefix,
  isPluginPathEntry,
  loadConfig,
  machineSettingValue,
  parsePluginPackageEntry,
  pluginInstallFolder,
  pluginInstallProblem,
  pluginInstalls,
  pluginPackageDir,
  pluginShortName,
  pluginsRoot,
  projectRootDirectories,
  type PluginInstall,
} from '@stim-cli/core/state';
import { compareVersions } from '../../bin/route.mjs';
import { holdsMarkers, needsNewerStim, readProjectPlugin, type ProjectPluginManifest } from '../project-plugin.ts';
import { KNOWN_PLUGINS, knownPluginPackage, type KnownPlugin } from './known-plugins.ts';
import type { ProjectIntegration } from './project-registry.ts';

export const PLUGINS_SETTING = 'plugins';

/** Where a `plugins` entry resolved: a plugin directory or a `stim plugin add` install. */
export type ProjectPluginSource = 'directory' | 'npm';

// @ref LLP 0023#plugins-installed-from-npm -- a plugin Stim installed gets finding codes, the cleaner bypass and its own data
/**
 * Whether Stim installed the plugin an entry resolved to with `stim plugin add`, rather than a plugin directory
 * `plugins` names. A package entry with no install also reads `npm`, but it has no
 * project, so no caller of this sees it.
 */
export function isStimInstalled({ source }: Pick<ProjectPluginEntry, 'source'>): boolean {
  return source !== 'directory';
}

export interface ProjectPluginEntry {
  reference: string;
  dir: string;
  package: string;
  version: string;
  kinds: Record<string, unknown>;
  project: ProjectPluginManifest | null;
  problem: string | null;
  source: ProjectPluginSource;
  /** The install folder of an entry that resolved to a `stim plugin add` install. */
  install?: PluginInstall;
}

interface Snapshot {
  configPath: string;
  configStamp: string;
  storeStamp: string;
  manifestStamps: string[];
  entries: readonly ProjectPluginEntry[];
}

let snapshot: Snapshot | null = null;

function stamp(path: string): string {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : 'absent';
  } catch (error) {
    return `error:${error instanceof Error && 'code' in error ? String(error.code) : 'unknown'}`;
  }
}

function manifestStamp(dir: string): string {
  return dir === '' ? 'absent' : stamp(join(dir, 'package.json'));
}

function configuredReferences(): unknown[] {
  try {
    const { value } = machineSettingValue(PLUGINS_SETTING, {
      config: loadConfig(),
      env: {},
    });
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

interface PluginDir {
  reference: string;
  dir: string;
  source: ProjectPluginSource;
  /** The package an npm entry names, which no later entry may name again. */
  package: string | null;
  install: PluginInstall | null;
  /** Why the entry has no usable install, with the command that installs it. */
  unusable: string | null;
}

/** The full package name `stim plugin add` takes for a package entry: a known plugin's short name gains its scope. */
export function fullPluginPackage(name: string): string {
  return knownPluginPackage(name) ?? name;
}

const newest = (installs: PluginInstall[]): PluginInstall | undefined =>
  installs.toSorted((a, b) => (compareVersions(b.version, a.version) ?? 0) || a.package.localeCompare(b.package))[0];

// @ref LLP 0023#plugins-installed-from-npm -- an entry names one install, the newest for an unpinned name; an alias with none is not installed
function pluginDirs(references: readonly unknown[]): PluginDir[] {
  const installs = pluginInstalls();
  return references.flatMap((reference): PluginDir[] => {
    if (typeof reference !== 'string') return [];
    if (isPluginPathEntry(reference)) {
      const expanded = reference === '~' || /^~[\\/]/.test(reference) ? join(homedir(), reference.slice(2)) : reference;
      return [{ reference, dir: resolve(expanded), source: 'directory', package: null, install: null, unusable: null }];
    }
    const parsed = parsePluginPackageEntry(reference);
    if (!parsed) return [];
    const { version } = parsed;
    const install =
      version !== null
        ? installs.find(
            (each) =>
              (each.package === parsed.package || each.package === fullPluginPackage(parsed.package)) &&
              each.version === version,
          )
        : (newest(installs.filter((each) => each.package === parsed.package)) ??
          newest(installs.filter((each) => pluginShortName(each.package) === parsed.package)));
    if (install) {
      const problem = pluginInstallProblem(install);
      return [
        {
          reference,
          dir: pluginPackageDir(install.dir, install.package),
          source: 'npm',
          package: install.package,
          install,
          unusable: problem && `${problem}; reinstall it with stim plugin add ${install.package}@${install.version}`,
        },
      ];
    }
    const full = fullPluginPackage(parsed.package);
    const spec = version === null ? full : `${full}@${version}`;
    // @ref LLP 0023#plugins-installed-from-npm -- an unknown short name never suggests adding an unscoped package of that name
    const unknownName = version === null && full === parsed.package && !full.startsWith('@');
    return [
      {
        reference,
        dir: version === null ? '' : pluginPackageDir(join(pluginsRoot(), pluginInstallFolder(full, version)), full),
        source: 'npm',
        package: full,
        install: null,
        unusable: unknownName
          ? `${reference} names no installed plugin and no plugin Stim knows; install the plugin with stim plugin add and its full npm package name`
          : `${spec} is not installed; install it with stim plugin add ${spec}`,
      },
    ];
  });
}

function readDirs(dirs: readonly PluginDir[], bundled: ReadonlyMap<string, string>): ProjectPluginEntry[] {
  const taken = new Map(bundled);
  const reserved = new Map<string, { package: string; holder: string }>();
  const named = new Map<string, string>();
  return dirs.map(({ reference, dir, source, package: pkg, install, unusable }) => {
    const rejected = (problem: string): ProjectPluginEntry => ({
      reference,
      dir,
      package: pkg ?? reference,
      version: install?.version ?? '',
      kinds: {},
      project: null,
      problem,
      source,
      ...(install ? { install } : {}),
    });
    if (unusable !== null) {
      // @ref LLP 0023#plugins-installed-from-npm -- a known plugin's unusable entry holds its id against other packages
      const known = KNOWN_PLUGINS.find((each) => each.package === pkg);
      if (known && !taken.has(known.id) && !reserved.has(known.id)) {
        const version = install?.version ?? parsePluginPackageEntry(reference)?.version;
        const spec = version ? `${known.package}@${version}` : known.package;
        reserved.set(known.id, {
          package: known.package,
          holder: `the plugin ${spec}, ${install ? 'whose install is not usable' : 'which is not installed'}`,
        });
      }
      return rejected(unusable);
    }
    const earlier = pkg === null ? undefined : named.get(pkg);
    if (earlier !== undefined) return rejected(`The earlier entry ${earlier} already turns on the plugin ${pkg}`);
    if (pkg !== null) named.set(pkg, reference);
    const held = new Map(taken);
    for (const [id, { package: owner, holder }] of reserved) if (owner !== pkg && !held.has(id)) held.set(id, holder);
    const read = readProjectPlugin(dir, held);
    if (read.project)
      taken.set(
        read.project.id,
        source === 'npm' ? `the plugin ${read.package}@${read.version}` : `the plugin at ${dir}`,
      );
    return {
      reference,
      dir,
      package: read.package,
      version: read.version,
      kinds: read.kinds,
      project: read.project,
      problem: read.checks.find((check) => check.error !== null)?.error ?? null,
      source,
      ...(install ? { install } : {}),
    };
  });
}

export function readProjectPlugins(
  references: readonly unknown[],
  bundled: ReadonlyMap<string, string>,
): ProjectPluginEntry[] {
  return readDirs(pluginDirs(references), bundled);
}

/** The machine's `plugins` entries as they read now, without the cached snapshot. */
export function freshProjectPlugins(bundled: ReadonlyMap<string, string>): ProjectPluginEntry[] {
  return readProjectPlugins(configuredReferences(), bundled);
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- reread when config.json or a named package.json changes
export function projectPlugins(bundled: ReadonlyMap<string, string>): readonly ProjectPluginEntry[] {
  const configPath = getConfigPath();
  const configStamp = stamp(configPath);
  const storeStamp = stamp(pluginsRoot());
  if (
    snapshot?.configPath === configPath &&
    snapshot.configStamp === configStamp &&
    snapshot.storeStamp === storeStamp &&
    snapshot.entries.every((entry, index) => manifestStamp(entry.dir) === snapshot?.manifestStamps[index])
  )
    return snapshot.entries;
  const dirs = configStamp === 'absent' ? [] : pluginDirs(configuredReferences());
  const manifestStamps = dirs.map(({ dir }) => manifestStamp(dir));
  const entries = readDirs(dirs, bundled);
  snapshot = { configPath, configStamp, storeStamp, manifestStamps, entries };
  return entries;
}

type ProjectPluginMatch = ProjectPluginEntry & { project: ProjectPluginManifest };

// @ref LLP 0023#project-plugin-detection -- a project matches only one plugin, the first entry whose markers it holds
/**
 * The plugin a project at `root` is of: the first accepted `plugins` entry whose markers and package dependencies it
 * holds, which serves every platform it declares; null when none matches. With `target`, null also when that plugin
 * does not declare it: a later entry never serves the project.
 */
export function pluginProjectAt(
  root: string,
  bundled: ReadonlyMap<string, string>,
  { fresh = false, target }: { fresh?: boolean; target?: 'ios' | 'android' | 'macos' } = {},
): ProjectPluginMatch | null {
  const entries = fresh ? freshProjectPlugins(bundled) : projectPlugins(bundled);
  for (const entry of entries) {
    const { project } = entry;
    if (project && holdsMarkers(root, project))
      return !target || project.targets?.[target] ? { ...entry, project } : null;
  }
  return null;
}

export const PLUGIN_PROJECT_ID = 'plugin-project';

/** The known plugins that no accepted `plugins` entry resolves to, so none serves their folders. */
function knownPluginsOff(bundled: ReadonlyMap<string, string>): readonly KnownPlugin[] {
  const on = new Set(projectPlugins(bundled).flatMap((entry) => (entry.project ? [entry.package] : [])));
  return KNOWN_PLUGINS.filter((known) => !on.has(known.package));
}

/** The command that makes a rejected entry naming a known plugin's package usable again. */
function rejectedEntryRemedy(entry: ProjectPluginEntry): string {
  if (entry.problem !== null && needsNewerStim(entry.problem))
    return 'Update Stim with stim engine update, then run this again.';
  if (entry.source === 'directory')
    return `Fix the plugin at ${entry.dir}, or take ${entry.reference} out of plugins, then run this again.`;
  const version = entry.install?.version ?? parsePluginPackageEntry(entry.reference)?.version ?? null;
  const spec = version === null ? entry.package : `${entry.package}@${version}`;
  return `${entry.install ? 'Reinstall' : 'Install'} it with stim plugin add ${spec}, then run this again.`;
}

// @ref LLP 0023#project-plugin-manifest-data -- a folder of a known plugin that is not installed refuses with the command that installs it
/**
 * Why no project was found from `startDir` when it or a folder above it holds every marker of a known plugin no
 * `plugins` entry turns on, with the command that installs it; null when none does. It reads no plugin code.
 */
export function knownPluginOffRefusal(
  startDir: string,
  bundled: ReadonlyMap<string, string>,
): { message: string; remedy: string } | null {
  for (const root of projectRootDirectories(startDir)) {
    const refusal = knownPluginOffAt(root, bundled);
    if (refusal) return refusal;
  }
  return null;
}

/**
 * `knownPluginOffRefusal` for a native project found at `root`, when `root` is or lies in a folder that a known plugin
 * no `plugins` entry turns on owns (`ownedDirs`) in a project of its type that no plugin serves; null otherwise.
 */
export function knownPluginOffOwning(
  root: string,
  bundled: ReadonlyMap<string, string>,
): { message: string; remedy: string } | null {
  const owning = knownPluginsOff(bundled).filter((known) => known.ownedDirs?.length);
  if (!owning.length) return null;
  const own = canonicalPath(root);
  for (const app of projectRootDirectories(dirname(own))) {
    const off = owning.find(
      (known) =>
        holdsMarkers(app, known) && known.ownedDirs?.some((dir) => isPathPrefix(canonicalPath(join(app, dir)), own)),
    );
    if (off) return pluginProjectAt(app, bundled) ? null : knownPluginRefusal(app, off, bundled);
  }
  return null;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** `knownPluginOffRefusal` for the folder `root` alone. */
export function knownPluginOffAt(
  root: string,
  bundled: ReadonlyMap<string, string>,
): { message: string; remedy: string } | null {
  const off = knownPluginsOff(bundled).find((known) => holdsMarkers(root, known));
  return off ? knownPluginRefusal(root, off, bundled) : null;
}

function knownPluginRefusal(
  root: string,
  off: KnownPlugin,
  bundled: ReadonlyMap<string, string>,
): { message: string; remedy: string } {
  const project = `${root} is ${/^[aeiou]/i.test(off.title) ? 'an' : 'a'} ${off.title} project, which the plugin ${off.package} serves`;
  // @ref LLP 0023#plugins-installed-from-npm -- an entry naming the plugin that is rejected gives its own problem and the command that fixes it
  const rejected = projectPlugins(bundled).find((entry) => entry.package === off.package && entry.problem !== null);
  if (rejected)
    return {
      message: `${project}, and the plugins entry ${rejected.reference} is rejected: ${rejected.problem}.`,
      remedy: rejectedEntryRemedy(rejected),
    };
  return {
    message: `${project}, and that plugin is not installed.`,
    remedy: `Install it with stim plugin add ${off.package}, then run this again.`,
  };
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a match serves only a declared target and yields it to a bundled integration
export function pluginProjectIntegration(bundled: () => ReadonlyMap<string, string>): ProjectIntegration {
  return {
    id: PLUGIN_PROJECT_ID,
    holdsOwnedRoots: true,
    inspect(root, lexicalStart = root) {
      const plugin = pluginProjectAt(root, bundled());
      if (!plugin) {
        // @ref LLP 0023#project-plugin-manifest-data -- a folder of a known plugin that is not installed refuses with the command that installs it
        const off = knownPluginOffAt(root, bundled());
        return off
          ? {
              root: false,
              application: false,
              stops: true,
              platforms: () => [],
              validate: (operation) =>
                operation === 'ios' || operation === 'android' || operation === 'macos' || operation === 'dev-server'
                  ? { kind: 'not-an-app', ...off }
                  : undefined,
            }
          : null;
      }
      const { targets, module, ownedDirs = [], devServer, deviceLogErrors } = plugin.project;
      const ios = targets?.ios ? plugin : undefined;
      const android = targets?.android;
      const macos = targets?.macos;
      const androidModule = android && module !== undefined ? plugin : undefined;
      const androidBuild = android?.build;
      const androidBuiltByModule = android && !androidBuild ? plugin : undefined;
      const macosModule = macos && module !== undefined ? plugin : undefined;
      const served = [
        ...(ios ? (['ios'] as const) : []),
        ...(android ? (['android'] as const) : []),
        ...(macos ? (['macos'] as const) : []),
      ];
      const { name } = plugin.project;
      const label = { ios: 'iOS', android: 'Android', macos: 'macOS' };
      const where = { ios: "this workspace's simulator", android: "this workspace's emulator", macos: 'this Mac' };
      const listed = served.map((platform) => label[platform]);
      const only = listed.length > 2 ? `${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}` : listed.join(' and ');
      const problem = {
        kind: 'not-an-app' as const,
        ...(served.length
          ? {
              message: `The plugin ${plugin.package} builds the ${name} project at ${root} for ${only} only.`,
              remedy: `Run ${served.map((platform) => `stim ${platform}`).join(' or ')} to build and run it on ${served.map((platform) => where[platform]).join(' or ')}. Use ${name}'s own tools for anything else.`,
            }
          : {
              message: `The plugin ${plugin.package} recognises ${root} as a ${name} project and adds no build or run for it.`,
              remedy: `Build and run the ${name} project with ${name}'s own tools. stim worktree add, list and remove manage worktrees of this folder.`,
            }),
      };
      return {
        root: 'explicit',
        application: true,
        yields: true,
        // @ref LLP 0023#project-plugin-detection -- ownedDirs are the project's, so a command run in one acts on the root
        ...(ownedDirs.length ? { ownedRoots: ownedDirs.map((dir) => join(root, dir)), holdsOwnedRoots: true } : {}),
        platforms: () => [...served],
        // @ref LLP 0023#project-plugin-dev-server -- a plugin that declares devServer serves stim start
        validate: (operation) =>
          ((operation === 'ios' || operation === 'android' || operation === 'macos') && served.includes(operation)) ||
          (operation === 'dev-server' && devServer)
            ? null
            : problem,
        ...(devServer ? { devServer: { package: plugin.package, dir: plugin.dir, devServer } } : {}),
        ...(deviceLogErrors ? { deviceLogErrors } : {}),
        // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the module is imported only once the registry selected this match for this root
        ...(ios || androidBuiltByModule
          ? { recognizesWithoutIos: androidBuild !== undefined || macos !== undefined }
          : {}),
        ...(androidBuiltByModule ? { androidModulePackage: androidBuiltByModule.package } : {}),
        ...(ios
          ? {
              iosModulePackage: ios.package,
              ios: async (_settings, scope) => {
                const [{ loadPluginIos }, { pluginIosProject }] = await Promise.all([
                  import('./plugin-module.ts'),
                  import('./plugin-ios.ts'),
                ]);
                return pluginIosProject(
                  root,
                  await loadPluginIos(ios, root, scope, lexicalStart),
                  scope,
                  targets?.ios?.launch,
                  devServer !== undefined,
                );
              },
            }
          : {}),
        // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- doctor loads a module only for the plugins serving the operations it checks
        ...(ios || androidModule || macosModule
          ? {
              doctorLoadsModule: true,
              doctor: async (operations) => {
                const iosServed = ios && operations?.includes('ios') ? ios : null;
                const androidServed =
                  androidBuiltByModule && operations?.includes('android') ? androidBuiltByModule : null;
                const providers = { android: androidModule, macos: macosModule };
                const selected = (['android', 'macos'] as const).filter(
                  (operation) =>
                    operations?.includes(operation) &&
                    providers[operation] !== undefined &&
                    providers[operation].dir !== iosServed?.dir &&
                    providers[operation].dir !== androidServed?.dir,
                );
                const provider = selected[0] && providers[selected[0]];
                const topLevel = provider
                  ? {
                      plugin: provider,
                      operations: selected.filter((operation) => providers[operation]?.dir === provider.dir),
                    }
                  : null;
                if (!iosServed && !androidServed && !topLevel) return { inspect: () => [] };
                return (await import('./plugin-module.ts')).pluginDoctorFor(
                  iosServed,
                  topLevel,
                  root,
                  lexicalStart,
                  androidServed,
                );
              },
            }
          : {}),
        ...(android
          ? {
              android: async (_resolved, scope) => {
                const { pluginAndroidModuleProject, pluginAndroidProject } = await import('./plugin-android.ts');
                if (androidBuild)
                  return pluginAndroidProject(
                    root,
                    { name: plugin.project.name, package: plugin.package, dir: plugin.dir },
                    { ...android, build: androidBuild },
                    devServer !== undefined,
                  );
                const { loadPluginAndroid } = await import('./plugin-module.ts');
                return pluginAndroidModuleProject(
                  root,
                  await loadPluginAndroid(plugin, root, scope, lexicalStart),
                  android.launch,
                  devServer !== undefined,
                );
              },
            }
          : {}),
        ...(macos
          ? {
              macos: async () =>
                (await import('./plugin-macos.ts')).pluginMacosProject(
                  root,
                  { id: plugin.project.id, name: plugin.project.name, package: plugin.package, dir: plugin.dir },
                  macos,
                ),
            }
          : {}),
      };
    },
  };
}
