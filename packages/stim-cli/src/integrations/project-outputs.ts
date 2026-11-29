import type { BuildLedgerPlatform } from '@stim-cli/core/state';
import { exactOutputs } from './exact-outputs.ts';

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
}

interface ProjectCache {
  /** The folder, relative to the home folder. */
  inHome: readonly string[];
  /** What the report calls it. */
  label: string;
  /** What the report adds after the command that clears it. */
  note: string;
}

export const PROJECT_OUTPUTS: readonly ProjectOutputs[] = [exactOutputs];
