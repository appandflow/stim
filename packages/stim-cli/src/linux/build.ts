import type { StimContext } from '@stim-cli/core';
import { phaseLine } from '../command-output.ts';
import type { BuildProgress } from '../engine/build-progress.ts';
import { operationState, withDrainingCancellation } from '../engine/operation-state.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { getExecutor } from '../exec.ts';
import {
  linuxConfigurationLabel,
  parseCargoJsonMessage,
  prepareCmakeFileApiQuery,
  stageLinuxApp,
  verifyCargoBuiltExecutable,
  verifyCmakeBuiltExecutable,
  verifyMesonBuiltExecutable,
  type LinuxAppPlan,
} from '../integrations/linux-project.ts';
import { logLines, type NdjsonWriter } from '../ndjson.ts';
import { markClaimChildPending, processGroupAlive } from '../ownership-claim.ts';
import { waitForGroupExit } from '../process-group-exit.ts';

const BUILD_KILL_GRACE_MS = 5000;
const BUILD_DRAIN_WAIT_MS = 5000;

function signalBuildGroup(pid: number, sig: NodeJS.Signals): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, sig);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
      try {
        process.kill(pid, sig);
      } catch {}
    }
  }
}

function unconfirmedDrainError(context: StimContext, cause?: unknown): WorkspaceProcessCleanupError {
  const claims = [...operationState(context).declaring];
  for (const claim of claims) {
    try {
      markClaimChildPending(claim);
    } catch {}
  }
  return new WorkspaceProcessCleanupError(
    claims,
    'Linux build process group did not confirm drain.',
    'Wait for any remaining compiler processes to exit and retry `stim linux`.',
    cause instanceof Error ? cause : undefined,
    false,
  );
}

async function drainBuildProcessGroup(pid: number, aborted: boolean): Promise<boolean> {
  if (!processGroupAlive(pid)) return true;
  if (aborted) {
    signalBuildGroup(pid, 'SIGTERM');
    if (await waitForGroupExit(pid, BUILD_DRAIN_WAIT_MS)) return true;
    signalBuildGroup(pid, 'SIGKILL');
    return waitForGroupExit(pid, BUILD_DRAIN_WAIT_MS);
  }
  return waitForGroupExit(pid, BUILD_DRAIN_WAIT_MS);
}

async function runBuildStep(
  context: StimContext,
  signal: AbortSignal,
  root: string,
  command: string[],
  writer: NdjsonWriter,
  note: (line: string) => void,
  onStdoutLine?: (line: string) => boolean | void,
): Promise<void> {
  return withDrainingCancellation(context, signal, async () => {
    const [file, ...args] = command;
    if (!file) {
      throw new Error('Linux build command is empty.');
    }
    let resolveDrained!: () => void;
    let rejectDrained!: (error: unknown) => void;
    const drainedPromise = new Promise<void>((resolve, reject) => {
      resolveDrained = resolve;
      rejectDrained = reject;
    });
    void drainedPromise.catch(() => {});
    const child = spawnDeclared(
      context,
      () =>
        getExecutor().spawn(file, args, {
          cwd: root,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...context.env },
        }),
      { until: drainedPromise, forwardInterrupt: false, detached: true },
    );
    const childPid = child.pid;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (childPid !== undefined) {
        signalBuildGroup(childPid, 'SIGTERM');
        abortTimer = setTimeout(() => {
          if (processGroupAlive(childPid)) signalBuildGroup(childPid, 'SIGKILL');
        }, BUILD_KILL_GRACE_MS);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    let drained = false;
    try {
      if (child.stdout)
        logLines(child.stdout, (line) => {
          if (!onStdoutLine || onStdoutLine(line) !== false) {
            writer.write({ src: 'build', platform: 'linux', level: 'info', msg: line });
          }
        });
      if (child.stderr)
        logLines(child.stderr, (line) => writer.write({ src: 'build', platform: 'linux', level: 'warn', msg: line }));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode) => resolve(exitCode));
      });
      drained = childPid === undefined || (await drainBuildProcessGroup(childPid, signal.aborted));
      if (!drained) {
        const drainError = unconfirmedDrainError(context);
        rejectDrained(drainError);
        throw drainError;
      }
      resolveDrained();
      if (signal.aborted) {
        throw Object.assign(new Error('Linux build cancelled.'), {
          code: 'STIM_CANCELLED',
          remedy: 'Re-run `stim linux` when ready.',
        });
      }
      if (code !== 0) {
        note(`Build failed (${command.join(' ')}); see stim logs --source build.`);
        throw new Error(`Linux build exited with code ${code ?? 'unknown'}.`);
      }
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError) throw error;
      if (!drained) {
        const settled = childPid === undefined || (await drainBuildProcessGroup(childPid, true));
        if (settled) {
          resolveDrained();
        } else {
          const cleanupError = unconfirmedDrainError(context, error);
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

export async function buildLinuxApp(
  context: StimContext,
  signal: AbortSignal,
  root: string,
  plan: LinuxAppPlan,
  appDir: string,
  writer: NdjsonWriter,
  note: (line: string) => void,
  progress?: BuildProgress,
): Promise<string> {
  const configLabel = linuxConfigurationLabel(plan.configuration);
  if (plan.configureCommand) {
    if (plan.kind === 'cmake' && plan.containmentDir) {
      prepareCmakeFileApiQuery(plan.containmentDir);
    }
    note(phaseLine('Configuring', `${plan.product} (${configLabel})`));
    await runBuildStep(context, signal, root, plan.configureCommand, writer, note);
    if (plan.kind === 'cmake' && plan.containmentDir && plan.buildTarget) {
      verifyCmakeBuiltExecutable(plan.containmentDir, plan.buildTarget, plan.executable);
    } else if (plan.kind === 'meson' && plan.containmentDir && plan.buildTarget) {
      verifyMesonBuiltExecutable(plan.containmentDir, plan.buildTarget, plan.executable);
    }
  }
  note(phaseLine('Building', `${plan.product} (${configLabel})`));
  progress?.step('compile');
  if (plan.kind === 'cargo' && plan.cargoTarget) {
    const cargoMessages: Record<string, unknown>[] = [];
    await runBuildStep(
      context,
      signal,
      root,
      [...plan.buildCommand, '--message-format=json-render-diagnostics'],
      writer,
      note,
      (line) => {
        const parsed = parseCargoJsonMessage(line);
        if (!parsed) return true;
        cargoMessages.push(parsed);
        return false;
      },
    );
    verifyCargoBuiltExecutable(root, plan.cargoTarget, plan.executable, cargoMessages);
  } else {
    await runBuildStep(context, signal, root, plan.buildCommand, writer, note);
  }
  return stageLinuxApp(root, plan.executable, appDir, plan.containmentDir);
}
