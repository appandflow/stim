import { isAbsolute } from 'node:path';
import { describeDereferenced } from '../../devices/reclaim.ts';
import { isAbsentPath, isAbsentPathBounded, isOnMountedVolume, volumeRootFor } from '../../fs-util.ts';
import type { ProjectRecord } from '../../workspace/config.ts';
import type { GcSkip } from './types.ts';

function classifyEntry(
  path: string,
  project: ProjectRecord,
  absent: boolean,
  mountedVolumes: string[],
  out: { deadProjects: string[]; invalidProjects: string[]; skipped: GcSkip[] },
): void {
  if (!isAbsolute(path)) {
    const claimed = describeDereferenced(project);
    if (claimed.length) {
      out.skipped.push({
        dir: path,
        reason:
          `not an absolute path, so this record is invalid; kept because it still claims ${claimed.join(' and ')}; ` +
          'gc removes it once that claim is gone, or drop the entry from the config file by hand',
      });
    } else {
      out.invalidProjects.push(path);
    }
    return;
  }
  if (!absent) return;
  if (!isOnMountedVolume(path, mountedVolumes)) {
    const volume = volumeRootFor(path);
    out.skipped.push({ dir: path, reason: `volume ${volume} is not mounted` });
  } else {
    out.deadProjects.push(path);
  }
}

export function classifyProjectEntries(
  projects: Readonly<Record<string, ProjectRecord>>,
  mountedVolumes: string[],
): { deadProjects: string[]; invalidProjects: string[]; skipped: GcSkip[] } {
  const out: { deadProjects: string[]; invalidProjects: string[]; skipped: GcSkip[] } = {
    deadProjects: [],
    invalidProjects: [],
    skipped: [],
  };
  for (const [path, project] of Object.entries(projects)) {
    classifyEntry(path, project, isAbsolute(path) && isAbsentPath(path), mountedVolumes, out);
  }
  return out;
}

export async function classifyProjectEntriesAsync(
  projects: Readonly<Record<string, ProjectRecord>>,
  mountedVolumes: string[],
  signal?: AbortSignal,
): Promise<{ deadProjects: string[]; invalidProjects: string[]; skipped: GcSkip[] }> {
  const out: { deadProjects: string[]; invalidProjects: string[]; skipped: GcSkip[] } = {
    deadProjects: [],
    invalidProjects: [],
    skipped: [],
  };
  for (const [path, project] of Object.entries(projects)) {
    signal?.throwIfAborted();
    classifyEntry(path, project, isAbsolute(path) && (await isAbsentPathBounded(path, signal)), mountedVolumes, out);
  }
  return out;
}
