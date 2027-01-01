import { trackedWorkers as running } from '@stim-cli/core/state';
import { awakeTimeout } from './awake-timer.ts';

export { trackWorker } from '@stim-cli/core/state';

/**
 * Terminates every tracked worker that still runs, and any started meanwhile, and resolves once each has exited. Calls
 * `stuck` with the count still running after `deadlineMs` of awake time, then resolves. `process.exit` joins worker
 * threads, and a worker whose filesystem request waits on a libuv thread never joins, so stimd waits here, where its
 * timers still run, before it exits.
 */
export async function endWorkers(deadlineMs: number, stuck: (count: number) => void): Promise<void> {
  if (running.size === 0) return;
  const exited = (async () => {
    while (running.size > 0)
      await Promise.all(
        [...running].map(
          (worker) =>
            new Promise<void>((done) => {
              worker.once('exit', () => done());
              worker.terminate().catch(() => {});
            }),
        ),
      );
  })();
  let cancel: (() => void) | undefined;
  await Promise.race([
    exited,
    new Promise<void>((done) => {
      cancel = awakeTimeout(deadlineMs, () => {
        stuck(running.size);
        done();
      });
    }),
  ]);
  cancel?.();
}
