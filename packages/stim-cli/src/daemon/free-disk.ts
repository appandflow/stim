import type { DaemonLadderAction, DaemonMeasurement } from '@stim-cli/core/state';
import { formatBytes } from '../fs-util.ts';
import type { DaemonLog } from './step-timing.ts';

const MB = 1024 * 1024;

type Disk = DaemonMeasurement['disk'];

/**
 * One volume's free disk at the start and end of a pass, in bytes. `freeDeltaBytes` is the end minus the start: what
 * Stim's deletions freed net of every other writer on the volume meanwhile, so it can be negative and belongs to no
 * single action.
 */
export interface FreeDiskChange {
  volume: string;
  device?: number;
  freeBeforeBytes: number;
  freeAfterBytes: number;
  freeDeltaBytes: number;
}

/** The change of each volume measured both in `before` and in `after`. */
function freeDiskChange(before: Disk, after: Disk): FreeDiskChange[] {
  return before.flatMap((start) => {
    const end = after.find((volume) => (volume.device ?? volume.volume) === (start.device ?? start.volume));
    if (!end) return [];
    const freeBeforeBytes = Math.round(start.freeMb * MB);
    const freeAfterBytes = Math.round(end.freeMb * MB);
    return [
      {
        volume: start.volume,
        ...(start.device === undefined ? {} : { device: start.device }),
        freeBeforeBytes,
        freeAfterBytes,
        freeDeltaBytes: freeAfterBytes - freeBeforeBytes,
      },
    ];
  });
}

const signedBytes = (bytes: number) => `${bytes < 0 ? '-' : '+'}${formatBytes(Math.abs(bytes))}`;

/** `free disk on / 31.8G -> 35.0G (+3.2G)`, one clause per volume. */
export function describeFreeDiskChange(changes: readonly FreeDiskChange[]): string {
  return changes
    .map(
      (change) =>
        `free disk on ${change.volume} ${formatBytes(change.freeBeforeBytes)} -> ${formatBytes(change.freeAfterBytes)} (${signedBytes(change.freeDeltaBytes)})`,
    )
    .join(', ');
}

/** The first and last free-disk readings of a pass, from the measurements it already takes, and its `pressure_pass` record. */
export function freeDiskReadings(): {
  observe: (disk: Disk) => void;
  /** Each volume's change from the first reading to the last; null before any reading. */
  change: () => FreeDiskChange[] | null;
  logPass: (log: DaemonLog, pass: { act: boolean; level: string; actions: readonly DaemonLadderAction[] }) => void;
} {
  let first: { disk: Disk; at: number } | null = null;
  let last: Disk = [];
  return {
    observe(disk) {
      first ??= { disk, at: Date.now() };
      last = disk;
    },
    change: () => (first ? freeDiskChange(first.disk, last) : null),
    logPass(log, { act, level, actions }) {
      if (!first) return;
      const counted = actions.filter(
        (action) => action.outcome === (act ? 'done' : 'would') || action.outcome === 'failed',
      );
      const bytes = counted.reduce((sum, action) => sum + action.bytes, 0);
      const volumes = freeDiskChange(first.disk, last);
      const durationMs = Date.now() - first.at;
      const verb = act ? 'removed' : 'would remove';
      log(
        'info',
        'pressure_pass',
        `pressure pass at ${level}: ${counted.length} actions ${verb} ${formatBytes(bytes)} by file size; ${describeFreeDiskChange(volumes) || 'no volume measured twice'}; ${durationMs}ms`,
        {
          act,
          pressureLevel: level,
          startedAt: new Date(first.at).toISOString(),
          durationMs,
          actions: counted.length,
          bytes,
          volumes,
        },
      );
    },
  };
}
