import { stat } from 'node:fs/promises';
import { withAmbientContext } from '@stim-cli/core';
import { testContext } from './_context.ts';
import type { DaemonLog } from '../daemon/step-timing.ts';
import { refreshPoolWaiters, threadpoolSize } from '../stimd/pool-refresh.ts';

test.skipIf(process.platform === 'win32')(
  'a refresh round holds every libuv pool worker until it releases them',
  async () => {
    const log = vi.fn<DaemonLog>();
    const stop = withAmbientContext(testContext(), () =>
      refreshPoolWaiters(log, { platform: 'darwin', threads: threadpoolSize(), intervalMs: 100 }),
    );
    let longest = 0;
    try {
      const until = performance.now() + 3_000;
      while (performance.now() < until) {
        const started = performance.now();
        await stat(import.meta.filename);
        longest = Math.max(longest, performance.now() - started);
      }
    } finally {
      stop();
    }
    expect(log).not.toHaveBeenCalled();
    expect(longest).toBeGreaterThanOrEqual(50);
  },
);
