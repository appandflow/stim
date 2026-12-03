import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  getConfigPath,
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
  SHIPPED_PLUGIN_PACKAGE_PREFIX,
  shippedPluginName,
  type PluginInstall,
} from '@stim-cli/core/state';
import { compareVersions } from '../../bin/route.mjs';
import { holdsMarkers, readProjectPlugin, type ProjectPluginManifest } from '../project-plugin.ts';
import { shippedPluginDir, shippedPluginNames } from '../shipped-plugins.ts';
import { shellQuote } from '../workspace/discovery-report.ts';
import type { ProjectIntegration } from './project-registry.ts';

export const PLUGINS_SETTING = 'plugins';

/** Where a `plugins` entry resolved: a plugin directory, a `stim plugin add` install, or the copy shipped in `stim`. */
export type ProjectPluginSource = 'directory' | 'npm' | 'shipped';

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
  /** The package an npm or shipped entry names, which no later entry may name again. */
  package: string | null;
  install: PluginInstall | null;
  /** Why the entry has no usable install, with the command that installs it. */
  unusable: string | null;
}

/** The full package name `stim plugin add` takes for a package entry: a shipped plugin's short name gains its scope. */
export function fullPluginPackage(name: string): string {
  return shippedPluginNames().includes(name) ? `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${name}` : name;
}

const newest = (installs: PluginInstall[]): PluginInstall | undefined =>
  installs.toSorted((a, b) => (compareVersions(b.version, a.version) ?? 0) || a.package.localeCompare(b.package))[0];

// @ref LLP 0023#plugins-installed-from-npm -- an entry names one install, the newest for an unpinned name; an alias with none falls back to the shipped copy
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
    const shipped = version === null ? shippedPluginName(parsed.package) : null;
    const shippedDir = shipped === null ? null : shippedPluginDir(shipped);
    if (shipped !== null && shippedDir && existsSync(join(shippedDir, 'package.json')))
      return [
        {
          reference,
          dir: shippedDir,
          source: 'shipped',
          package: `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`,
          install: null,
          unusable: null,
        },
      ];
    const full = fullPluginPackage(parsed.package);
    const spec = version === null ? full : `${full}@${version}`;
    return [
      {
        reference,
        dir: version === null ? '' : pluginPackageDir(join(pluginsRoot(), pluginInstallFolder(full, version)), full),
        source: 'npm',
        package: full,
        install: null,
        unusable: `${spec} is not installed; install it with stim plugin add ${spec}`,
      },
    ];
  });
}

function readDirs(dirs: readonly PluginDir[], bundled: ReadonlyMap<string, string>): ProjectPluginEntry[] {
  const taken = new Map(bundled);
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
    if (unusable !== null) return rejected(unusable);
    const earlier = pkg === null ? undefined : named.get(pkg);
    if (earlier !== undefined) return rejected(`The earlier entry ${earlier} already turns on the plugin ${pkg}`);
    if (pkg !== null) named.set(pkg, reference);
    const read = readProjectPlugin(dir, taken);
    if (source === 'shipped' && read.declaredPackageName !== null && read.declaredPackageName !== pkg)
      return rejected(
        `The plugin Stim ships as ${reference} has a package.json named ${read.declaredPackageName}, not ${pkg}`,
      );
    if (read.project)
      taken.set(
        read.project.id,
        source === 'shipped'
          ? `the plugin ${read.package} shipped with Stim`
          : source === 'npm'
            ? `the plugin ${read.package}@${read.version}`
            : `the plugin at ${dir}`,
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

/** The plugins this Stim build ships, read from their copies inside `stim` whatever `plugins` names or installs. */
export function readShippedProjectPlugins(bundled: ReadonlyMap<string, string>): ProjectPluginEntry[] {
  return readDirs(
    shippedPluginNames().map((name) => ({
      reference: name,
      dir: shippedPluginDir(name) ?? '',
      source: 'shipped',
      package: `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${name}`,
      install: null,
      unusable: null,
    })),
    bundled,
  );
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
    snapshot.entries.every((entry, index) => stamp(join(entry.dir, 'package.json')) === snapshot?.manifestStamps[index])
  )
    return snapshot.entries;
  const dirs = configStamp === 'absent' ? [] : pluginDirs(configuredReferences());
  const manifestStamps = dirs.map(({ dir }) => stamp(join(dir, 'package.json')));
  const entries = readDirs(dirs, bundled);
  snapshot = { configPath, configStamp, storeStamp, manifestStamps, entries };
  return entries;
}

type ProjectPluginMatch = ProjectPluginEntry & { project: ProjectPluginManifest };

export function* matchingProjectPlugins(
  root: string,
  bundled: ReadonlyMap<string, string>,
  fresh = false,
): Generator<ProjectPluginMatch> {
  const entries = fresh ? readProjectPlugins(configuredReferences(), bundled) : projectPlugins(bundled);
  for (const entry of entries) {
    const { project } = entry;
    if (project && holdsMarkers(root, project)) yield { ...entry, project };
  }
}

export function pluginProjectAt(
  root: string,
  bundled: ReadonlyMap<string, string>,
  { fresh = false, target }: { fresh?: boolean; target?: 'ios' } = {},
): ProjectPluginMatch | null {
  for (const plugin of matchingProjectPlugins(root, bundled, fresh)) {
    if (!target || plugin.project.targets?.[target]) return plugin;
  }
  return null;
}

export const PLUGIN_PROJECT_ID = 'plugin-project';

/** A plugin shipped with Stim, read from its manifest whether `plugins` names it or not. */
export interface ShippedProjectPlugin {
  /** The short name `plugins` turns it on by. */
  name: string;
  package: string;
  project: ProjectPluginManifest;
}

let shipped: readonly ShippedProjectPlugin[] | null = null;

// @ref LLP 0023#project-plugin-manifest-data -- every shipped manifest is read as data, named or not; it reserves no id and loads no module
export function shippedProjectPlugins(bundled: ReadonlyMap<string, string>): readonly ShippedProjectPlugin[] {
  shipped ??= shippedPluginNames().flatMap((name) => {
    const dir = shippedPluginDir(name);
    const project = dir === null ? null : readProjectPlugin(dir, bundled).project;
    return project ? [{ name, package: `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${name}`, project }] : [];
  });
  return shipped;
}

/** The shipped plugin `plugins` does not name whose markers `root` holds, first in name order, or null. */
function shippedPluginOff(root: string, bundled: ReadonlyMap<string, string>): ShippedProjectPlugin | null {
  const held = shippedProjectPlugins(bundled).filter(({ project }) => holdsMarkers(root, project));
  if (!held.length) return null;
  const named = new Set(
    configuredReferences().flatMap((reference) => {
      const parsed = typeof reference === 'string' ? parsePluginPackageEntry(reference) : null;
      return parsed ? [pluginShortName(parsed.package)] : [];
    }),
  );
  return held.find(({ name }) => !named.has(name)) ?? null;
}

// @ref LLP 0023#project-plugin-manifest-data -- a folder of a shipped plugin that is off refuses with the command that turns it on
/**
 * Why no project was found from `startDir` when it or a folder above it holds every marker of a plugin Stim ships that
 * `plugins` does not name, with the command that turns it on; null when none does. It reads manifests only.
 */
export function shippedPluginOffRefusal(
  startDir: string,
  bundled: ReadonlyMap<string, string>,
): { message: string; remedy: string } | null {
  for (const root of projectRootDirectories(startDir)) {
    const refusal = shippedPluginOffAt(root, bundled);
    if (refusal) return refusal;
  }
  return null;
}

/** `shippedPluginOffRefusal` for the folder `root` alone. */
export function shippedPluginOffAt(
  root: string,
  bundled: ReadonlyMap<string, string>,
): { message: string; remedy: string } | null {
  const off = shippedPluginOff(root, bundled);
  if (!off) return null;
  const references = [...configuredReferences().filter((reference) => typeof reference === 'string'), off.name];
  return {
    message: `${root} is ${/^[aeiou]/i.test(off.project.name) ? 'an' : 'a'} ${off.project.name} project, which the plugin ${off.package} shipped with Stim serves, and that plugin is not turned on.`,
    remedy: `Turn it on with stim settings set plugins ${shellQuote(JSON.stringify(references))} --scope machine, then run this again.`,
  };
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a match serves only a declared target and yields it to a bundled integration
export function pluginProjectIntegration(bundled: () => ReadonlyMap<string, string>): ProjectIntegration {
  return {
    id: PLUGIN_PROJECT_ID,
    inspect(root, lexicalStart = root) {
      let plugin: ProjectPluginMatch | undefined;
      const ios = pluginProjectAt(root, bundled(), { target: 'ios' }) ?? undefined;
      let androidMatch: ProjectPluginMatch | undefined;
      let macosMatch: ProjectPluginMatch | undefined;
      let recognizesWithoutModule = false;
      for (const match of matchingProjectPlugins(root, bundled())) {
        plugin ??= match;
        const { targets } = match.project;
        if (!targets?.ios || targets.android) androidMatch ??= match;
        if (targets?.macos) macosMatch ??= match;
        if (!targets?.ios) recognizesWithoutModule = true;
        if (ios && recognizesWithoutModule && macosMatch) break;
      }
      if (!plugin) {
        // @ref LLP 0023#project-plugin-manifest-data -- a folder of a shipped plugin that is off refuses with the command that turns it on
        const off = shippedPluginOffAt(root, bundled());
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
      const android = androidMatch?.project.targets?.android;
      const androidModule = android && androidMatch?.project.module !== undefined ? androidMatch : undefined;
      const macos = macosMatch?.project.targets?.macos;
      const served = [
        ...(ios ? (['ios'] as const) : []),
        ...(android ? (['android'] as const) : []),
        ...(macos ? (['macos'] as const) : []),
      ];
      const problemFor = (match: ProjectPluginMatch) => {
        const { name, targets } = match.project;
        const primary = (['ios', 'android', 'macos'] as const).filter((platform) => targets?.[platform]);
        const label = { ios: 'iOS', android: 'Android', macos: 'macOS' };
        const where = { ios: "this workspace's simulator", android: "this workspace's emulator", macos: 'this Mac' };
        const listed = primary.map((platform) => label[platform]);
        const only =
          listed.length > 2 ? `${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}` : listed.join(' and ');
        return {
          kind: 'not-an-app' as const,
          ...(primary.length
            ? {
                message: `The plugin ${match.package} builds the ${name} project at ${root} for ${only} only.`,
                remedy: `Run ${primary.map((platform) => `stim ${platform}`).join(' or ')} to build and run it on ${primary.map((platform) => where[platform]).join(' or ')}. Use ${name}'s own tools for anything else.`,
              }
            : {
                message: `The plugin ${match.package} recognises ${root} as a ${name} project and adds no build or run for it.`,
                remedy: `Build and run the ${name} project with ${name}'s own tools. stim worktree add, list and remove manage worktrees of this folder.`,
              }),
        };
      };
      return {
        root: 'explicit',
        application: true,
        yields: true,
        platforms: () => [...served],
        validate: (operation) =>
          (operation === 'ios' || operation === 'android' || operation === 'macos') && served.includes(operation)
            ? null
            : problemFor(operation === 'android' ? (androidMatch ?? plugin) : plugin),
        // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the module is imported only once the registry selected this match for this root
        ...(ios
          ? {
              iosModulePackage: ios.package,
              recognizesWithoutIos: androidMatch !== undefined || macosMatch !== undefined,
              recognizesWithoutModule,
              ios: async (_settings, scope) => {
                const [{ loadPluginIos }, { pluginIosProject }] = await Promise.all([
                  import('./plugin-module.ts'),
                  import('./plugin-ios.ts'),
                ]);
                return pluginIosProject(root, await loadPluginIos(ios, root, scope, lexicalStart), scope);
              },
            }
          : {}),
        // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- doctor loads a module only for the plugins serving the operations it checks
        ...(ios || androidModule
          ? {
              doctorLoadsModule: true,
              doctor: async (operations) => {
                const iosServed = ios && operations?.includes('ios') ? ios : null;
                const topLevel =
                  androidModule && operations?.includes('android') && androidModule.dir !== iosServed?.dir
                    ? androidModule
                    : null;
                if (!iosServed && !topLevel) return { inspect: () => [] };
                return (await import('./plugin-module.ts')).pluginDoctorFor(iosServed, topLevel, root, lexicalStart);
              },
            }
          : {}),
        ...(androidMatch && android
          ? {
              android: async () =>
                (await import('./plugin-android.ts')).pluginAndroidProject(
                  root,
                  { name: androidMatch.project.name, package: androidMatch.package, dir: androidMatch.dir },
                  android,
                ),
            }
          : {}),
        ...(macosMatch && macos
          ? {
              macos: async () =>
                (await import('./plugin-macos.ts')).pluginMacosProject(
                  root,
                  {
                    id: macosMatch.project.id,
                    name: macosMatch.project.name,
                    package: macosMatch.package,
                    dir: macosMatch.dir,
                  },
                  macos,
                ),
            }
          : {}),
      };
    },
  };
}
