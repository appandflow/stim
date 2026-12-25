import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configDir } from '@stim-cli/core';
import { readJsonObject } from '@stim-cli/core/state';
import { writeCacheFile } from '../../cache-file.ts';
import { formatBytes } from '../../fs-util.ts';
import { runtimeAssetDir, type SimRuntimeRecord } from './inventory.ts';

const ASSET_REMOVAL_MS = 10_000;
const ASSET_POLL_MS = 500;

const survivorsFile = () => join(configDir(), 'gc', 'runtime-survivors.json');
const survivorKey = (runtime: SimRuntimeRecord) => `${runtime.runtimeIdentifier}.${runtime.build}`;

/** Whether an earlier delete of `runtime` left its files on disk, or simctl could not register it for one. */
export function runtimeSurvived(runtime: SimRuntimeRecord): boolean {
  return Object.hasOwn(readJsonObject(survivorsFile()) ?? {}, survivorKey(runtime));
}

export function recordRuntimeSurvivor(runtime: SimRuntimeRecord): void {
  writeCacheFile(survivorsFile(), {
    ...readJsonObject(survivorsFile()),
    [survivorKey(runtime)]: new Date().toISOString(),
  });
}

// @ref LLP 0002#runtimes-the-one-exception-to-ownership -- simctl can delete a runtime whose asset macOS keeps
/** What deleting `runtime` with simctl freed: nothing, and a recorded survivor, when macOS keeps its asset folder. */
export async function deletedRuntime(
  runtime: SimRuntimeRecord,
  label: string,
  signal?: AbortSignal,
): Promise<{ bytes: number | null; detail: string }> {
  const deadline = Date.now() + ASSET_REMOVAL_MS;
  while (runtimeAssetDir(runtime.build)) {
    if (Date.now() >= deadline) {
      recordRuntimeSurvivor(runtime);
      const size = runtime.sizeBytes === null ? 'its files' : `its files (${formatBytes(runtime.sizeBytes)})`;
      return {
        bytes: 0,
        detail: `deleted ${label}, but macOS kept ${size}, which Stim cannot remove; look in Xcode Settings > Components`,
      };
    }
    await delay(ASSET_POLL_MS, undefined, { signal });
  }
  return { bytes: runtime.sizeBytes, detail: `deleted ${label}` };
}
