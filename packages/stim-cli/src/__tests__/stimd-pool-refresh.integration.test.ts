import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withAmbientContext } from '@stim-cli/core';
import { testContext } from './_context.ts';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, threadpoolSize } from '../stimd/pool-refresh.ts';

const source = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));

/** Resolves true once a `stat` has waited `ms`, which means a refresh round holds every pool worker. */
async function poolHeld(ms: number): Promise<boolean> {
  return Promise.race([
    stat(import.meta.filename).then(() => false),
    new Promise<boolean>((done) => setTimeout(() => done(true), ms)),
  ]);
}

describe.skipIf(process.platform === 'win32')('the libuv pool refresh (POSIX fifo)', () => {
  test('a refresh round holds every libuv pool worker until it releases them', async () => {
    const log = vi.fn<DaemonLog>();
    const stop = withAmbientContext(testContext(), () =>
      refreshPoolWaiters(log, { platform: 'darwin', threads: threadpoolSize(), intervalMs: 100 }),
    );
    let longest = 0;
    try {
      const until = performance.now() + 3_000;
      while (performance.now() < until) {
        const started = performance.now();
        await stat(import.meta.filename);
        longest = Math.max(longest, performance.now() - started);
      }
    } finally {
      stop();
    }
    expect(log).not.toHaveBeenCalled();
    expect(longest).toBeGreaterThanOrEqual(50);
  });

  test('stopping releases a round the releaser has not released yet', async () => {
    const stop = withAmbientContext(testContext(), () =>
      refreshPoolWaiters(vi.fn<DaemonLog>(), { platform: 'darwin', intervalMs: 20, holdMs: 10_000 }),
    );
    try {
      while (!(await poolHeld(300)));
    } finally {
      stop();
    }
    const started = performance.now();
    await stat(import.meta.filename);
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 20_000);

  /**
   * Runs a process that runs `setup`, starts a refresh with `refresh` (by default a releaser that never writes), waits
   * until a round holds the pool when `waitForHold`, then runs `body`; resolves how it ended.
   */
  async function heldProcess(
    body: string,
    { setup = '', refresh = 'holdMs: 600_000', waitForHold = true } = {},
  ): Promise<{ out: string; signal: string | null }> {
    const script = `
import { stat } from 'node:fs/promises';
import { withAmbientContext } from '@stim-cli/core';
import { testContext } from ${source('./_context.ts')};
import { fifoHold, refreshPoolWaiters } from ${source('../stimd/pool-refresh.ts')};
import { endWorkers } from ${source('../stimd/workers.ts')};
${setup}
withAmbientContext(testContext(), () => refreshPoolWaiters(() => {}, { platform: 'darwin', intervalMs: 20, ${refresh} }));
const held = () => Promise.race([stat('.').then(() => false), new Promise((done) => setTimeout(() => done(true), 300))]);
${waitForHold ? "while (!(await held())); console.log('held');" : ''}
${body}
`;
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '--input-type=module', '-e', script],
      { cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const [, signal] = await once(child, 'exit');
    clearTimeout(deadline);
    return { out, signal };
  }

  test('process.exit during a round releases it, so libuv can join the pool', async () => {
    expect(await heldProcess('process.exit(0);')).toEqual({ out: 'held\n', signal: null });
  }, 20_000);

  test('the exit release runs even when an earlier exit listener throws', async () => {
    expect(
      await heldProcess('process.exit(0);', { setup: `process.on('exit', () => { throw new Error('listener'); });` }),
    ).toEqual({ out: 'held\n', signal: null });
  }, 20_000);

  test('terminating the releaser before it writes, as stimd shutdown does, still lets the process exit', async () => {
    expect(await heldProcess('await endWorkers(1000, () => {}); process.exit(0);')).toEqual({
      out: 'held\n',
      signal: null,
    });
  }, 20_000);

  test('a round that starts before the releaser subtracts what it wrote keeps its count', async () => {
    const body = `
for (const until = Date.now() + 2_000; Date.now() < until; )
  if (await Promise.race([stat('.').then(() => false), new Promise((done) => setTimeout(() => done(true), 1_000))])) {
    console.log('stuck');
    break;
  }
console.log('done');
process.exit(0);`;
    expect(
      await heldProcess(body, {
        refresh: 'createHold: (onLost) => fifoHold(onLost, { holdMs: 10, pauseAfterWriteMs: 200 })',
        waitForHold: false,
      }),
    ).toEqual({ out: 'done\n', signal: null });
  }, 20_000);
});
