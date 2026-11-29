import { availableParallelism, loadavg } from 'node:os';
import { cancellableSleep } from './cancellation.ts';
import { processGroupAlive } from './ownership-claim.ts';
import { waitForProcessExit, type ProcessRecord } from './process-identity.ts';

const BASE_MS = 5_000;

export function loadScaledBudgetMs(baseMs: number, capMs: number): number {
  const loadPerCpu = (loadavg()[0] ?? 0) / availableParallelism();
  return Math.min(capMs, baseMs * Math.max(1, loadPerCpu));
}

export function groupExitBudgetMs(capMs = 60_000): number {
  return loadScaledBudgetMs(BASE_MS, capMs);
}

export async function waitForGroupExit(pid: number, budgetMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + budgetMs;
  while (processGroupAlive(pid)) {
    if (signal?.aborted || performance.now() >= deadline) return false;
    try {
      await cancellableSleep(25, { signal });
    } catch (error) {
      if (signal?.aborted) return false;
      throw error;
    }
  }
  return true;
}

/** Waits for `record` to exit and for the process group it led, if any, to empty: a leader can exit before its group. */
export async function waitForTreeExit(record: ProcessRecord, ms: number, signal?: AbortSignal): Promise<boolean> {
  return (await waitForProcessExit(record, ms, signal)) && (await waitForGroupExit(Number(record.pid), ms));
}
