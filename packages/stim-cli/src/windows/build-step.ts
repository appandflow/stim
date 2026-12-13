import type { StimContext } from '@stim-cli/core';
import { operationState, withDrainingCancellation } from '../engine/operation-state.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { getExecutor, spawnWindowsJob } from '../exec.ts';
import { logLines, type NdjsonWriter } from '../ndjson.ts';
import { markClaimChildPending } from '../ownership-claim.ts';

function unconfirmedDrainError(context: StimContext, cause?: unknown): WorkspaceProcessCleanupError {
  const claims = [...operationState(context).declaring];
  for (const claim of claims) {
    try {
      markClaimChildPending(claim);
    } catch {}
  }
  return new WorkspaceProcessCleanupError(
    claims,
    'Windows build process tree did not confirm drain.',
    'Wait for any remaining compiler processes to exit and retry `stim windows`.',
    cause instanceof Error ? cause : undefined,
    false,
  );
}

export async function runWindowsBuildStep(
  context: StimContext,
  signal: AbortSignal,
  root: string,
  command: string[],
  writer: NdjsonWriter,
  note: (line: string) => void,
): Promise<void> {
  return withDrainingCancellation(context, signal, async () => {
    const [file, ...args] = command;
    if (!file) {
      throw new Error('Windows build command is empty.');
    }
    const spawnOpts = {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'] as const,
      env: { ...context.env },
    };
    const jobBox: { current: ReturnType<typeof spawnWindowsJob> } = { current: null };
    let resolveDrained!: () => void;
    let rejectDrained!: (error: unknown) => void;
    const drainedPromise = new Promise<void>((resolve, reject) => {
      resolveDrained = resolve;
      rejectDrained = reject;
    });
    void drainedPromise.catch(() => {});
    let child: ReturnType<ReturnType<typeof getExecutor>['spawn']>;
    try {
      child = spawnDeclared(
        context,
        () => {
          jobBox.current = spawnWindowsJob(file, args, { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'] });
          return jobBox.current
            ? jobBox.current.child
            : getExecutor().spawn(file, args, { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'] });
        },
        { until: drainedPromise, forwardInterrupt: false },
      );
    } catch (error) {
      jobBox.current?.cleanup();
      throw error;
    }
    const winJob = jobBox.current;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (winJob) winJob.cancel();
      else if (child.pid) {
        try {
          process.kill(child.pid, 'SIGTERM');
        } catch {}
      }
      abortTimer = setTimeout(
        () => {
          if (child.pid) {
            try {
              process.kill(child.pid, 'SIGKILL');
            } catch {}
          }
        },
        winJob ? winJob.drainBudgetMs : 5000,
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    let drained = false;
    try {
      if (child.stdout)
        logLines(child.stdout, (line) => writer.write({ src: 'build', platform: 'windows', level: 'info', msg: line }));
      if (child.stderr)
        logLines(child.stderr, (line) => writer.write({ src: 'build', platform: 'windows', level: 'warn', msg: line }));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode) => resolve(exitCode));
      });
      drained = !winJob || winJob.drained();
      if (!drained) {
        const drainError = unconfirmedDrainError(context);
        rejectDrained(drainError);
        throw drainError;
      }
      winJob?.cleanup();
      resolveDrained();
      if (signal.aborted) {
        throw Object.assign(new Error('Windows build cancelled.'), {
          code: 'STIM_CANCELLED',
          remedy: 'Re-run `stim windows` when ready.',
        });
      }
      if (code !== 0) {
        note(`Build failed (${command.join(' ')}); see stim logs --source build.`);
        throw new Error(`Windows build exited with code ${code ?? 'unknown'}.`);
      }
    } catch (error) {
      if (!drained) {
        const settled = !winJob || winJob.drained();
        if (settled) {
          winJob?.cleanup();
          resolveDrained();
        } else {
          const cleanupError =
            error instanceof WorkspaceProcessCleanupError ? error : unconfirmedDrainError(context, error);
          rejectDrained(cleanupError);
          throw cleanupError;
        }
      }
      throw error;
    } finally {
      clearTimeout(abortTimer);
      signal.removeEventListener('abort', onAbort);
    }
  });
}
