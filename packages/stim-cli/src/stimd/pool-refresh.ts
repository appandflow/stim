import { pbkdf2 } from 'node:crypto';
import type { DaemonLog } from '../daemon/step-timing.ts';

const REFRESH_MS = 60_000;
const BURST_ITERATIONS = 200_000;
const STUCK_CHECKS = 10;

/** libuv's pool size as `init_threads` reads it: `atoi` into an unsigned int, 0 becomes 1, at most 1024, 4 when unset. */
export function threadpoolSize(env: NodeJS.ProcessEnv = process.env): number {
  if (env.UV_THREADPOOL_SIZE === undefined) return 4;
  const size = Number.parseInt(env.UV_THREADPOOL_SIZE, 10) || 0;
  if (size < 0) return 1024;
  return Math.min(Math.max(size, 1), 1024);
}

/**
 * Posts `threads` pool jobs in one synchronous turn and calls `done` once all have ended. Each job (about 16 ms on an
 * Apple M4 Pro) outlasts the posting loop (under 0.1 ms for 16 jobs), so no worker finishes one and takes a second
 * while another stays parked: every worker runs one job and parks again at the current generation.
 */
function postPoolBurst(threads: number, done: () => void): void {
  let left = threads;
  for (let i = 0; i < threads; i++)
    pbkdf2('stimd', 'pool', BURST_ITERATIONS, 32, 'sha256', () => {
      if (--left === 0) done();
    });
}

/**
 * On macOS, wakes every libuv pool worker once a minute. The best-supported cause of #6913 is a Darwin psynch
 * condition-variable defect: a worker that stayed parked while the others went through 2^23 waits can no longer be
 * woken, every later signal returns without a syscall, and filesystem and DNS work queue forever while timers and
 * sockets still run (https://github.com/libuv/libuv/issues/5280). A burst that has not ended skips the next ones, and
 * one still open after 10 checks writes `daemon_pool_stuck` once; counting checks rather than time keeps a sleep from
 * reading as a stuck pool. Returns the function that stops it.
 */
export function refreshPoolWaiters(
  log: DaemonLog,
  {
    platform = process.platform,
    threads = threadpoolSize(),
    intervalMs = REFRESH_MS,
  }: {
    platform?: NodeJS.Platform;
    threads?: number;
    intervalMs?: number;
  } = {},
): () => void {
  if (platform !== 'darwin') return () => {};
  let open = false;
  let checks = 0;
  const timer = setInterval(() => {
    if (open) {
      if (++checks === STUCK_CHECKS)
        log(
          'warn',
          'daemon_pool_stuck',
          `a libuv threadpool wake burst has not ended after ${STUCK_CHECKS} checks; filesystem and DNS work may not finish`,
          { threads },
        );
      return;
    }
    open = true;
    checks = 0;
    postPoolBurst(threads, () => {
      open = false;
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
