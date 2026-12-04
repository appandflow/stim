import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, threadpoolSize } from '../stimd/pool-refresh.ts';

const jobs = vi.hoisted<(() => void)[]>(() => []);

vi.mock('node:crypto', async (original) => ({
  ...(await original<typeof import('node:crypto')>()),
  pbkdf2: (...args: unknown[]) => jobs.push(args.at(-1) as () => void),
}));

beforeEach(() => {
  jobs.length = 0;
});

test('each round posts one pool job per worker in one turn, and the next waits until they all end', async () => {
  const log = vi.fn<DaemonLog>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16 });

  await vi.advanceTimersByTimeAsync(60_000);
  expect(jobs).toHaveLength(16);
  jobs.slice(0, 15).forEach((done) => done());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(jobs).toHaveLength(16);
  jobs[15]?.();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(jobs).toHaveLength(32);
  expect(log).not.toHaveBeenCalled();
  stop();
});

test('a burst still open after ten checks is reported once', async () => {
  const log = vi.fn<DaemonLog>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16 });

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(log).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(log).toHaveBeenCalledWith('warn', 'daemon_pool_stuck', expect.any(String), { threads: 16 });
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(jobs).toHaveLength(16);
  stop();
});

test('the pool size is read the way libuv reads UV_THREADPOOL_SIZE', () => {
  expect(threadpoolSize({})).toBe(4);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '16' })).toBe(16);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '0' })).toBe(1);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: 'many' })).toBe(1);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '-1' })).toBe(1024);
  expect(threadpoolSize({ UV_THREADPOOL_SIZE: '5000' })).toBe(1024);
});
