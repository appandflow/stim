import { withAmbientContext, type StimContext } from '@stim-cli/core';
import { deleteGcItem, gcItemTimeoutMs, type GcItem, type GcItemResult } from '../commands/gc/item.ts';
import { runReport, trackReportResource } from '../report-runtime.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-error.ts';
import { easMachineStateRoot } from '@stim-cli/core/state';
import type { GcReportCache } from '@stim-cli/core/state';

export function runGcItem(item: GcItem, operation: StimContext, onStaged?: () => void): Promise<GcItemResult> {
  return runReport(
    operation,
    (bounded) =>
      withAmbientContext(bounded, () => {
        const task = deleteGcItem(item, bounded, onStaged);
        trackReportResource(
          bounded,
          task.then(
            () => undefined,
            (cause: unknown) => {
              if (cause instanceof WorkspaceProcessCleanupError || (cause instanceof Error && 'reportCleanup' in cause))
                throw cause;
            },
          ),
          () => {},
        );
        return task;
      }),
    gcItemTimeoutMs(item),
  );
}

/** stimd's sweep of the shared gc report, as a report of `budgetMs` whose children's cleanup reaches stimd's check. */
export async function sweepGcReportBounded(operation: StimContext, budgetMs: number): Promise<GcReportCache> {
  const { sweepGcReport } = await import('../commands/gc.ts');
  const { cache } = await runReport(
    operation,
    (bounded) =>
      withAmbientContext(bounded, () =>
        sweepGcReport({ operation: bounded, easLedgerRoot: easMachineStateRoot(bounded.env) }),
      ),
    budgetMs,
  );
  return cache;
}
