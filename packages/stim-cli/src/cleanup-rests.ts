import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gcLogDir } from '@stim-cli/core/state';
import { writeCacheFile } from './cache-file.ts';

const REST_MS = 24 * 3_600_000;

/** A cleanup that failed or freed nothing: when, and the size or file times its target had after it. */
export interface CleanupRest {
  at: number;
  mark: number | string | null;
}

const restsFile = (): string => join(gcLogDir(), 'cleanup-rests.json');

// @ref LLP 0001#a-cleanup-that-freed-nothing-rests-for-a-day -- in a file, since the stim-daemon replaces its passes thread
/** The cleanups of the last 24 hours that failed or freed nothing, by target. Empty when the file cannot be read. */
export function readCleanupRests(): Record<string, CleanupRest> {
  let saved: Record<string, CleanupRest>;
  try {
    saved = JSON.parse(readFileSync(restsFile(), 'utf8'));
  } catch {
    return {};
  }
  const now = Date.now();
  return Object.fromEntries(Object.entries(saved).filter(([, rest]) => now - rest.at < REST_MS && rest.at <= now));
}

/** Records that cleaning `target` failed or freed nothing, or with `mark` undefined that it freed something. */
export function recordCleanupRest(target: string, mark: CleanupRest['mark'] | undefined): void {
  const { [target]: before, ...rests } = readCleanupRests();
  if (mark === undefined && !before) return;
  writeCacheFile(restsFile(), mark === undefined ? rests : { ...rests, [target]: { at: Date.now(), mark } });
}
