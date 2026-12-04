import { closeSync, constants, mkdtempSync, openSync, read, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { getExecutor } from '../exec.ts';
import { trackWorker } from './workers.ts';

const REFRESH_MS = 60_000;
const HOLD_MS = 100;
const STUCK_CHECKS = 10;

/**
 * Holds `threads` pool workers, then calls `done` once every hold has ended. `release` writes what is still owed now,
 * synchronously, so it is safe at process exit; `close` also ends the releaser thread and closes the FIFO.
 */
export interface PoolHold {
  hold(threads: number, done: () => void): void;
  release(): void;
  close(): void;
}

/** libuv's pool size as `init_threads` reads it: `atoi` into an unsigned int, 0 becomes 1, at most 1024, 4 when unset. */
export function threadpoolSize(env: NodeJS.ProcessEnv = process.env): number {
  if (env.UV_THREADPOOL_SIZE === undefined) return 4;
  const size = Number.parseInt(env.UV_THREADPOOL_SIZE, 10) || 0;
  if (size < 0) return 1024;
  return Math.min(Math.max(size, 1), 1024);
}

const RELEASER = `const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
const { writeSync } = process.getBuiltinModule('node:fs');
const { fd, owed, holdMs, pauseAfterWriteMs } = workerData;
parentPort.on('message', () =>
  setTimeout(() => {
    const bytes = Atomics.load(owed, 0);
    if (bytes <= 0) return;
    writeSync(fd, Buffer.alloc(bytes));
    if (pauseAfterWriteMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseAfterWriteMs);
    Atomics.sub(owed, 0, bytes);
  }, holdMs),
);`;

/**
 * Posts one blocking one-byte read of a private FIFO per worker; a releaser thread writes the bytes `holdMs` later,
 * so a stalled main thread cannot prolong the hold. A worker blocked in one read cannot take another, so the reads
 * occupy distinct workers. The FIFO is opened read-write, so neither the open nor a write waits on the pool, and its
 * name is removed once it is open. The releaser writes before it subtracts what it wrote, and a round adds to what is
 * owed rather than setting it, so a `release` between the write and the subtraction writes the bytes again rather
 * than not at all, and a round that starts there keeps its count; extra bytes only end later reads early. libuv joins
 * every pool thread when the process exits, and a thread left in a read would never join. `onLost` gets the error
 * when the releaser fails, and nothing when it was terminated. `pauseAfterWriteMs` lets tests widen the window between
 * the write and the subtraction.
 */
export async function fifoHold(
  onLost: (error?: Error) => void,
  { holdMs, pauseAfterWriteMs = 0 }: { holdMs: number; pauseAfterWriteMs?: number },
): Promise<PoolHold> {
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
  const releaser = trackWorker(
    new Worker(RELEASER, { eval: true, workerData: { fd, owed, holdMs, pauseAfterWriteMs } }),
  );
  releaser.unref();
  let pending = 0;
  let exited = false;
  let closing = false;
  let closed = false;
  const closeWhenIdle = () => {
    if (!closing || !exited || pending > 0 || closed) return;
    closed = true;
    closeSync(fd);
  };
  releaser.on('error', (error: Error) => {
    release();
    onLost(error);
  });
  releaser.on('exit', () => {
    exited = true;
    release();
    onLost();
    closeWhenIdle();
  });
  return {
    hold(threads, done) {
      let left = threads;
      pending += threads;
      for (let i = 0; i < threads; i++)
        read(fd, Buffer.alloc(1), 0, 1, null, () => {
          pending--;
          closeWhenIdle();
          if (--left === 0) done();
        });
      Atomics.add(owed, 0, threads);
      releaser.postMessage(null);
    },
    release,
    close() {
      closing = true;
      release();
      if (exited) closeWhenIdle();
      else releaser.terminate().catch(() => {});
    },
  };
}

/**
 * On macOS, wakes every libuv pool worker once a minute. The best-supported cause of #6913 is a Darwin psynch
 * condition-variable defect: a worker that stayed parked while the others went through 2^23 waits can no longer be
 * woken, every later signal returns without a syscall, and filesystem and DNS work queue forever while timers and
 * sockets still run (https://github.com/libuv/libuv/issues/5280). A worker woken by a round parks again at the current
 * generation. A round that has not ended skips the next ones, and one still open after 10 checks writes
 * `daemon_pool_stuck` once; counting checks rather than time keeps a sleep from reading as a stuck pool. The exit
 * release runs before other `exit` listeners, because one that throws skips the rest. Returns the function that stops
 * it.
 */
export function refreshPoolWaiters(
  log: DaemonLog,
  {
    platform = process.platform,
    threads = threadpoolSize(),
    intervalMs = REFRESH_MS,
    holdMs = HOLD_MS,
    createHold = (onLost) => fifoHold(onLost, { holdMs }),
  }: {
    platform?: NodeJS.Platform;
    threads?: number;
    intervalMs?: number;
    holdMs?: number;
    createHold?: (onLost: (error?: Error) => void) => Promise<PoolHold>;
  } = {},
): () => void {
  if (platform !== 'darwin') return () => {};
  let pool: PoolHold | undefined;
  let lost = false;
  let stopped = false;
  const release = () => pool?.release();
  const failed = (error?: unknown) => {
    lost = true;
    if (stopped || error === undefined) return;
    log('warn', 'daemon_pool_refresh_failed', error instanceof Error ? error.message : String(error));
  };
  createHold(failed).then((made) => {
    if (stopped) made.close();
    else pool = made;
    return undefined;
  }, failed);
  process.prependListener('exit', release);
  let open = false;
  let checks = 0;
  const timer = setInterval(() => {
    if (!pool || lost) return;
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
    pool?.close();
  };
}
