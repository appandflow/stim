import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { LOG_ROTATE_BYTES, type StimContext } from '@stim-cli/core';
import chalk from 'chalk';
import { readVolumeSpaceAsync, type BudgetRefusal, type ReclaimObserver } from '../stimd/passes/budget.ts';
import { onShortVolume } from '../stimd/passes/unowned.ts';
import { phaseLine } from '../command-output.ts';
import { canonicalPath } from '../commands/gc/paths.ts';
import { formatBytes, measuredDirectorySizeAsync } from '../fs-util.ts';
import { formatSpace } from '../status.ts';
import { getConfigDir, loadConfig } from '../workspace/config.ts';
import { sharedBuildCache } from '../workspace/paths.ts';
import { requestDaemonTick } from './client.ts';
import { diskThresholds } from './pressure.ts';
import { lowDiskRefusalLogFile, userHome, ifStorage } from '@stim-cli/core/state';
import { createNdjsonWriter } from '../ndjson.ts';

const USAGE_TIMEOUT_MS = 10_000;
const MAX_PROJECT_USAGE_TARGETS = 12;

const SETTING_REMEDY =
  'Fix the value with `stim settings set <key> <value>`, or unset the environment variable. Run `stim guide settings disk` for the disk keys.';

// @ref LLP 0001#levels-and-defaults -- the refusal measures known paths only on short volumes
async function spaceUsers(
  root: string,
  shortDevices: ReadonlySet<number>,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  operation?: StimContext,
): Promise<string[]> {
  const home = userHome(env);
  const candidates: [string, string][] = [
    ['Stim state', getConfigDir()],
    ...(ifStorage((): [string, string][] => [['shared build cache', sharedBuildCache()]]) ?? []),
    ...(platform() === 'darwin'
      ? ([
          ['simulators', join(home, 'Library', 'Developer', 'CoreSimulator', 'Devices')],
          ['Xcode DerivedData', join(home, 'Library', 'Developer', 'Xcode', 'DerivedData')],
        ] as [string, string][])
      : []),
    ['Android emulators', join(home, '.android', 'avd')],
  ];
  const measured = new Set<string>();
  const targets: [string, string][] = [];
  for (const [label, path] of candidates) {
    if (!existsSync(path) || !onShortVolume([path], shortDevices)) continue;
    const canonical = canonicalPath(path);
    if (measured.has(canonical) || [...measured].some((dir) => canonical.startsWith(`${dir}${sep}`))) continue;
    measured.add(canonical);
    targets.push([label, path]);
  }
  let projects = 0;
  for (const path of [root, ...Object.keys(loadConfig()?.projects ?? {})]) {
    if (!isAbsolute(path) || !existsSync(path) || !onShortVolume([path], shortDevices)) continue;
    const canonical = canonicalPath(path);
    if (measured.has(canonical)) continue;
    measured.add(canonical);
    targets.push(['project', canonical]);
    if (++projects === MAX_PROJECT_USAGE_TARGETS) break;
  }
  const sizes = await Promise.all(
    targets.map(([, path]) =>
      measuredDirectorySizeAsync(path, { timeoutMs: USAGE_TIMEOUT_MS, signal, operation, oneFileSystem: true }),
    ),
  );
  const users = targets.flatMap(([label, path], index) =>
    sizes[index] ? [{ label: `${label} ${path}`, bytes: sizes[index] }] : [],
  );
  return users.toSorted((a, b) => b.bytes - a.bytes).map(({ label, bytes }) => `${label}: ${formatBytes(bytes)}`);
}

const LOW_DISK_CODE = 'STIM_LOW_DISK';

export function recordDiskFloorRefusal(command: 'start' | 'ios' | 'android', code: string | undefined): void {
  if (code !== LOW_DISK_CODE) return;
  const log = createNdjsonWriter(lowDiskRefusalLogFile(), { maxBytes: LOG_ROTATE_BYTES });
  log.write({ event: 'low_disk_refused', command, code });
  log.close();
}

const LOW_DISK_REMEDY =
  'Run `stim status` to see what the stim-daemon reclaimed and `stim gc --dry-run` to see what `stim gc` would delete, then stop and ask the user: `stim gc` deletes, so run it only after they agree to that list. Ask before deleting any of the largest uses listed outside Stim. Lowering disk.hardFloorGb only removes the protection.';

/**
 * The hard floor, before `start`, `ios` and `android` do their work: while free disk on the
 * workspace's or the Stim home's volume is under `disk.hardFloorGb`, the gate requests one daemon tick and
 * refuses with `STIM_LOW_DISK` when free disk is still under the floor
 * after it.
 */
export async function diskFloorGate({
  root,
  note,
  env = process.env,
  signal,
  onReclaim,
}: {
  root: string;
  note: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onReclaim?: ReclaimObserver;
}): Promise<{ refusal: BudgetRefusal | null }> {
  const { thresholds, error } = diskThresholds(loadConfig(), env);
  if (error) return { refusal: { code: 'STIM_BAD_ARG', message: error, remedy: SETTING_REMEDY } };
  if (thresholds.hardFloorMb <= 0) return { refusal: null };
  const paths = [root, getConfigDir()];
  const under = async () =>
    (await readVolumeSpaceAsync(paths, signal)).filter((volume) => volume.freeMb < thresholds.hardFloorMb);
  let low = await under();
  if (!low.length) return { refusal: null };
  const tight = () => low.map((volume) => `${formatSpace(volume.freeMb)} on ${volume.volume}`).join(' and ');
  note(
    chalk.yellow(
      phaseLine(
        'disk',
        `only ${tight()} free, under the ${formatSpace(thresholds.hardFloorMb)} hard floor; running the pressure ladder`,
      ),
    ),
  );
  onReclaim?.('start');
  let completed = false;
  try {
    await requestDaemonTick(env, signal);
    signal?.throwIfAborted();
    low = await under();
    completed = true;
  } finally {
    onReclaim?.(completed ? 'complete' : 'failed');
  }
  if (!low.length) return { refusal: null };
  const users = await spaceUsers(
    root,
    new Set(low.flatMap(({ device }) => (device === undefined ? [] : [device]))),
    env,
    signal,
  );
  return {
    refusal: {
      code: LOW_DISK_CODE,
      message:
        `Only ${tight()} is free, below the ${formatSpace(thresholds.hardFloorMb)} hard floor (disk.hardFloorGb) after the stim-daemon's pressure ladder reclaimed what it safely could, so this run could fill the disk.` +
        (users.length ? ` Largest uses: ${users.join('; ')}.` : ''),
      remedy: LOW_DISK_REMEDY,
    },
  };
}
