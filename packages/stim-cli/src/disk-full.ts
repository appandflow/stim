import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import { daemonNdjsonFile } from '@stim-cli/core/state';
import { createNdjsonWriter } from './ndjson.ts';
import { readVolumeSpace } from './stimd/passes/budget.ts';

const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
const DISK_FULL_TEXT = /\bENOSPC\b|\bEDQUOT\b|no space left on device|disk quota exceeded/i;
const WATCH_LIMIT = /file watchers|inotify/i;
const REPORT_EVERY_MS = 10 * 60_000;
const TAIL_BYTES = 256 * 1024;
const attempted = new Map<number | string, number>();

type Write = (msg: string, fields: Record<string, unknown>) => boolean;

let pending: { msg: string; fields: Record<string, unknown>; write: Write } | null = null;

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

function deviceOf(path: string): number | string {
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try {
    return statSync(existing).dev;
  } catch {
    return path;
  }
}

/**
 * Logs one warn `disk_full` record naming the volume that holds `path` and the `operation` that failed: through
 * `write`, the caller's own log, or else appended to `daemon.ndjson`. At most once per volume every 10 minutes, across
 * the processes of this Stim home, which find the last record in the tail of `daemon.ndjson`. A record that cannot be
 * written is held for `flushDiskFull`. Never throws.
 */
// @ref LLP 0021#the-logs-name-who-switched-the-engine-or-changed-a-setting -- once per volume every 10 minutes
export function reportDiskFull(operation: string, path: string, write: Write = appendToDaemonLog): void {
  try {
    const now = Date.now();
    const device = deviceOf(path);
    if (now - (attempted.get(device) ?? Number.NEGATIVE_INFINITY) < REPORT_EVERY_MS) return;
    attempted.set(device, now);
    const space = readVolumeSpace([path])[0];
    const volume = space?.volume ?? path;
    if (loggedSince(volume, now - REPORT_EVERY_MS)) return;
    const freeMb = space ? Math.round(space.freeMb) : null;
    const msg = `${volume} is full: ${operation} failed${freeMb === null ? '' : ` with ${freeMb} MB free`}`;
    const fields = { ts: now, volume, operation, path, ...(freeMb === null ? {} : { freeMb }) };
    if (!write(msg, fields)) pending = { msg, fields, write };
  } catch {}
}

/** Writes the `disk_full` record that could not be written when the disk filled; call after a write succeeds. */
export function flushDiskFull(): void {
  const held = pending;
  if (!held) return;
  pending = null;
  try {
    if (!held.write(held.msg, held.fields)) pending = held;
  } catch {}
}
