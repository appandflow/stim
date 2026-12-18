import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { debugLogDir, shortTermLogFile } from '@stim-cli/core/state';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getExecutor, resetExecutor } from '../exec.ts';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-exec-debug-'));
  process.env.STIM_HOME = home;
  process.env.STIM_DEBUG = '1';
  resetExecutor();
});
afterEach(() => {
  delete process.env.STIM_HOME;
  delete process.env.STIM_DEBUG;
  rmSync(home, { recursive: true, force: true });
});

test('with STIM_DEBUG a child that may outlast its caller is recorded before it runs, a short one only when it fails, never by arguments', () => {
  const executor = getExecutor();
  const file = shortTermLogFile(join(debugLogDir(), 'cli.ndjson'));
  const inspectStart = `const rows = require('node:fs').readFileSync(process.argv[1], 'utf8').trim().split('\\n').map(JSON.parse); if (rows.at(-1).event !== 'exec.start') process.exit(11);`;
  executor.runFile(process.execPath, ['-e', inspectStart, file, 'secret-argument-value'], { timeoutMs: 60_000 });
  executor.runFile(process.execPath, ['-e', '0', 'routine-probe'], { timeoutMs: 10_000 });
  expect(() =>
    executor.runFile(process.execPath, ['-e', 'process.exit(3)', 'another-secret'], { timeoutMs: 10_000 }),
  ).toThrow('Command failed');
  expect(existsSync(join(debugLogDir(), 'cli.ndjson'))).toBe(false);
  const text = readFileSync(file, 'utf8');
  expect(text).not.toMatch(/secret-argument-value|another-secret|routine-probe/);
  const lines = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(lines).toMatchObject([
    { event: 'exec.start', program: expect.stringMatching(/^node/), executionId: expect.any(Number) },
    { event: 'exec', executionId: lines[0].executionId, ok: true, ms: expect.any(Number) },
    { event: 'exec', ok: false, exit: 3 },
  ]);
});

test('an async child still running after a second is named before it ends, and a quick one is not recorded', async () => {
  const executor = getExecutor();
  const file = shortTermLogFile(join(debugLogDir(), 'cli.ndjson'));
  const marker = join(home, 'release');
  const waitForMarker = `const fs = require('node:fs'); while (!fs.existsSync(process.argv[1])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`;
  await executor.runFileAsync(process.execPath, ['-e', '0', 'quick-secret'], { timeoutMs: 60_000 });
  const slow = executor.runFileAsync(process.execPath, ['-e', waitForMarker, marker, 'slow-secret'], {
    timeoutMs: 60_000,
  });
  await vi.advanceTimersByTimeAsync(1000);
  const rows = () =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  expect(rows()).toMatchObject([{ event: 'exec.start', program: expect.stringMatching(/^node/) }]);
  writeFileSync(marker, '');
  await slow;
  const [start, end] = rows();
  expect(end).toMatchObject({ event: 'exec', executionId: start.executionId, ok: true });
  expect(readFileSync(file, 'utf8')).not.toMatch(/quick-secret|slow-secret/);
});
