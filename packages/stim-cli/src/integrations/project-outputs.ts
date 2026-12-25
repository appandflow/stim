import type { BuildLedgerPlatform } from '@stim-cli/core/state';
import type { ProjectPluginLinkedOutputs, ProjectPluginManifest } from '../project-plugin.ts';
import { KNOWN_PLUGINS, type KnownPlugin } from './known-plugins.ts';
import { isStimInstalled, type ProjectPluginEntry } from './plugin-projects.ts';
import { configuredProjectPlugins } from './projects.ts';

/** What a project type declares about the files its builds and tools write, as plain data core reads without its code. */
export interface ProjectOutputs {
  /** The plugin's project type id, `stimPlugin.project.id`. */
  id: string;
  /** The project type's name, as messages print it. */
  name: string;
  /** The files that together mark a project root of this type. */
  markers: readonly string[];
  /** The packages one of which the root's package.json must declare, or undefined when the type names none. */
  packageDependencies: readonly string[] | undefined;
  /** The build-output folders the project owns. */
  outputs: readonly ProjectOutput[];
  /** Folders outside the project that rung 9 of the pressure ladder reports and never deletes. */
  caches: readonly ProjectCache[];
  /** The GB a cold local build writes per platform until the project has recorded builds. */
  headroomGb: Partial<Record<BuildLedgerPlatform, number>>;
  /** The package of the project plugin whose manifest declares it. */
  plugin: string;
  /** Whether it is Stim's own copy of a known plugin's data (`KNOWN_PLUGINS`), which only that package's code serves. */
  known: boolean;
}

interface ProjectOutput {
  /** The folder's name, directly under the project root. */
  dir: string;
  /** The files beside the folder that make it this type's output. */
  beside: readonly string[];
  /** Whether Stim may delete the folder whole when it is idle. */
  deletedWhole: boolean;
  /** Why warm does not copy the folder into a new worktree, or null when it does. */
  notCopied: string | null;
  /** Entries the project type writes in the folder; one present with no project beside it keeps the folder whole. */
  ownedEntries: readonly string[];
  /** Files in the folder Stim never deletes. */
  keptFiles: readonly string[];
  /** Folders in the folder Stim never enters. */
  unenteredDirs: readonly string[];
  /** Folders in the folder that are not Cargo profiles. */
  notProfiles: readonly string[];
  /** The entry in the folder holding the records `outputUse` reads, or null when it has none. */
  useRecord: string | null;
}

interface ProjectCache {
  /** The folder, relative to the home folder. */
  inHome: readonly string[];
  /** What the report calls it. */
  label: string;
  /** What the report adds before the command that clears it. */
  note: string;
}

function fromManifest(plugin: string, project: ProjectPluginManifest): ProjectOutputs {
  return {
    id: project.id,
    name: project.name,
    markers: project.markers,
    packageDependencies: project.packageDependencies,
    outputs: (project.outputs ?? []).map((output) => ({
      dir: output.dir,
      beside: output.beside,
      deletedWhole: output.deletedWhole ?? false,
      notCopied: output.notCopied ?? null,
      ownedEntries: output.ownedEntries ?? [],
      keptFiles: output.keptFiles ?? [],
      unenteredDirs: output.unenteredDirs ?? [],
      notProfiles: output.notProfiles ?? [],
      useRecord: output.useRecord ?? null,
    })),
    caches: project.caches ?? [],
    headroomGb: project.headroomGb ?? {},
    plugin,
    known: false,
  };
}

const fromKnown = (known: KnownPlugin): ProjectOutputs => ({
  ...fromManifest(known.package, {
    id: known.name,
    name: known.title,
    markers: known.markers,
    ...(known.packageDependencies && { packageDependencies: known.packageDependencies }),
    outputs: known.keepWhole,
  }),
  known: true,
});

const KNOWN_PACKAGES = new Set(KNOWN_PLUGINS.map((known) => known.package));

let read: { enabled: readonly ProjectPluginEntry[]; outputs: readonly ProjectOutputs[] } | null = null;

// @ref LLP 0023#project-plugin-manifest-data -- every known plugin's data is a floor, and the manifest of each plugin plugins turns on adds to it
/**
 * What each project type declares about its files: every known plugin's data from `KNOWN_PLUGINS`, installed or not,
 * and the manifest of each plugin `plugins` turns on, without importing any module. The result is the same array until
 * `config.json` or a named manifest changes, so a caller reads it once per pass.
 */
export function projectOutputs(): readonly ProjectOutputs[] {
  const enabled = configuredProjectPlugins();
  if (read?.enabled === enabled) return read.outputs;
  const on = enabled.flatMap(({ package: pkg, project }) => (project ? [fromManifest(pkg, project)] : []));
  read = { enabled, outputs: [...KNOWN_PLUGINS.map(fromKnown), ...on] };
  return read.outputs;
}

/** The last use a project type's own records give the parts of an output folder, or why it cannot tell. */
export type OutputUse =
  | {
      /** The newest recorded use of each Cargo profile, in ms, by its path relative to the folder. */
      lastUse: ReadonlyMap<string, number>;
      /** The kept reason when a recorded use falls inside the idle window. */
      recent: string;
    }
  | { unknown: string };

/** What a project type's own cleaner reports for an output folder. */
interface OutputCleanReport {
  status: 'ok' | 'busy' | 'refused' | 'failed';
  /** Absolute paths removed, or that a dry run would remove; for `failed`, those already removed. */
  remove: string[];
  kept: { path: string; why: string }[];
  /** The locks and leases that made it `busy`. */
  held: string[];
  error?: string;
}

/**
 * A report; `unsupported` when the cleaner cannot run, which keeps the folder; `unknown` when a clean ended without a
 * report, so what it removed is not known.
 */
export type OutputClean = OutputCleanReport | { unsupported: string } | { unknown: string };

/** The code a project type has for its output folders, with plain data in and out. */
export interface ProjectOutputMembers {
  /** Reads the project's own records of when each part of the output folder `dir` was last used. */
  outputUse(dir: string, options?: { signal?: AbortSignal }): OutputUse | Promise<OutputUse>;
  /** Asks the project's own tool to clean the output folder `dir`, or with `dryRun` to list what it would remove. */
  cleanOutput(dir: string, options: { dryRun?: boolean; signal?: AbortSignal }): Promise<OutputClean>;
  /** The checkout the project at `root` links to and its build output there; null when its module has no such member. */
  linkedOutputs(root: string, options?: { signal?: AbortSignal }): Promise<ProjectPluginLinkedOutputs | null>;
}

export interface DeclaredMembers {
  project: ProjectOutputs;
  members: ProjectOutputMembers;
  /** Whether Stim installed the plugin (`isStimInstalled`), so its cleaner judges its own records. */
  stimInstalled: boolean;
}

// @ref LLP 0023#project-plugin-output-members -- only a plugin plugins names has members, and its module loads per call
/**
 * The code members of each plugin `plugins` names whose manifest declares outputs and a module. A plugin's members
 * import its module only when called for a folder its manifest claims. An entry naming a known plugin's package has
 * members only when Stim installed it, since those members also serve Stim's own copy of the package's data.
 */
export async function projectOutputMembers(): Promise<readonly DeclaredMembers[]> {
  const enabled = configuredProjectPlugins().flatMap((entry) =>
    entry.project?.module !== undefined &&
    entry.project.outputs?.length &&
    entry.problem === null &&
    (isStimInstalled(entry) || !KNOWN_PACKAGES.has(entry.package))
      ? [{ ...entry, project: entry.project }]
      : [],
  );
  if (!enabled.length) return [];
  const { pluginOutputMembers } = await import('./plugin-module.ts');
  return enabled.map((entry) => {
    const project = fromManifest(entry.package, entry.project);
    return {
      project,
      members: pluginOutputMembers(entry, project),
      stimInstalled: isStimInstalled(entry),
    };
  });
}
