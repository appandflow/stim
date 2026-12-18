import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import { daemonNdjsonFile } from '@stim-cli/core/state';
import { createNdjsonWriter } from './ndjson.ts';
import { readVolumeSpace } from './stimd/passes/budget.ts';

const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
const DISK_FULL_TEXT = /\bENOSPC\b|\bEDQUOT\b|no space left on device|disk quota exceeded/i;
const WATCH_LIMIT = /file watchers|inotify/i;
const REPORT_EVERY_MS = 10 * 60_000;
const TAIL_BYTES = 256 * 1024;
const reported = new Map<string, number>();

type Write = (msg: string, fields: Record<string, unknown>) => boolean;

/**
 * Whether `failure`, an error or a failed tool's output, says the disk or the user's quota is full. Linux reports the
 * inotify watch limit as ENOSPC too, which is not a full disk.
 */
export function isDiskFull(failure: unknown): boolean {
  const text = failure instanceof Error ? failure.message : String(failure);
  if (WATCH_LIMIT.test(text)) return false;
  const code = typeof failure === 'object' && failure !== null && 'code' in failure ? failure.code : undefined;
  return (typeof code === 'string' && DISK_FULL_CODES.has(code)) || DISK_FULL_TEXT.test(text);
}

/** The last `bytes` of `file` as text, or empty when it cannot be read. */
export function readTail(file: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const tail = Buffer.alloc(length);
    readSync(fd, tail, 0, length, size - length);
    return tail.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function loggedSince(volume: string, since: number): boolean {
  return readTail(daemonNdjsonFile(), TAIL_BYTES)
    .split('\n')
    .some((line) => {
      if (!line.includes('"disk_full"')) return false;
      try {
        const record = JSON.parse(line);
        return record.event === 'disk_full' && record.volume === volume && record.ts > since;
      } catch {
        return false;
      }
    });
}

function appendToDaemonLog(msg: string, fields: Record<string, unknown>): boolean {
  const log = createNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES });
  const written = log.write({ src: 'cli', level: 'warn', event: 'disk_full', msg, ...fields });
  log.close();
  return written;
}

/**
 * Logs one warn `disk_full` record naming the volume that holds `path` and the `operation` that failed: through
 * `write`, the caller's own log, or else appended to `daemon.ndjson`. At most once per volume every 10 minutes, across
 * the processes of this Stim home, which find the last record in the tail of `daemon.ndjson`. A record that cannot be
 * written does not count, so the next failure tries again. Never throws.
 */
// @ref LLP 0021#the-logs-name-who-switched-the-engine-or-changed-a-setting -- once per volume every 10 minutes
export function reportDiskFull(operation: string, path: string, write: Write = appendToDaemonLog): void {
  try {
    const space = readVolumeSpace([path])[0];
    const volume = space?.volume ?? path;
    const now = Date.now();
    if (now - (reported.get(volume) ?? Number.NEGATIVE_INFINITY) < REPORT_EVERY_MS) return;
    if (loggedSince(volume, now - REPORT_EVERY_MS)) {
      reported.set(volume, now);
      return;
    }
    const freeMb = space ? Math.round(space.freeMb) : null;
    const written = write(`${volume} is full: ${operation} failed${freeMb === null ? '' : ` with ${freeMb} MB free`}`, {
      volume,
      operation,
      path,
      ...(freeMb === null ? {} : { freeMb }),
    });
    if (written) reported.set(volume, now);
  } catch {}
}
