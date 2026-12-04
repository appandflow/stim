import { constants, mkdtempSync, openSync, read, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { getExecutor } from '../exec.ts';
import { trackWorker } from './workers.ts';

const REFRESH_MS = 60_000;
const HOLD_MS = 100;
const STUCK_CHECKS = 10;

/** Holds `threads` pool workers, then calls `done` once every hold has ended; `release` ends a hold now. */
export interface PoolHold {
  hold(threads: number, done: () => void): void;
  release(): void;
}

/** libuv's pool size as its `init_threads` reads it: `atoi`, 0 becomes 1, at most 1024, 4 when unset. */
export function threadpoolSize(env: NodeJS.ProcessEnv = process.env): number {
  if (env.UV_THREADPOOL_SIZE === undefined) return 4;
  return Math.min(Math.max(Number.parseInt(env.UV_THREADPOOL_SIZE, 10) || 0, 1), 1024);
}

const RELEASER = `const { parentPort, workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const { fd, owed, holdMs } = workerData;
parentPort.on('message', () =>
  setTimeout(() => {
    const bytes = Atomics.exchange(owed, 0, 0);
    if (bytes > 0) writeSync(fd, Buffer.alloc(bytes));
  }, holdMs),
);`;

/**
 * Posts one blocking one-byte read of a private FIFO per worker; a releaser thread writes the bytes `HOLD_MS` later,
 * so a stalled main thread cannot prolong the hold. A worker blocked in one read cannot take another, so the reads
 * occupy distinct workers. The FIFO is opened read-write, so neither the open nor a write waits on the pool, and its
 * name is removed once it is open. `release` writes what the releaser has not: libuv joins every pool thread when the
 * process exits, and a thread left in a read would never join.
 */
async function fifoHold(onLost: (error: Error) => void): Promise<PoolHold> {
  const dir = mkdtempSync(join(tmpdir(), 'stimd-pool-'));
  let fd: number;
  try {
    const fifo = join(dir, 'hold');
    await getExecutor().runFileAsync('/usr/bin/mkfifo', [fifo], { timeoutMs: 5_000 });
    fd = openSync(fifo, constants.O_RDWR);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const owed = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const release = () => {
    const bytes = Atomics.exchange(owed, 0, 0);
    if (bytes > 0) writeSync(fd, Buffer.alloc(bytes));
  };
  const releaser = trackWorker(new Worker(RELEASER, { eval: true, workerData: { fd, owed, holdMs: HOLD_MS } }));
  releaser.unref();
  let lost = false;
  const gone = (error: Error) => {
    release();
    if (lost) return;
    lost = true;
    onLost(error);
  };
  releaser.on('error', gone);
  releaser.on('exit', (code) => gone(new Error(`the pool releaser thread exited with code ${code}`)));
  return {
    hold(threads, done) {
      if (lost) return;
      let left = threads;
      for (let i = 0; i < threads; i++)
        read(fd, Buffer.alloc(1), 0, 1, null, () => {
          if (--left === 0) done();
        });
      Atomics.store(owed, 0, threads);
      releaser.postMessage(null);
    },
    release,
  };
}

/**
 * On macOS, wakes every libuv pool worker once a minute. Darwin's psynch condition variable stops waking a worker
 * that stayed parked while the others went through 2^23 waits: every later signal returns without a syscall, so
 * filesystem and DNS work queue forever while timers and sockets still run
 * (https://github.com/libuv/libuv/issues/5280). A worker woken by a round parks again at the current generation. A
 * round that has not ended skips the next ones, and one still open after 10 checks writes `daemon_pool_stuck` once;
 * counting checks rather than time keeps a sleep from reading as a stuck pool. Returns the function that stops it.
 */
export function refreshPoolWaiters(
  log: DaemonLog,
  {
    platform = process.platform,
    threads = threadpoolSize(),
    intervalMs = REFRESH_MS,
    createHold = fifoHold,
  }: {
    platform?: NodeJS.Platform;
    threads?: number;
    intervalMs?: number;
    createHold?: (onLost: (error: Error) => void) => Promise<PoolHold>;
  } = {},
): () => void {
  if (platform !== 'darwin') return () => {};
  let pool: PoolHold | undefined;
  let stopped = false;
  const release = () => pool?.release();
  const failed = (error: unknown) => {
    pool = undefined;
    if (stopped) return;
    log('warn', 'daemon_pool_refresh_failed', error instanceof Error ? error.message : String(error));
  };
  createHold((error) => failed(error)).then((made) => {
    if (stopped) made.release();
    else pool = made;
    return undefined;
  }, failed);
  process.once('exit', release);
  let open = false;
  let checks = 0;
  const timer = setInterval(() => {
    if (!pool) return;
    if (open) {
      if (++checks === STUCK_CHECKS)
        log(
          'warn',
          'daemon_pool_stuck',
          `a libuv threadpool refresh round has not ended after ${STUCK_CHECKS} checks; filesystem and DNS work may not finish`,
          { threads },
        );
      return;
    }
    open = true;
    checks = 0;
    pool.hold(threads, () => {
      open = false;
    });
  }, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    process.off('exit', release);
    release();
  };
}
