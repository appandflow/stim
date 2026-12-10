import { pbkdf2 } from 'node:crypto';
import type { Boot } from '@stim-cli/core/state';
import type { DaemonLog } from '../daemon/step-timing.ts';

const REFRESH_MS = 300_000;
const BURST_ITERATIONS = 200_000;
const STUCK_CHECKS = 2;
const RESTART_SPACING_MS = 60 * 60_000;

/** How a stimd that restarted itself for a wedged pool records its exit, so the next one can find it. */
export const POOL_RESTART_REASON = 'restarted for a wedged libuv thread pool';

/** libuv's pool size as `init_threads` reads it: `atoi` into an unsigned int, 0 becomes 1, at most 1024, 4 when unset. */
export function threadpoolSize(env: NodeJS.ProcessEnv = process.env): number {
  if (env.UV_THREADPOOL_SIZE === undefined) return 4;
  const size = Number.parseInt(env.UV_THREADPOOL_SIZE, 10) || 0;
  if (size < 0) return 1024;
  return Math.min(Math.max(size, 1), 1024);
}

/** The interval between checks: `STIM_POOL_CHECK_MS` when it is a positive number, else every 5 minutes. */
function poolCheckInterval(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.STIM_POOL_CHECK_MS);
  return Number.isFinite(override) && override > 0 ? override : REFRESH_MS;
}

/** The pool restart of the last hour at `now` that keeps another from happening, if any. */
export function recentPoolRestart(boots: readonly Boot[], now: number): Boot | undefined {
  return boots.findLast(
    (boot) => boot.reason?.startsWith(POOL_RESTART_REASON) && now - (boot.exitedAt ?? boot.at) < RESTART_SPACING_MS,
  );
}

/** What the checks saw when no job of a burst ended in `checks` of them. */
export interface PoolStuck {
  threads: number;
  checks: number;
  completed: number;
  pending: Record<string, number>;
}

/**
 * Posts `threads` pool jobs in one synchronous turn and calls `ended` as each ends. Each job (about 16 ms on an Apple
 * M4 Pro) outlasts the posting loop (under 0.1 ms for 16 jobs), so no worker finishes one and takes a second while
 * another stays parked: every worker runs one job and parks again at the current generation.
 */
function postPoolBurst(threads: number, ended: () => void): void {
  for (let i = 0; i < threads; i++) pbkdf2('stimd', 'pool', BURST_ITERATIONS, 32, 'sha256', ended);
}

const pendingRequests = (): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const name of process.getActiveResourcesInfo()) if (name !== 'Timeout') counts[name] = (counts[name] ?? 0) + 1;
  return counts;
};

/**
 * On macOS, wakes every libuv pool worker every 5 minutes. The best-supported cause of #6913 is a Darwin psynch
 * condition-variable defect: a worker that stayed parked while the others went through 2^23 waits can no longer be
 * woken, every later signal returns without a syscall, and filesystem and DNS work queue forever while timers and
 * sockets still run (https://github.com/libuv/libuv/issues/5280). A burst that has not ended skips the next ones. When
 * 2 checks pass with no job of the burst ending, it writes `daemon_pool_stuck` once; counting checks rather than time
 * keeps a sleep from reading as a stuck pool. A queued job goes to the first worker that frees, so no job ending in
 * those checks means no worker took any work in that time, and `wedged` is called at that check and every later one
 * until a job ends, so a caller that declines can act later. The checks count only once that much awake time has
 * accumulated across ticks since the burst was posted or a job of it ended (a gap over 1.5 intervals, such as sleep or
 * a long loop stall, adds nothing), so neither sleep nor checks run back to back can add up to it. Returns the
 * function that stops it.
 */
export function refreshPoolWaiters(
  log: DaemonLog,
  {
    platform = process.platform,
    threads = threadpoolSize(),
    intervalMs = poolCheckInterval(),
    wedged = () => {},
    now = Date.now,
  }: {
    platform?: NodeJS.Platform;
    threads?: number;
    intervalMs?: number;
    wedged?: (stuck: PoolStuck) => void;
    now?: () => number;
  } = {},
): () => void {
  if (platform !== 'darwin') return () => {};
  let left = 0;
  let checks = 0;
  let reported = false;
  let awake = 0;
  let last = 0;
  const timer = setInterval(() => {
    const tickAt = now();
    if (left > 0) {
      const gap = tickAt - last;
      last = tickAt;
      if (gap > 0 && gap <= 1.5 * intervalMs) awake += gap;
      checks++;
      if (checks < STUCK_CHECKS || awake < 0.9 * STUCK_CHECKS * intervalMs) return;
      const stuck = { threads, checks, completed: threads - left, pending: pendingRequests() };
      if (!reported)
        log('warn', 'daemon_pool_stuck', `no libuv threadpool job ended in ${checks} checks; the pool takes no work`, {
          ...stuck,
        });
      reported = true;
      wedged(stuck);
      return;
    }
    left = threads;
    checks = 0;
    reported = false;
    awake = 0;
    last = tickAt;
    postPoolBurst(threads, () => {
      left--;
      checks = 0;
      reported = false;
      awake = 0;
      last = now();
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
