import { stat } from 'node:fs/promises';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters } from '../stimd/pool-refresh.ts';

test('every pool worker is still running its burst job when the posting turn ends', async () => {
  const log = vi.fn<DaemonLog>();
  const stop = refreshPoolWaiters(log, { platform: 'darwin', intervalMs: 100 });
  let longest = 0;
  try {
    const until = performance.now() + 1_000;
    while (performance.now() < until) {
      const started = performance.now();
      await stat(import.meta.filename);
      longest = Math.max(longest, performance.now() - started);
    }
  } finally {
    stop();
  }
  expect(log).not.toHaveBeenCalled();
  expect(longest).toBeGreaterThanOrEqual(5);
});
