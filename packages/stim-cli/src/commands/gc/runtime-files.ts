import { existsSync } from 'node:fs';
import { release } from 'node:os';
import { basename } from 'node:path';
import { readRuntimeSurvivors, runtimeSurvivorsFile } from '@stim-cli/core/state';
import { writeCacheFile } from '../../cache-file.ts';
import { formatBytes } from '../../fs-util.ts';
import { runtimeAssets, type RuntimeAsset, type SimRuntimeRecord } from './inventory.ts';

const ASSET_REMOVAL_MS = 10_000;
const ASSET_POLL_MS = 500;

export const assetSize = ({ bytes }: RuntimeAsset): string => (bytes === null ? 'size unknown' : formatBytes(bytes));

/** Whether this macOS release kept `asset` after simctl deleted its runtime. */
export const runtimeSurvived = (asset: RuntimeAsset): boolean =>
  readRuntimeSurvivors()[basename(asset.dir)] === release();

// @ref LLP 0002#runtimes-the-one-exception-to-ownership -- simctl can delete a runtime whose asset folder macOS keeps
/** Runs `remove`, the simctl delete of `runtime`, and says what it freed: nothing while macOS keeps the asset folder. */
export async function deleteRuntimeFiles(
  runtime: SimRuntimeRecord,
  label: string,
  remove: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<{ bytes: number | null; detail: string }> {
  const asset = runtimeAssets().find(({ build }) => build === runtime.build);
  await remove();
  const freed = { bytes: runtime.sizeBytes, detail: `deleted ${label}` };
  if (!asset) return freed;
  const deadline = Date.now() + ASSET_REMOVAL_MS;
  while (existsSync(asset.dir)) {
    if (Date.now() >= deadline) {
      writeCacheFile(runtimeSurvivorsFile(), { ...readRuntimeSurvivors(), [basename(asset.dir)]: release() });
      return {
        bytes: 0,
        detail: `deleted ${label}, but macOS keeps its files (${assetSize(asset)}) and Stim cannot remove them`,
      };
    }
    await new Promise((wake) => setTimeout(wake, ASSET_POLL_MS));
    signal?.throwIfAborted();
  }
  return freed;
}
