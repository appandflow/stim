import { isAbsolute } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import type { GcInventory } from '../../commands/gc/inventory.ts';
import { androidHome, androidToolPath } from '../../devices/android.ts';
import { readRunningProcessesAsync } from '../../workspace/running-from.ts';
import { planToolCaches, reportedBytes, type ToolCache, type ToolCachePlan } from './unowned.ts';

/**
 * Rung 9's plans for the installed Android system images no AVD uses: each removed with the SDK's own
 * `sdkmanager --uninstall`, or by deleting its package directory when the SDK has no sdkmanager, while no emulator,
 * avdmanager or sdkmanager runs. Every image is kept when the inventory could not read everything, since an AVD it
 * missed may use one.
 */
export async function surveySystemImages(inventory: GcInventory, operation?: StimContext): Promise<ToolCachePlan[]> {
  // @ref LLP 0003#system-images-no-avd-uses -- only at critical, never while an AVD could not be read
  const env = operation?.env ?? process.env;
  const unused = inventory.systemImages.filter((image) => image.avdCount === 0);
  if (!unused.length) return [];
  const sdkmanager = androidToolPath('sdkmanager', process.platform, env);
  const caches = unused.map((image): ToolCache => ({
    tool: 'emulator, avdmanager or sdkmanager',
    label: `Android system image ${image.package}, used by no AVD`,
    paths: [image.directory],
    command: isAbsolute(sdkmanager)
      ? [sdkmanager, `--sdk_root=${androidHome(env)}`, '--uninstall', image.package]
      : null,
    running: /qemu-system-|(^|[\s/])(emulator|sdkmanager|avdmanager)(\s|$)|SdkManagerCli|AvdManagerCli/,
  }));
  const sizes = new Map<ToolCache, number | null>();
  for (const cache of caches) sizes.set(cache, await reportedBytes(cache.paths[0] ?? '', operation?.signal));
  const unread = [
    ...inventory.notices,
    ...inventory.devices
      .filter((device) => device.kind === 'android' && device.runtime === null)
      .map((device) => `the system image of AVD ${device.name} is unknown`),
  ];
  if (unread.length)
    return caches.map((cache) => ({
      cache,
      bytes: sizes.get(cache) ?? null,
      kept: `not every AVD could be read, so an image may still be used: ${unread.join('; ')}`,
    }));
  const running = await readRunningProcessesAsync(operation?.signal);
  return planToolCaches(
    caches,
    running ? running.commands.filter(({ pid }) => pid !== process.pid).map(({ line }) => line) : null,
    sizes,
  );
}
