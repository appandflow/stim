import type { Worker } from 'node:worker_threads';

/** The worker threads this thread started and has to end before its process exits. */
export const trackedWorkers: Set<Worker> = new Set<Worker>();

/** Records `worker` in {@link trackedWorkers} until it exits. */
export function trackWorker<T extends Worker>(worker: T): T {
  trackedWorkers.add(worker);
  worker.once('exit', () => trackedWorkers.delete(worker));
  return worker;
}
