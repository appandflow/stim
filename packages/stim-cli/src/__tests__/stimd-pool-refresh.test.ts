import type { DaemonLog } from '../daemon/step-timing.ts';
import {
  POOL_RESTART_REASON,
  recentPoolRestart,
  refreshPoolWaiters,
  threadpoolSize,
  type PoolStuck,
} from '../stimd/pool-refresh.ts';

const jobs = vi.hoisted<(() => void)[]>(() => []);

vi.mock('node:crypto', async (original) => ({
  ...(await original<typeof import('node:crypto')>()),
  pbkdf2: (_password: string, _salt: string, _iterations: number, _length: number, _digest: string, done: () => void) =>
    jobs.push(done),
}));

beforeEach(() => {
  jobs.length = 0;
});

test('each round posts one pool job per worker in one turn, and the next waits until they all end', async () => {
  const log = vi.fn<DaemonLog>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16 });

  await vi.advanceTimersByTimeAsync(300_000);
  expect(jobs).toHaveLength(16);
  jobs.slice(0, 15).forEach((done) => done());
  await vi.advanceTimersByTimeAsync(300_000);
  expect(jobs).toHaveLength(16);
  jobs[15]?.();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(jobs).toHaveLength(32);
  expect(log).not.toHaveBeenCalled();
  stop();
});

test('a burst none of whose jobs ended in two checks is reported once and calls wedged at every later check', async () => {
  const log = vi.fn<DaemonLog>();
  const wedged = vi.fn<(stuck: PoolStuck) => void>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16, wedged });

  await vi.advanceTimersByTimeAsync(2 * 300_000);
  expect(log).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300_000);
  const evidence = { threads: 16, checks: 2, completed: 0, pending: expect.any(Object) };
  expect(log).toHaveBeenCalledWith('warn', 'daemon_pool_stuck', expect.any(String), evidence);
  expect(wedged).toHaveBeenCalledWith(evidence);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(wedged).toHaveBeenCalledTimes(7);
  expect(jobs).toHaveLength(16);
  jobs[0]?.();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(wedged).toHaveBeenCalledTimes(7);
  stop();
});

test('a job that ends starts the two checks again', async () => {
  const log = vi.fn<DaemonLog>();
  const wedged = vi.fn<(stuck: PoolStuck) => void>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16, wedged });

  await vi.advanceTimersByTimeAsync(300_000);
  await vi.advanceTimersByTimeAsync(300_000);
  jobs[0]?.();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(log).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300_000);
  const evidence = { threads: 16, checks: 2, completed: 1, pending: expect.any(Object) };
  expect(log).toHaveBeenCalledWith('warn', 'daemon_pool_stuck', expect.any(String), evidence);
  expect(wedged).toHaveBeenCalledWith(evidence);
  stop();
});

test('a job that ends just before a check leaves at least nine minutes before the pool is called wedged', async () => {
  const log = vi.fn<DaemonLog>();
  const wedged = vi.fn<(stuck: PoolStuck) => void>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16, wedged });

  await vi.advanceTimersByTimeAsync(599_000);
  jobs[0]?.();
  await vi.advanceTimersByTimeAsync(1_000 + 300_000);
  expect(wedged).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(wedged).toHaveBeenCalledWith({ threads: 16, checks: 3, completed: 1, pending: expect.any(Object) });
  stop();
});

test('checks that fire back to back with no awake time passing never call the pool wedged', async () => {
  const start = Date.now();
  const wedged = vi.fn<(stuck: PoolStuck) => void>();
  const stop = refreshPoolWaiters(vi.fn<DaemonLog>(), { platform: 'darwin', threads: 16, wedged, now: () => start });

  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(wedged).not.toHaveBeenCalled();
  stop();
});

const createSleepClock = () => {
  let time = Date.now();
  let lastFake = time;
  let asleep = false;
  const now = (): number => {
    const fake = Date.now();
    if (!asleep) time += fake - lastFake;
    lastFake = fake;
    return time;
  };
  const sleep = async (sleepMs: number, timerMs = sleepMs): Promise<void> => {
    now();
    asleep = true;
    if (timerMs > 1_000) await vi.advanceTimersByTimeAsync(timerMs - 1_000);
    now();
    asleep = false;
    time += sleepMs - Math.min(timerMs, 1_000);
    await vi.advanceTimersByTimeAsync(Math.min(timerMs, 1_000));
  };
  return { now, sleep };
};

test('a sleep between ticks does not count toward the awake gate', async () => {
  const clock = createSleepClock();
  const wedged = vi.fn<(stuck: PoolStuck) => void>();
  const stop = refreshPoolWaiters(vi.fn<DaemonLog>(), {
    platform: 'darwin',
    threads: 16,
    wedged,
    now: clock.now,
  });

  await vi.advanceTimersByTimeAsync(2 * 300_000);
  await clock.sleep(60 * 60_000, 300_000);
  expect(wedged).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(wedged).toHaveBeenCalledWith({ threads: 16, checks: 3, completed: 0, pending: expect.any(Object) });
  stop();
});

test('a sleep shorter than a tick does not count toward the awake gate', async () => {
  const clock = createSleepClock();
  const wedged = vi.fn<(stuck: PoolStuck) => void>();
  const stop = refreshPoolWaiters(vi.fn<DaemonLog>(), {
    platform: 'darwin',
    threads: 16,
    wedged,
    now: clock.now,
  });

  await vi.advanceTimersByTimeAsync(300_000);
  await vi.advanceTimersByTimeAsync(30_000);
  await clock.sleep(4 * 60_000);
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(wedged).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(wedged).toHaveBeenCalledWith({ threads: 16, checks: 3, completed: 0, pending: expect.any(Object) });
  stop();
});

test('a pool restart holds the next one for an hour', () => {
  const now = 10 * 3_600_000;
  const boot = (exitedAt: number, reason = POOL_RESTART_REASON) => ({
    at: exitedAt - 1,
    build: 'b',
    pid: 7,
    abnormal: true as const,
    reason,
    exitedAt,
  });
  expect(recentPoolRestart([boot(now - 59 * 60_000)], now)).toMatchObject({ pid: 7 });
  expect(recentPoolRestart([boot(now - 61 * 60_000)], now)).toBeUndefined();
  expect(recentPoolRestart([boot(now - 60_000, 'exit code 1')], now)).toBeUndefined();
});

test('the pool size is read the way libuv reads UV_THREADPOOL_SIZE', () => {
  expect(threadpoolSize({})).toBe(4);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '16' })).toBe(16);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '0' })).toBe(1);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: 'many' })).toBe(1);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '-1' })).toBe(1024);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '5000' })).toBe(1024);
});
