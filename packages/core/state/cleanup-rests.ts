import { isJsonObject, readJsonObject } from './json-file.ts';
import { cleanupRestsFile, runtimeSurvivorsFile } from './paths.ts';

const REST_MS = 24 * 3_600_000;

/** A cleanup that failed or freed nothing: when, and the size or file times its target had after it. */
export interface CleanupRest {
  at: number;
  mark: number | string | null;
}

// @ref LLP 0001#a-cleanup-that-freed-nothing-rests-for-a-day -- in a file, since the stim-daemon replaces its passes thread
/** The cleanups of the last 24 hours that failed or freed nothing, by target. Empty when the file cannot be read. */
export function readCleanupRests(): Record<string, CleanupRest> {
  const now = Date.now();
  const rests: Record<string, CleanupRest> = {};
  for (const [target, rest] of Object.entries(readJsonObject(cleanupRestsFile()) ?? {})) {
    if (!isJsonObject(rest) || typeof rest.at !== 'number' || rest.at > now || now - rest.at >= REST_MS) continue;
    const { at, mark } = rest;
    if (mark === null || typeof mark === 'number' || typeof mark === 'string') rests[target] = { at, mark };
  }
  return rests;
}

/** The simulator runtime asset folders macOS kept after a delete, by name, each with the OS release that kept it. */
export function readRuntimeSurvivors(): Record<string, unknown> {
  return readJsonObject(runtimeSurvivorsFile()) ?? {};
}
