import { pbkdf2 } from 'node:crypto';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, threadpoolSize } from '../stimd/pool-refresh.ts';

const probe = (): Promise<number> => {
  const posted = performance.now();
  return new Promise((resolve, reject) => {
    pbkdf2('p', 's', 1, 32, 'sha256', (error) => {
      if (error) reject(error);
      else resolve(performance.now() - posted);
    });
  });
};

test('every pool worker is occupied during a burst', async () => {
  const threads = threadpoolSize();
  const log = vi.fn<DaemonLog>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', threads, intervalMs: 50 });
  let blocked = 0;
  try {
    const until = performance.now() + 1_500;
    while (performance.now() < until) {
      const latencies = await Promise.all(Array.from({ length: threads }, probe));
      if (Math.min(...latencies) >= 5) blocked++;
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    stop();
  }
  expect(log).not.toHaveBeenCalled();
  expect(blocked).toBeGreaterThanOrEqual(5);
});
