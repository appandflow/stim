import { constants, mkdtempSync, openSync, read, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { getExecutor } from '../exec.ts';

const REFRESH_MS = 60_000;
const HOLD_MS = 100;
const STUCK_CHECKS = 10;

/** One refresh round: holds `threads` pool workers, then calls `done` once every hold has ended. */
export type HoldRound = (threads: number, done: () => void) => void;

/** libuv's pool size as its `init_threads` reads it: `atoi`, 0 becomes 1, at most 1024, 4 when unset. */
export function threadpoolSize(env: NodeJS.ProcessEnv = process.env): number {
  if (env.UV_THREADPOOL_SIZE === undefined) return 4;
  return Math.min(Math.max(Number.parseInt(env.UV_THREADPOOL_SIZE, 10) || 0, 1), 1024);
}

/**
 * Posts one blocking one-byte read of a private FIFO per worker and writes the bytes `HOLD_MS` later. A worker blocked
 * in one read cannot take another, so the reads occupy distinct workers. The FIFO is opened read-write, so neither the
 * open nor the write waits on the pool, and its name is removed once it is open.
 */
async function fifoHoldRound(): Promise<HoldRound> {
  const dir = mkdtempSync(join(tmpdir(), 'stimd-pool-'));
  let fd: number;
  try {
    const fifo = join(dir, 'hold');
    await getExecutor().runFileAsync('/usr/bin/mkfifo', [fifo], { timeoutMs: 5_000 });
    fd = openSync(fifo, constants.O_RDWR);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return (threads, done) => {
    let left = threads;
    for (let i = 0; i < threads; i++)
      read(fd, Buffer.alloc(1), 0, 1, null, () => {
        if (--left === 0) done();
      });
    setTimeout(() => writeSync(fd, Buffer.alloc(threads)), HOLD_MS).unref();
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
    createRound = fifoHoldRound,
  }: {
    platform?: NodeJS.Platform;
    threads?: number;
    intervalMs?: number;
    createRound?: () => Promise<HoldRound>;
  } = {},
): () => void {
  if (platform !== 'darwin') return () => {};
  let round: HoldRound | undefined;
  createRound().then(
    (made) => {
      round = made;
      return undefined;
    },
    (error: unknown) =>
      log('warn', 'daemon_pool_refresh_failed', error instanceof Error ? error.message : String(error)),
  );
  let open = false;
  let checks = 0;
  const timer = setInterval(() => {
    if (!round) return;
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
    round(threads, () => {
      open = false;
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
