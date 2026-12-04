import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, type PoolHold } from '../stimd/pool-refresh.ts';

test('a round that never ends blocks later rounds and is reported once after ten checks', async () => {
  const log = vi.fn<DaemonLog>();
  const hold = vi.fn<PoolHold['hold']>();
  const stop = refreshPoolWaiters(log, {
    platform: 'darwin',
    threads: 16,
    createHold: async () => ({ hold, release() {} }),
  });

  await vi.advanceTimersByTimeAsync(60_000);
  expect(hold).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(log).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(log).toHaveBeenCalledWith('warn', 'daemon_pool_stuck', expect.any(String), { threads: 16 });
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(hold).toHaveBeenCalledTimes(1);
  stop();
});

test('a round that ends lets the next interval start another', async () => {
  const log = vi.fn<DaemonLog>();
  const hold = vi.fn<PoolHold['hold']>((_threads, done) => done());
  const stop = refreshPoolWaiters(log, {
    platform: 'darwin',
    threads: 4,
    createHold: async () => ({ hold, release() {} }),
  });

  await vi.advanceTimersByTimeAsync(3 * 60_000);
  expect(hold).toHaveBeenCalledTimes(3);
  expect(log).not.toHaveBeenCalled();
  stop();
});

test('stopping releases a hold that is still owed', async () => {
  const release = vi.fn<() => void>();
  const stop = refreshPoolWaiters(vi.fn<DaemonLog>(), {
    platform: 'darwin',
    threads: 4,
    createHold: async () => ({ hold() {}, release }),
  });

  await vi.advanceTimersByTimeAsync(60_000);
  stop();
  expect(release).toHaveBeenCalledTimes(1);
});

test('a lost releaser is reported and stops the rounds', async () => {
  const log = vi.fn<DaemonLog>();
  const hold = vi.fn<PoolHold['hold']>((_threads, done) => done());
  let lose: (error: Error) => void = () => {};
  const stop = refreshPoolWaiters(log, {
    platform: 'darwin',
    threads: 4,
    createHold: async (onLost) => ((lose = onLost), { hold, release() {} }),
  });

  await vi.advanceTimersByTimeAsync(60_000);
  lose(new Error('the pool releaser thread exited with code 1'));
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(hold).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('warn', 'daemon_pool_refresh_failed', 'the pool releaser thread exited with code 1');
  stop();
});
