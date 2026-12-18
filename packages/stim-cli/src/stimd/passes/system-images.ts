import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isScopedHome, type StimContext } from '@stim-cli/core';
import type { MaintenanceAction, PressureLevel } from '@stim-cli/core/state';
import { collectAndroidInventory, type GcInventory } from '../../commands/gc/inventory.ts';
import { androidHome, androidToolPath } from '../../devices/android.ts';
import { runtimeStalenessDays } from '../../policy/staleness.ts';
import { loadConfig } from '../../workspace/config.ts';
import { readRunningProcessesAsync } from '../../workspace/running-from.ts';
import type { ActionOutcome } from './act.ts';
import type { MaintenancePlan } from './plan.ts';
import { resolveMaintenanceSettings } from './settings.ts';
import {
  cleanToolCache,
  machineCleanupRefusal,
  planToolCaches,
  reportedBytes,
  type ToolCache,
  type ToolCachePlan,
} from './unowned.ts';

const DAY_MS = 86_400_000;

/** Newest filesystem timestamp (`birthtime`/`mtime`) of an Android system image directory or its SDK metadata files. */
function systemImageAgeAt(directory: string): number | null {
  let newest: number | null = null;
  for (const path of [directory, join(directory, 'package.xml'), join(directory, 'source.properties')]) {
    try {
      const info = statSync(path);
      const at = Math.max(info.birthtimeMs > 0 ? info.birthtimeMs : 0, info.mtimeMs);
      if (Number.isFinite(at) && at > 0 && (newest === null || at > newest)) newest = at;
    } catch {}
  }
  return newest;
}

/**
 * Plans for the installed Android system images no AVD uses, filtered by the pressure-scaled staleness window
 * (normal >= 14d, high 3d, critical 1d): each removed with the SDK's own `sdkmanager --uninstall`, or by deleting its
 * package directory when the SDK has no sdkmanager, while no emulator, avdmanager or sdkmanager runs. Every image is
 * kept when the inventory could not read everything, since an AVD it missed may use one.
 */
export async function surveySystemImages(
  inventory: GcInventory,
  operation?: StimContext,
  {
    level = 'critical',
    now = Date.now(),
    olderThanDays,
  }: {
    level?: PressureLevel;
    now?: number;
    olderThanDays?: number;
  } = {},
): Promise<ToolCachePlan[]> {
  // @ref LLP 0003#system-images-no-avd-uses -- pressure-scaled staleness, never while an AVD could not be read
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
  const resolvedOlderThanDays = olderThanDays ?? resolveMaintenanceSettings(loadConfig(), env).olderThanDays;
  const minDays = runtimeStalenessDays(level, resolvedOlderThanDays);
  if (minDays === null)
    return caches.map((cache) => ({
      cache,
      bytes: sizes.get(cache) ?? null,
      kept: 'maintenance.olderThanDays is 0',
    }));
  const cutoff = now - minDays * DAY_MS;
  const ageWindow = `${minDays} ${minDays === 1 ? 'day' : 'days'}`;
  const eligible: ToolCache[] = [];
  const keptByAge: ToolCachePlan[] = [];
  for (const cache of caches) {
    const dir = cache.paths[0] ?? '';
    const ageAt = systemImageAgeAt(dir);
    if (ageAt !== null && !(ageAt < cutoff)) {
      keptByAge.push({
        cache,
        bytes: sizes.get(cache) ?? null,
        kept: `modified at ${new Date(ageAt).toISOString()}, within ${ageWindow}`,
      });
    } else if (ageAt === null && level === 'normal') {
      keptByAge.push({
        cache,
        bytes: sizes.get(cache) ?? null,
        kept: 'its age is unknown',
      });
    } else {
      eligible.push(cache);
    }
  }
  if (!eligible.length) return keptByAge;
  const running = await readRunningProcessesAsync(operation?.signal);
  const planned = planToolCaches(
    eligible,
    running ? running.commands.filter(({ pid }) => pid !== process.pid).map(({ line }) => line) : null,
    sizes,
  );
  const byCache = new Map<ToolCache, ToolCachePlan>();
  for (const plan of [...keptByAge, ...planned]) byCache.set(plan.cache, plan);
  return caches.flatMap((cache) => {
    const plan = byCache.get(cache);
    return plan ? [plan] : [];
  });
}

function packageFromLabel(label: string): string {
  const match = /^Android system image ([^,]+),/.exec(label);
  return match?.[1] ?? label;
}

/** Normal age-sweep plan for unused Android system images (unused by any AVD and older than 14 days). */
export async function planSystemImages(
  operation?: StimContext,
  { level = 'normal', now = Date.now() }: { level?: PressureLevel; now?: number } = {},
): Promise<MaintenancePlan> {
  const env = operation?.env ?? process.env;
  if (isScopedHome(env)) return { actions: [], skips: [], blocked: [] };
  const inventory = collectAndroidInventory(loadConfig(), env);
  if (!inventory.systemImages.some((image) => image.avdCount === 0)) return { actions: [], skips: [], blocked: [] };
  const plans = await surveySystemImages(inventory, operation, { level, now });
  const actions: MaintenanceAction[] = [];
  const skips: MaintenancePlan['skips'] = [];
  for (const plan of plans) {
    const pkg = packageFromLabel(plan.cache.label);
    if (plan.kept) {
      skips.push({ target: plan.cache.label, reason: plan.kept });
      continue;
    }
    actions.push({
      kind: 'would-delete-system-image',
      target: pkg,
      dir: plan.cache.paths[0],
      bytes: plan.bytes ?? 0,
      reason: plan.cache.label,
      ...(level === 'critical' ? { level: 3 } : level === 'high' ? { level: 2 } : {}),
    });
  }
  return { actions, skips, blocked: [] };
}

/** Deletes one unused Android system image after re-checking inventory, age and running processes. */
export async function deleteSystemImageAction(
  action: MaintenanceAction,
  operation?: StimContext,
): Promise<ActionOutcome> {
  const env = operation?.env ?? process.env;
  const refusal = machineCleanupRefusal(env, action.dir ? [action.dir] : undefined);
  if (refusal) return { status: 'kept', bytes: 0, detail: refusal };
  const level: PressureLevel = action.level === 3 ? 'critical' : action.level === 2 ? 'high' : 'normal';
  const inventory = collectAndroidInventory(loadConfig(), env);
  const plans = await surveySystemImages(inventory, operation, { level });
  const plan = plans.find((entry) => packageFromLabel(entry.cache.label) === action.target);
  if (!plan) return { status: 'kept', bytes: 0, detail: 'it is no longer an unused Android system image' };
  const result = await cleanToolCache(plan, true, operation);
  const freed =
    result.before !== null && result.after !== null ? Math.max(0, result.before - result.after) : (result.before ?? 0);
  if (result.outcome === 'done') return { status: 'done', bytes: freed, detail: result.detail };
  if (result.outcome === 'failed') return { status: 'failed', bytes: 0, detail: result.detail };
  return { status: 'kept', bytes: 0, detail: result.detail };
}
