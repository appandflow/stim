import { cleanupRestsFile, readCleanupRests, type CleanupRest } from '@stim-cli/core/state';
import { writeCacheFile } from './cache-file.ts';

/** Records that cleaning `target` failed or freed nothing, or with `mark` undefined that it freed something. */
export function recordCleanupRest(target: string, mark: CleanupRest['mark'] | undefined): void {
  const { [target]: before, ...rests } = readCleanupRests();
  if (mark === undefined && !before) return;
  writeCacheFile(cleanupRestsFile(), mark === undefined ? rests : { ...rests, [target]: { at: Date.now(), mark } });
}
