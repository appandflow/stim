import { shippedPluginName, type BuildLedgerPlatform } from '@stim-cli/core/state';
import type { ProjectPluginManifest } from '../project-plugin.ts';
import { exactOutputMembers } from './exact-output-members.ts';
import { exactOutputs } from './exact-outputs.ts';
import { shippedProjectPlugins, type ProjectPluginEntry } from './plugin-projects.ts';
import { bundledProjectIds, configuredProjectPlugins } from './projects.ts';

/** What a project type declares about the files its builds and tools write, as plain data core reads without its code. */
export interface ProjectOutputs {
  /** The project integration id it belongs to, as the project registry selects it. */
  id: string;
  /** The project type's name, as messages print it. */
  name: string;
  /** The files that together mark a project root of this type. */
  markers: readonly string[];
  /** The build-output folders the project owns. */
  outputs: readonly ProjectOutput[];
  /** Folders outside the project that the last rung of the pressure ladder reports and never deletes. */
  caches: readonly ProjectCache[];
  /** What `stim status` prints in parentheses after an app of this type. */
  statusLabel: string;
  /** The GB a cold local build writes per platform until the project has recorded builds. */
  headroomGb: Partial<Record<BuildLedgerPlatform, number>>;
  /** The package of the project plugin whose manifest declares it; absent for a project type Stim bundles. */
  plugin?: string;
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
  /** What the report adds after the command that clears it. */
  note: string;
}

const DECLARED_MEMBERS: readonly DeclaredMembers[] = [{ project: exactOutputs, members: exactOutputMembers }];

const BUILT_IN: readonly ProjectOutputs[] = DECLARED_MEMBERS.map(({ project }) => project);

function fromManifest(plugin: string, project: ProjectPluginManifest): ProjectOutputs {
  return {
    id: project.id,
    name: project.name,
    markers: project.markers,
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
    statusLabel: project.id,
    headroomGb: project.headroomGb ?? {},
    plugin,
  };
}

let read: { enabled: readonly ProjectPluginEntry[]; outputs: readonly ProjectOutputs[] } | null = null;

// @ref LLP 0023#project-plugin-manifest-data -- built-in data, every shipped manifest named or not, and the plugin directories plugins names
/**
 * What each project type declares about its files: the types Stim bundles, every plugin Stim ships whether `plugins`
 * names it or not, and each plugin directory `plugins` names, read from manifests without importing any module. The
 * result is the same array until `config.json` or a named manifest changes, so a caller reads it once per pass.
 */
export function projectOutputs(): readonly ProjectOutputs[] {
  const bundled = bundledProjectIds();
  const enabled = configuredProjectPlugins();
  if (read?.enabled === enabled) return read.outputs;
  const directories = enabled.flatMap(({ reference, package: pkg, project }) =>
    project && shippedPluginName(reference) === null ? [fromManifest(pkg, project)] : [],
  );
  const shipped = shippedProjectPlugins(bundled).map(({ package: pkg, project }) => fromManifest(pkg, project));
  read = { enabled, outputs: [...BUILT_IN, ...shipped, ...directories] };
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
}

export interface DeclaredMembers {
  project: ProjectOutputs;
  members: ProjectOutputMembers;
}

// @ref LLP 0023#project-plugin-output-members -- only a plugin plugins names has members, and its module loads per call
/**
 * The code members of each project type that declares outputs: the types Stim bundles, and each plugin `plugins` names
 * whose manifest declares outputs and a module. A plugin's members import its module only when called for a folder its
 * manifest claims.
 */
export async function projectOutputMembers(): Promise<readonly DeclaredMembers[]> {
  const enabled = configuredProjectPlugins().flatMap((entry) =>
    entry.project?.module !== undefined && entry.project.outputs?.length && entry.problem === null
      ? [{ ...entry, project: entry.project }]
      : [],
  );
  if (!enabled.length) return DECLARED_MEMBERS;
  const { pluginOutputMembers } = await import('./plugin-module.ts');
  return [
    ...DECLARED_MEMBERS,
    ...enabled.map((entry) => {
      const project = fromManifest(entry.package, entry.project);
      return { project, members: pluginOutputMembers(entry, project) };
    }),
  ];
}
