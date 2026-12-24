import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import {
  checkStorage,
  ifStorage,
  readJsonObject,
  removedOutputRecord,
  storageConfigured,
  storedOutputsRoot,
  workspaceMetadataFile,
} from '@stim-cli/core/state';
import { workspaceDir, workspaceName } from './paths.ts';

export const STORED_OUTPUT_KEPT =
  'its build output stays in the storage directory, which cannot be used now; a later `stim gc` deletes it';

/**
 * The workspace directory of `root` and, while the storage directory can be used, the folder of its build output there.
 * `stored` is `storedOutputsRoot()` a caller resolved once for many workspaces, null while it cannot be used.
 */
export function workspaceFolders(
  root: string,
  stored: string | null = ifStorage(storedOutputsRoot),
): [string, ...string[]] {
  return [workspaceDir(root), ...(stored === null ? [] : [join(stored, workspaceName(root))])];
}

/**
 * Deletes the build output a workspace that is being removed has in the storage directory. Returns false when the
 * directory cannot be used: a record in the Stim home then lets a later `stim gc` delete that output.
 */
// @ref LLP 0041#build-output-per-workspace -- only a removal that was written down deletes stored output later
export async function removeStoredOutput(root: string): Promise<boolean> {
  if (!storageConfigured()) return true;
  try {
    const [, stored] = (await checkStorage({ fresh: true })) ? [] : workspaceFolders(root);
    if (stored !== undefined) {
      await rm(stored, { recursive: true, force: true });
      return true;
    }
  } catch {}
  const record = removedOutputRecord(root);
  mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
  writeFileSync(record, `${JSON.stringify({ version: 1, projectRoot: root })}\n`);
  return false;
}

/**
 * The stored output of workspaces that were removed while the storage directory could not be used. None while the
 * workspaces folder of the Stim home cannot be read: whether a workspace is there again is then unknown.
 */
export function removedStoredOutputs(): { dir: string; projectRoot: string }[] {
  const stored = ifStorage(storedOutputsRoot);
  if (stored === null) return [];
  let names: string[];
  try {
    readdirSync(dirname(workspaceDir('/')));
    names = readdirSync(dirname(removedOutputRecord('/'))).toSorted();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const projectRoot = readJsonObject(join(dirname(removedOutputRecord('/')), name))?.projectRoot;
    if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) return [];
    const dir = join(stored, workspaceName(projectRoot));
    const removed = name === `${workspaceName(projectRoot)}.json` && !existsSync(workspaceMetadataFile(projectRoot));
    return removed && existsSync(dir) ? [{ dir, projectRoot }] : [];
  });
}
