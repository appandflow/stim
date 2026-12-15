import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { rotatedLogPath } from '@stim-cli/core';
import { rotateOpenLog, startServiceLogRotation } from '../src/service-log.ts';

let dir: string;
const openFds: number[] = [];

function openAppend(file: string): number {
  const fd = openSync(file, 'a');
  openFds.push(fd);
  return fd;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stim-service-log-'));
});

afterEach(() => {
  for (const fd of openFds.splice(0)) {
    try {
      closeSync(fd);
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

test('copy-truncates an append-opened log at maxBytes and keeps subsequent appends at offset 0', async () => {
  const log = join(dir, 'dev.stim.server.log');
  const fd = openAppend(log);
  const first = `${'a'.repeat(500)}\n${'b'.repeat(500)}\n`;
  writeSync(fd, first);

  expect(await rotateOpenLog(log, { maxBytes: 1000, fds: [fd] })).toBe(true);
  expect(statSync(log).size).toBe(0);
  expect(readFileSync(rotatedLogPath(log), 'utf8')).toBe(`${'b'.repeat(500)}\n`);

  writeSync(fd, 'after-rotate\n');
  expect(readFileSync(log, 'utf8')).toBe('after-rotate\n');
  expect(statSync(log).size).toBe('after-rotate\n'.length);
});

test('caps the rotated backup to the newest line-aligned maxBytes on an oversized backlog', async () => {
  const log = join(dir, 'dev.stim.server.log');
  const fd = openAppend(log);
  const lines = Array.from({ length: 40 }, (_, i) => `line-${String(i).padStart(2, '0')}-${'x'.repeat(40)}\n`);
  writeSync(fd, lines.join(''));

  expect(await rotateOpenLog(log, { maxBytes: 300, fds: [fd] })).toBe(true);
  const backup = readFileSync(rotatedLogPath(log), 'utf8');
  expect(Buffer.byteLength(backup)).toBeLessThanOrEqual(300);
  expect(backup.startsWith('line-')).toBe(true);
  expect(backup.endsWith(lines[lines.length - 1]!)).toBe(true);
  expect(statSync(log).size).toBe(0);
});

test('leaves logs below maxBytes untouched', async () => {
  const log = join(dir, 'dev.stim.server.log');
  const fd = openAppend(log);
  writeSync(fd, 'small\n');

  expect(await rotateOpenLog(log, { maxBytes: 1024, fds: [fd] })).toBe(false);
  expect(existsSync(rotatedLogPath(log))).toBe(false);
  expect(readFileSync(log, 'utf8')).toBe('small\n');
});

test('refuses to rotate when no provided descriptor points to the log file', async () => {
  const log = join(dir, 'dev.stim.server.log');
  const other = join(dir, 'other.log');
  writeFileSync(log, 'x'.repeat(2048));
  const otherFd = openAppend(other);

  expect(await rotateOpenLog(log, { maxBytes: 512, fds: [otherFd] })).toBe(false);
  expect(existsSync(rotatedLogPath(log))).toBe(false);
  expect(statSync(log).size).toBe(2048);
});

test.skipIf(process.platform === 'win32')('refuses to follow a symlink at logPath', async () => {
  const target = join(dir, 'real.log');
  const link = join(dir, 'dev.stim.server.log');
  const fd = openAppend(target);
  writeSync(fd, 'z'.repeat(2048));
  symlinkSync(target, link);

  expect(await rotateOpenLog(link, { maxBytes: 512, fds: [fd] })).toBe(false);
  expect(existsSync(rotatedLogPath(link))).toBe(false);
  expect(statSync(target).size).toBe(2048);
});

test.runIf(process.platform === 'linux')('refuses to rotate a descriptor opened without O_APPEND', async () => {
  const log = join(dir, 'dev.stim.server.log');
  writeFileSync(log, 'w'.repeat(2048));
  const fd = openSync(log, 'r+');
  openFds.push(fd);

  expect(await rotateOpenLog(log, { maxBytes: 512, fds: [fd] })).toBe(false);
  expect(existsSync(rotatedLogPath(log))).toBe(false);
  expect(statSync(log).size).toBe(2048);
});

test('does not truncate the active log when replacing .1 fails', async () => {
  const log = join(dir, 'dev.stim.server.log');
  const fd = openAppend(log);
  writeSync(fd, 'y'.repeat(1024));
  mkdirSync(rotatedLogPath(log));

  await expect(rotateOpenLog(log, { maxBytes: 512, fds: [fd] })).rejects.toMatchObject({
    code: expect.stringMatching(/^(EISDIR|EPERM|EEXIST|ENOTEMPTY)$/),
  });
  expect(statSync(log).size).toBe(1024);
});

test('startServiceLogRotation rotates on start and on subsequent intervals, and no-ops when unattached', async () => {
  const log = join(dir, 'dev.stim.server.log');
  const other = join(dir, 'other.log');
  writeFileSync(log, 'initial\n');
  const otherFd = openAppend(other);

  const noop = startServiceLogRotation(log, { maxBytes: 256, intervalMs: 1000, fds: [otherFd] });
  expect(vi.getTimerCount()).toBe(0);
  noop();

  const fd = openAppend(log);
  writeSync(fd, `${'a'.repeat(300)}\n`);
  const stop = startServiceLogRotation(log, { maxBytes: 256, intervalMs: 1000, fds: [fd] });
  try {
    expect(vi.getTimerCount()).toBe(1);
    await vi.waitFor(() => {
      expect(statSync(log).size).toBe(0);
    });
    expect(existsSync(rotatedLogPath(log))).toBe(true);

    writeSync(fd, `${'b'.repeat(300)}\n`);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(statSync(log).size).toBe(0);
    });
    expect(readFileSync(rotatedLogPath(log), 'utf8')).toContain('b');
  } finally {
    stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});
