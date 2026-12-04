import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, type HoldRound } from '../stimd/pool-refresh.ts';

test('a round that never ends blocks later rounds and is reported once after ten checks', async () => {
  const log = vi.fn<DaemonLog>();
  const round = vi.fn<HoldRound>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 16, createRound: async () => round });

  await vi.advanceTimersByTimeAsync(60_000);
  expect(round).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(log).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(log).toHaveBeenCalledWith('warn', 'daemon_pool_stuck', expect.any(String), { threads: 16 });
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(round).toHaveBeenCalledTimes(1);
  stop();
});

test('a round that ends lets the next interval start another', async () => {
  const log = vi.fn<DaemonLog>();
  const round = vi.fn<HoldRound>((_threads, done) => done());
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads: 4, createRound: async () => round });

  await vi.advanceTimersByTimeAsync(3 * 60_000);
  expect(round).toHaveBeenCalledTimes(3);
  expect(log).not.toHaveBeenCalled();
  stop();
});
