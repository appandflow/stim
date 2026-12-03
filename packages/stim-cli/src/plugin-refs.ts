import { AGENT_DRIVER_API_VERSION } from '@stim-cli/agent-driver/driver';
import { CACHE_PROVIDER_API_VERSION } from '@stim-cli/cache';
import { kindError, projectPlugin } from '@stim-cli/core/plugin-loader';
import { isJsonObject, pluginInstalls, settingDefinition, type PluginKind } from '@stim-cli/core/state';
import { TRANSPORT_API_VERSION } from '@stim-cli/transport';
import type { Finding } from './diagnostics/doctor.ts';
import { BUILTIN_PLUGINS, BUILTIN_PREFIX } from './plugin-builtins.ts';
import { PROJECT_API_VERSION } from './project-plugin.ts';
import { resolveCacheProviderConfig, type ProjectSettingsContext } from './workspace/settings.ts';
import { settingEntry, type SettingsContext } from './workspace/settings-payload.ts';

/** The kind integers this Stim speaks. */
export const PLUGIN_API: Readonly<Record<PluginKind, number>> = {
  'cache-provider': CACHE_PROVIDER_API_VERSION,
  transport: TRANSPORT_API_VERSION,
  'agent-driver': AGENT_DRIVER_API_VERSION,
  project: PROJECT_API_VERSION,
};

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]?.trim() || 'unknown error';
}

/** The manifest's `stimPlugin.kinds`, read from disk without importing the module. */
export async function manifestKinds(reference: string, baseDir: string): Promise<Record<string, unknown>> {
  const manifest = await projectPlugin(reference, baseDir).manifest();
  const plugin = isJsonObject(manifest) ? manifest.stimPlugin : null;
  const kinds = isJsonObject(plugin) ? plugin.kinds : null;
  return isJsonObject(kinds) ? kinds : {};
}

/** Why `reference`, resolved from `baseDir`, is not a `kind` plugin this Stim accepts; null when it is. */
export async function pluginRefProblem(reference: string, baseDir: string, kind: PluginKind): Promise<string | null> {
  try {
    return await kindError(projectPlugin(reference, baseDir), reference, kind, PLUGIN_API[kind]);
  } catch (error) {
    return `${reference} does not resolve from ${baseDir}: ${reason(error)}`;
  }
}

export interface PluginEntry {
  /** `builtin:<name>`, or the reference a setting names. */
  name: string;
  /** `project` for a reference a project setting names, `machine` for one a machine setting names. */
  source: 'builtin' | 'project' | 'machine';
  kinds: Record<string, unknown>;
  /** The settings that select it. */
  selectedBy: string[];
  /** Whether this Stim can load it for its kind. */
  accepted: boolean;
  reason?: string;
  /** The directory a project reference resolves from. */
  baseDir?: string;
  /** For a `plugins` entry: the package and version it resolved to, from its manifest. */
  package?: string;
  version?: string;
  /** For a `plugins` entry: a plugin directory, a `stim plugin add` install, or the copy shipped in `stim`. */
  install?: 'directory' | 'npm' | 'shipped';
  /** For an install: its folder. */
  installDir?: string;
}

/** The plugin `cache.provider` names for a project, or null when it names none. */
async function cacheProviderEntry(context: ProjectSettingsContext): Promise<PluginEntry | null> {
  const provider = resolveCacheProviderConfig(context);
  if (!provider) return null;
  const problem = await pluginRefProblem(provider.provider, provider.baseDir, 'cache-provider');
  let kinds: Record<string, unknown> = {};
  try {
    kinds = await manifestKinds(provider.provider, provider.baseDir);
  } catch {}
  return {
    name: provider.provider,
    source: 'project',
    kinds,
    selectedBy: ['cache.provider'],
    accepted: problem === null,
    ...(problem === null ? {} : { reason: problem }),
    baseDir: provider.baseDir,
  };
}

async function machinePluginEntries(): Promise<PluginEntry[]> {
  const { configuredProjectPlugins } = await import('./integrations/projects.ts');
  const { PLUGINS_SETTING } = await import('./integrations/plugin-projects.ts');
  return configuredProjectPlugins().map(({ reference, kinds, problem, source, package: pkg, version, install }) => {
    const entry: PluginEntry = {
      name: reference,
      source: 'machine',
      kinds,
      selectedBy: [PLUGINS_SETTING],
      accepted: problem === null,
      package: pkg,
      install: source,
    };
    if (problem !== null) entry.reason = problem;
    if (version) entry.version = version;
    if (install) entry.installDir = install.dir;
    return entry;
  });
}

/** The bundled plugins and the plugins the settings name, read from manifests only. */
export async function listPlugins(context: SettingsContext): Promise<PluginEntry[]> {
  const driverSetting = settingDefinition('hosting.agentDriver');
  const driver = driverSetting ? settingEntry(context, driverSetting).value : undefined;
  const entries: PluginEntry[] = Object.entries(BUILTIN_PLUGINS).map(([name, { kind }]) => ({
    name: `${BUILTIN_PREFIX}${name}`,
    source: 'builtin',
    kinds: { [kind]: PLUGIN_API[kind] },
    selectedBy: kind === 'agent-driver' && driver === name ? ['hosting.agentDriver'] : [],
    accepted: true,
  }));
  const provider = context.projectPath
    ? await cacheProviderEntry({ ...context, projectPath: context.projectPath })
    : null;
  if (provider) entries.push(provider);
  entries.push(...(await machinePluginEntries()));
  return entries;
}

function pluginRefFix(plugin: PluginEntry): string {
  const list = `stim settings set ${plugin.selectedBy[0]} <json array> --scope machine`;
  if (plugin.source !== 'machine')
    return `Install ${plugin.name} in the project, or set ${plugin.selectedBy[0]} to a module whose package.json declares stimPlugin.kinds; \`stim plugin list\` shows what Stim accepts`;
  if (plugin.install === 'npm')
    return `Run stim plugin add with the package the detail names, or the plugin's full npm package name when it names none, stim engine update when the plugin speaks a newer kind integer than this Stim, or take the entry out with stim plugin remove ${plugin.name}`;
  if (plugin.install === 'shipped')
    return `Fix what the detail names, or take this ${plugin.name} entry out of the list with \`${list}\`; \`stim plugin list\` shows what Stim accepts`;
  return `Correct ${plugin.name}'s package.json, or take it out of the list with \`${list}\`; \`stim plugin list\` shows what Stim accepts`;
}

/** Doctor's findings for plugin references this Stim cannot load, and for installs no `plugins` entry names. */
export async function pluginRefFindings(context: ProjectSettingsContext): Promise<Finding[]> {
  const provider = await cacheProviderEntry(context);
  const machine = await machinePluginEntries();
  const refused: Finding[] = [provider ?? [], machine]
    .flat()
    .filter((plugin) => !plugin.accepted)
    .map((plugin) => ({
      code: 'plugin-ref',
      level: 'cost',
      title: `${plugin.selectedBy.join(', ')} names ${plugin.name}, which this Stim cannot load`,
      detail: `${plugin.reason}. Commands that use it go on without it.`,
      fix: pluginRefFix(plugin),
    }));
  const used = new Set(machine.flatMap(({ installDir }) => (installDir ? [installDir] : [])));
  // @ref LLP 0023#plugins-installed-from-npm -- an install no entry names is reported, never removed by doctor
  const unused: Finding[] = pluginInstalls()
    .filter(({ dir }) => !used.has(dir))
    .map(({ package: pkg, version, dir }) => ({
      code: 'plugin-install',
      level: 'cost',
      title: `${pkg}@${version} is installed, and no plugins entry names it`,
      detail: `${dir} holds it. Stim loads only the version an entry names, so this one is never used.`,
      fix: `Remove it with stim plugin remove ${pkg}@${version}, or turn it on with stim plugin add ${pkg}@${version}`,
    }));
  return [...refused, ...unused];
}
