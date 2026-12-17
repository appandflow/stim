import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import type { Config } from '@stim-cli/core/state';
import { avdUserDataPaths, ownedAvdDirectory, resolveOwnedAvdSerialAsync } from '../devices/android.ts';
import { isStimOwnedAvd } from '../devices/device-ownership.ts';
import { projectDeviceSlots } from '../devices/device-slots.ts';
import { teardownOwnedAvd } from '../devices/teardown.ts';
import { withIdleWorkspace } from '../workspace/in-use.ts';

const SERIAL_TIMEOUT_MS = 15_000;

/** An owned AVD of a registered workspace, not booted for a while, with the user data a wipe removes. */
export interface IdleAvd {
  project: string;
  slot: string;
  avdName: string;
  record: object;
  directory: string;
  lastBootAt: number;
  paths: string[];
}

function modifiedMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The owned workspace AVDs not booted for `olderThanMs` and not in `booted`, oldest boot first, that still hold user data.
 * The Android Emulator rewrites `hardware-qemu.ini` each time it boots the AVD.
 */
export function idleOwnedAvds(
  config: Config,
  olderThanMs: number,
  booted: ReadonlySet<string>,
  now: number = Date.now(),
): IdleAvd[] {
  const found: IdleAvd[] = [];
  for (const [project, record] of Object.entries(config.projects)) {
    let slots: ReturnType<typeof projectDeviceSlots>;
    try {
      slots = projectDeviceSlots(record);
    } catch {
      continue;
    }
    for (const { slot, platforms } of slots) {
      const android = platforms.android;
      if (!android?.owned || !android.avdName || booted.has(android.avdName) || !isStimOwnedAvd(android.avdName))
        continue;
      const directory = ownedAvdDirectory(android.avdName);
      const lastBootAt = directory ? modifiedMs(join(directory, 'hardware-qemu.ini')) : null;
      if (!directory || lastBootAt === null || now - lastBootAt < olderThanMs) continue;
      const paths = avdUserDataPaths(directory);
      if (paths.length)
        found.push({ project, slot, avdName: android.avdName, record: android, directory, lastBootAt, paths });
    }
  }
  return found.toSorted((a, b) => a.lastBootAt - b.lastBootAt);
}

/**
 * Wipes the user data of an idle AVD through centralized teardown, under its workspace's native-run lock, and only
 * while its emulator does not run. Its definition stays, so the next `stim android` cold boots it.
 */
export async function wipeIdleAvd(
  avd: IdleAvd,
  operation?: StimContext,
): Promise<{ status: 'done' | 'kept' | 'failed'; detail: string }> {
  const run = await withIdleWorkspace(
    avd.project,
    async (): Promise<{ status: 'done' | 'kept' | 'failed'; detail: string }> => {
      let serial: string | undefined;
      try {
        serial = (
          await resolveOwnedAvdSerialAsync(avd.avdName, {
            timeoutMs: SERIAL_TIMEOUT_MS,
            operation,
            signal: operation?.signal,
          })
        ).serial;
      } catch (error) {
        if (isClaimUnavailable(error)) throw error;
        operation?.signal.throwIfAborted();
        return {
          status: 'kept',
          detail: `its emulator cannot be shown stopped: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (serial) return { status: 'kept', detail: `its emulator runs as ${serial}` };
      const result = await teardownOwnedAvd(avd.avdName, {
        wipe: true,
        owner: { projectPath: avd.project, slot: avd.slot, expectedRecord: avd.record },
        workspace: avd.project,
        operation,
      });
      if (result.status === 'torn-down')
        return { status: 'done', detail: 'wiped its user data; the next stim android cold boots it' };
      return {
        status: result.status === 'failed' ? 'failed' : 'kept',
        detail: result.reason ?? result.status,
      };
    },
    { purpose: 'emulator data wipe', devServer: false, hosted: false, hostedMacos: false, operation },
  );
  return run.ran ? run.value : { status: 'kept', detail: `in use: ${run.reasons.join('; ')}` };
}
