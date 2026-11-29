import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  getConfigPath,
  loadConfig,
  machineSettingValue,
  SHIPPED_PLUGIN_PACKAGE_PREFIX,
  shippedPluginName,
} from '@stim-cli/core/state';
import { holdsMarkers, readProjectPlugin, type ProjectPluginManifest } from '../project-plugin.ts';
import { shippedPluginDir, shippedPluginNames } from '../shipped-plugins.ts';
import type { ProjectIntegration } from './project-registry.ts';

export const PLUGINS_SETTING = 'plugins';

export interface ProjectPluginEntry {
  reference: string;
  dir: string;
  package: string;
  kinds: Record<string, unknown>;
  project: ProjectPluginManifest | null;
  problem: string | null;
}

interface Snapshot {
  configPath: string;
  configStamp: string;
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
  shipped: string | null;
}

function pluginDirs(references: readonly unknown[]): PluginDir[] {
  return references.flatMap((reference): PluginDir[] => {
    if (typeof reference !== 'string') return [];
    const shipped = shippedPluginName(reference);
    if (shipped !== null) return [{ reference, dir: shippedPluginDir(shipped) ?? '', shipped }];
    const expanded = reference === '~' || /^~[\\/]/.test(reference) ? join(homedir(), reference.slice(2)) : reference;
    return isAbsolute(expanded) ? [{ reference, dir: resolve(expanded), shipped: null }] : [];
  });
}

function shippedList(): string {
  const names = shippedPluginNames();
  return names.length
    ? names.map((name) => `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${name}, short name ${name}`).join('; ')
    : 'none';
}

function readDirs(dirs: readonly PluginDir[], bundled: ReadonlyMap<string, string>): ProjectPluginEntry[] {
  const taken = new Map(bundled);
  const named = new Map<string, string>();
  return dirs.map(({ reference, dir, shipped }) => {
    const rejected = (problem: string): ProjectPluginEntry => ({
      reference,
      dir,
      package: shipped === null ? reference : `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`,
      kinds: {},
      project: null,
      problem,
    });
    if (shipped !== null && (dir === '' || !existsSync(join(dir, 'package.json'))))
      return rejected(`This Stim ships no plugin named ${reference}; the plugins it ships are ${shippedList()}`);
    const earlier = shipped === null ? undefined : named.get(shipped);
    if (earlier !== undefined)
      return rejected(
        `The earlier entry ${earlier} already turns on the plugin ${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`,
      );
    if (shipped !== null) named.set(shipped, reference);
    const read = readProjectPlugin(dir, taken);
    const expected = shipped === null ? null : `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`;
    if (expected !== null && read.package !== expected)
      return rejected(
        `The plugin Stim ships as ${reference} has a package.json named ${read.package}, not ${expected}`,
      );
    if (read.project)
      taken.set(
        read.project.id,
        shipped === null ? `the plugin at ${dir}` : `the plugin ${read.package} shipped with Stim`,
      );
    return {
      reference,
      dir,
      package: read.package,
      kinds: read.kinds,
      project: read.project,
      problem: read.checks.find((check) => check.error !== null)?.error ?? null,
    };
  });
}

export function readProjectPlugins(
  references: readonly unknown[],
  bundled: ReadonlyMap<string, string>,
): ProjectPluginEntry[] {
  return readDirs(pluginDirs(references), bundled);
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- reread when config.json or a named package.json changes
export function projectPlugins(bundled: ReadonlyMap<string, string>): readonly ProjectPluginEntry[] {
  const configPath = getConfigPath();
  const configStamp = stamp(configPath);
  if (
    snapshot?.configPath === configPath &&
    snapshot.configStamp === configStamp &&
    snapshot.entries.every((entry, index) => stamp(join(entry.dir, 'package.json')) === snapshot?.manifestStamps[index])
  )
    return snapshot.entries;
  const dirs = configStamp === 'absent' ? [] : pluginDirs(configuredReferences());
  const manifestStamps = dirs.map(({ dir }) => stamp(join(dir, 'package.json')));
  const entries = readDirs(dirs, bundled);
  snapshot = { configPath, configStamp, manifestStamps, entries };
  return entries;
}

export function pluginProjectAt(
  root: string,
  bundled: ReadonlyMap<string, string>,
): (ProjectPluginEntry & { project: ProjectPluginManifest }) | null {
  for (const entry of projectPlugins(bundled)) {
    const { project } = entry;
    if (project && holdsMarkers(root, project)) return { ...entry, project };
  }
  return null;
}

export const PLUGIN_PROJECT_ID = 'plugin-project';

/**
 * `bundledApplication` names the project type of a bundled integration that recognises `root` as an application or
 * cannot read it, or returns null.
 */
// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a match serves only a declared target and yields it to a bundled integration
export function pluginProjectIntegration(
  bundled: () => ReadonlyMap<string, string>,
  bundledApplication: (root: string) => string | null,
): ProjectIntegration {
  return {
    id: PLUGIN_PROJECT_ID,
    inspect(root) {
      const plugin = pluginProjectAt(root, bundled());
      if (!plugin) return null;
      const { name, targets } = plugin.project;
      const android = targets?.android;
      const ios = targets?.ios !== undefined;
      const served = [...(ios ? (['ios'] as const) : []), ...(android ? (['android'] as const) : [])];
      const only = served.map((platform) => (platform === 'ios' ? 'iOS' : 'Android')).join(' and ');
      const problem = {
        kind: 'not-an-app' as const,
        ...(served.length
          ? {
              message: `The plugin ${plugin.package} builds the ${name} project at ${root} for ${only} only.`,
              remedy: `Run ${served.map((platform) => `stim ${platform}`).join(' or ')} to build and run it on this workspace's ${served.map((platform) => (platform === 'ios' ? 'simulator' : 'emulator')).join(' or ')}. Use ${name}'s own tools for anything else.`,
            }
          : {
              message: `The plugin ${plugin.package} recognises ${root} as a ${name} project and adds no build or run for it.`,
              remedy: `Build and run the ${name} project with ${name}'s own tools. stim worktree add, list and remove manage worktrees of this folder.`,
            }),
      };
      // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- no plugin code runs in a folder a bundled integration recognises
      const elsewhere = () => {
        const other = bundledApplication(root);
        return other === null
          ? null
          : {
              message: `The plugin ${plugin.package} does not build the ${name} project at ${root} for iOS: Stim also recognises this folder as a ${other} project, and it runs no plugin code in a folder a bundled integration serves.`,
              remedy: `Keep the ${name} project in a folder of its own, without the files of the ${other} project, and run stim ios there.`,
            };
      };
      return {
        root: 'explicit',
        application: true,
        yields: true,
        platforms: () => [...served],
        validate: (operation) =>
          (operation === 'ios' || operation === 'android') && served.includes(operation) ? null : problem,
        // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the module is imported only once the registry selected this match for this root
        ...(ios
          ? {
              ios: async () => {
                const refused = elsewhere();
                if (refused) throw Object.assign(new Error(refused.message), { code: 'STIM_NO_PROJECT', ...refused });
                const [{ loadPluginIos }, { pluginIosProject }] = await Promise.all([
                  import('./plugin-module.ts'),
                  import('./plugin-ios.ts'),
                ]);
                return pluginIosProject(root, await loadPluginIos(plugin, root));
              },
              doctor: async (operations) => {
                if (!operations?.includes('ios')) return { inspect: () => [] };
                const refused = elsewhere();
                if (refused)
                  return {
                    inspect: () => [
                      {
                        level: 'note',
                        title: `The plugin ${plugin.package} does not run here`,
                        detail: refused.message,
                        fix: null,
                      },
                    ],
                  };
                return (await import('./plugin-module.ts')).pluginIosDoctorFor(plugin, root);
              },
            }
          : {}),
        ...(android
          ? {
              android: async () =>
                (await import('./plugin-android.ts')).pluginAndroidProject(
                  root,
                  { name, package: plugin.package, dir: plugin.dir },
                  android,
                ),
            }
          : {}),
      };
    },
  };
}
