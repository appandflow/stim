import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_ROTATE_BYTES, type StimContext } from '@stim-cli/core';
import { validHostedAppArguments, type WindowsAppRecord, type WindowsBuild } from '@stim-cli/core/state';
import { automaticBuild, resolveBuildPlacement } from '../build-placement.ts';
import { defineOp, type Op } from '../cli/define-op.ts';
import { exitCli, processContext, runProcessOperation } from '../cli-operation.ts';
import { phaseLine } from '../command-output.ts';
import {
  recordBuildPhase,
  recordFinishedBuild,
  startBuildProgress,
  type BuildProgress,
} from '../engine/build-progress.ts';
import { acquireBuildSlot, releaseBuildSlot } from '../engine/build-slots.ts';
import { runCancellationSignal, withNativeBuildRun } from '../engine/native-run.ts';
import { operationState, withDrainingCancellation } from '../engine/operation-state.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { withWorkspaceProcessLock, WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { getExecutor, spawnWindowsJob } from '../exec.ts';
import {
  resolveWindowsAppPlan,
  resolveWindowsConfiguration,
  stageWindowsApp,
  windowsConfigurationLabel,
  type WindowsAppPlan,
} from '../integrations/windows-project.ts';
import { createNdjsonWriter, logLines } from '../ndjson.ts';
import { clearClaimChild, markClaimChildPending } from '../ownership-claim.ts';
import { sameProcessRecord } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { ensureWorkspaceStorageAsync, workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { findProjectRoot, NO_PROJECT_REFUSAL, noProjectRefusal } from '../workspace/project.ts';
import {
  resolveProjectSettingsAsync,
  settingShapeErrors,
  settingValueAt,
  SETTING_SHAPE_REMEDY,
} from '../workspace/settings.ts';
import { recordWorkspaceUseAsync, writeWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import { enforcePhase1WindowsBuildPlacement, planWindows, refuseWindowsDeviceBackend } from '../windows/plan.ts';
import { waitForWindowsRegistration } from '../windows/registration.ts';
import { requiredWindowsRecord, windowsDir, windowsProcess } from '../windows/state.ts';
import { stopWindowsAppHeld, stopWindowsProcesses, WINDOWS_SUPERVISOR_EXIT_MS } from '../windows/stop.ts';

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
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
    'Windows build process tree did not confirm drain.',
    'Wait for any remaining compiler processes to exit and retry `stim windows`.',
    cause instanceof Error ? cause : undefined,
    false,
  );
}

async function runBuildStep(
  context: StimContext,
  signal: AbortSignal,
  root: string,
  command: string[],
  logFile: string,
  note: (line: string) => void,
): Promise<void> {
  return withDrainingCancellation(context, signal, async () => {
    const writer = createNdjsonWriter(logFile, { maxBytes: LOG_ROTATE_BYTES });
    const [file, ...args] = command;
    if (!file) {
      writer.close();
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
      writer.close();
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
      writer.close();
    }
  });
}

async function buildAndStageWindowsApp({
  context,
  signal,
  root,
  plan,
  configLabel,
  record,
  build,
  appDir,
  startedAt,
  progress,
  note,
}: {
  context: StimContext;
  signal: AbortSignal;
  root: string;
  plan: WindowsAppPlan;
  configLabel: 'Debug' | 'Release';
  record: WindowsAppRecord;
  build: WindowsBuild;
  appDir: string;
  startedAt: string;
  progress: BuildProgress;
  note: (line: string) => void;
}): Promise<void> {
  const buildLogFile = join(workspaceLogsDir(root), 'build.ndjson');
  const buildStart = Date.now();
  let slot: Awaited<ReturnType<typeof acquireBuildSlot>> | undefined;
  let retainSlot = false;
  try {
    slot = await acquireBuildSlot({
      context,
      signal,
      automatic: automaticBuild(build.buildMachine ?? 'local'),
      root,
      logFile: buildLogFile,
      out: note,
      waitingFor: (info) => progress.waitingFor(info, 'build-slot'),
    });
    note(phaseLine('Building', `${plan.product} (${configLabel})`));
    progress.step('compile');
    await runBuildStep(context, signal, root, plan.buildCommand, buildLogFile, note);
    const stagedExe = stageWindowsApp(root, plan.executable, appDir);
    const durationMs = Date.now() - buildStart;
    record.executable = stagedExe;
    record.build = {
      ...build,
      state: 'ok',
      finishedAt: new Date().toISOString(),
      durationMs,
    };
    await writeWorkspaceStateAsync(root, { windows: record });
    recordFinishedBuild(root, {
      platform: 'windows',
      status: 'ok',
      configuration: configLabel,
      fingerprint: null,
      cacheKey: null,
      cacheHit: false,
      cacheSkipped: true,
      durationMs,
      startedAt,
      buildMachine: build.buildMachine,
      builtOn: build.builtOn,
    });
  } catch (error) {
    if (
      error instanceof WorkspaceProcessCleanupError &&
      slot &&
      !slot.unlimited &&
      slot.claim &&
      error.claims.includes(slot.claim)
    ) {
      retainSlot = true;
    }
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = errorCodeOf(error) ?? (signal.aborted ? 'STIM_CANCELLED' : undefined);
    const durationMs = Date.now() - buildStart;
    record.build = {
      ...build,
      state: 'failed',
      finishedAt: new Date().toISOString(),
      durationMs,
      error: message,
      ...(errorCode ? { errorCode } : {}),
    };
    record.supervisor = undefined;
    try {
      await writeWorkspaceStateAsync(root, { windows: record });
    } catch {}
    recordFinishedBuild(root, {
      platform: 'windows',
      status: 'failed',
      ...(errorCode ? { errorCode } : {}),
      configuration: configLabel,
      fingerprint: null,
      cacheKey: null,
      cacheHit: false,
      cacheSkipped: true,
      durationMs,
      startedAt,
      buildMachine: build.buildMachine,
      builtOn: build.builtOn,
      ledger: { message },
    });
    throw error;
  } finally {
    releaseBuildSlot(slot, retainSlot);
  }
}

export async function runWindows(
  context: StimContext,
  root: string,
  note: (line: string) => void = (line) => context.output('stderr', `${line}\n`),
  remoteFlag?: string,
  buildMachineFlag?: string,
  configurationFlag?: string,
): Promise<WindowsAppRecord> {
  refuseWindowsDeviceBackend(remoteFlag);
  const configuration = resolveWindowsConfiguration(configurationFlag);
  const configLabel = windowsConfigurationLabel(configuration);
  root = realpathSync(root);
  const { settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: runCancellationSignal(context) ?? context.signal,
  });
  const [shape] = settingShapeErrors(settings);
  if (shape) throw new Error(`${shape} ${SETTING_SHAPE_REMEDY}`);
  const selected = resolveBuildPlacement(buildMachineFlag);
  if (selected.failure) throw Object.assign(new Error(selected.failure.message), selected.failure);
  enforcePhase1WindowsBuildPlacement(selected.selected);
  const configuredRemote = settingValueAt(settings, 'windows.remote');
  const requestedRemote = remoteFlag ?? (typeof configuredRemote === 'string' ? configuredRemote : undefined);
  refuseWindowsDeviceBackend(requestedRemote);
  const plan = resolveWindowsAppPlan(root, settings, configuration);

  if (requestedRemote && requestedRemote !== 'local') {
    throw Object.assign(
      new Error(
        `Hosted Windows execution on "${requestedRemote}" is not yet enabled on this worker. Run stim windows locally on a Windows host, or wait for hosted Windows device-host support.`,
      ),
      {
        code: 'STIM_UNSUPPORTED',
        remedy: 'Run stim windows on a Windows machine with .NET or Cargo installed.',
      },
    );
  }
  if (process.platform !== 'win32') {
    throw Object.assign(
      new Error(
        'stim windows local runs require Windows. Configure a remote Windows machine with `stim remote add` once hosted Windows sessions are enabled, or run `stim windows --plan` to inspect the resolved plan.',
      ),
      {
        code: 'STIM_UNSUPPORTED',
        remedy: 'Run `stim windows --plan --json` off Windows, or run `stim windows` on a Windows host.',
      },
    );
  }
  if (!validHostedAppArguments(plan.arguments)) {
    throw new Error('windows.arguments is too large or contains NUL/line breaks.');
  }

  await ensureWorkspaceStorageAsync(root, context.signal);
  return withNativeBuildRun(
    context,
    root,
    { command: 'windows', platform: 'windows' },
    async (claim) => {
      const runSignal = runCancellationSignal(context);
      const buildSignal = runSignal ? AbortSignal.any([context.signal, runSignal]) : context.signal;
      const progress = startBuildProgress({ root, platform: 'windows', slot: 'default', claim, note });
      return withWorkspaceProcessLock(
        workspaceDir(root),
        'windows-launch',
        async () => {
          const previous = requiredWindowsRecord(root);
          if (!previous?.host) await stopWindowsAppHeld(root, context);
          await withConfigLockAsync(() => upsertProject(root, {}));
          await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, buildSignal);

          const appDir = join(windowsDir(root), 'app');
          const launchId = randomUUID();
          const runId = randomUUID();
          const startedAt = new Date().toISOString();
          const build: WindowsBuild = {
            state: 'running',
            startedAt,
            configuration: configLabel,
            buildMachine: selected.selected,
            builtOn: 'local',
          };
          const record: WindowsAppRecord = {
            launchId,
            runId,
            arguments: plan.arguments,
            product: plan.product,
            appDir,
            executable: plan.executable,
            build,
            supervisor: windowsProcess(process.pid),
          };
          await writeWorkspaceStateAsync(root, { windows: record }, buildSignal);

          await buildAndStageWindowsApp({
            context,
            signal: buildSignal,
            root,
            plan,
            configLabel,
            record,
            build,
            appDir,
            startedAt,
            progress,
            note,
          });

          if (buildSignal.aborted) {
            throw Object.assign(new Error('Windows build cancelled.'), {
              code: 'STIM_CANCELLED',
              remedy: 'Re-run `stim windows` when ready.',
            });
          }

          note(phaseLine('Launching', plan.product));
          progress.step('launch');
          const claims = [...operationState(context).declaring];
          const child = spawnDeclared(context, () =>
            getExecutor().spawn(process.execPath, [spawnEntry('windows-run'), root, record.launchId], {
              cwd: root,
              detached: true,
              windowsHide: true,
              stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
              env: { ...context.env, STIM_BACKGROUND_LAUNCH: '1' },
            }),
          );
          const supervisor = child.pid !== undefined ? windowsProcess(child.pid) : undefined;
          child.unref();
          const registered = await waitForWindowsRegistration(
            root,
            record.launchId,
            child,
            Date.now() + 30_000,
            (current) => {
              if (!supervisor || !sameProcessRecord(current.supervisor, supervisor)) {
                throw new Error('The Windows launch supervisor changed before handoff.');
              }
              for (const declared of claims) clearClaimChild(declared);
            },
          );
          if (!registered) {
            if (supervisor) {
              try {
                await stopWindowsProcesses([supervisor], WINDOWS_SUPERVISOR_EXIT_MS, context);
              } catch {}
            }
            throw new Error(`Windows app ${plan.product} did not register within 30s; see stim logs.`);
          }
          try {
            recordBuildPhase(root, 'windows', startedAt, 'launch', progress.durations().launch ?? 0);
          } catch {}
          return registered;
        },
        { external: true, ownerPurpose: 'run Windows app', signal: buildSignal, declareSpawnsFor: context },
      ).finally(() => progress.clear());
    },
    { write: note },
  );
}

function windowsOp(): Op {
  return defineOp({
    name: 'windows',
    description: 'Build and launch the owned Windows desktop app',
    options: {
      configuration: {
        flags: '--configuration <name>',
        description: 'Build configuration: Debug (default) or Release',
      },
      remote: {
        flags: '--remote <machine>',
        description: 'Run on a remote Windows machine (or local)',
      },
      remoteBuild: {
        flags: '--remote-build <machine>',
        description: 'Build placement: local, auto, remote, remote-only, or a build machine name',
      },
      plan: {
        flags: '--plan',
        description: 'Validate configuration and print the build plan without building or launching',
      },
      json: {
        flags: '--json',
        description: 'Output JSON',
      },
    },
    run: async ({ options }) => {
      const cliContext = processContext('');
      const root = findProjectRoot(cliContext.cwd);
      if (!root) {
        if (options.json) {
          cliContext.output('stdout', `${JSON.stringify({ ok: false, error: NO_PROJECT_REFUSAL })}\n`);
          exitCli(1);
          return;
        }
        throw noProjectRefusal(cliContext.cwd);
      }
      const remoteOpt = asOptionalString(options.remote);
      const remoteBuildOpt = asOptionalString(options.remoteBuild);
      const configurationOpt = asOptionalString(options.configuration);
      if (options.plan) {
        const planned = await planWindows(
          processContext(root, new AbortController().signal),
          root,
          remoteOpt,
          remoteBuildOpt,
          configurationOpt,
        );
        if (options.json) {
          cliContext.output('stdout', `${JSON.stringify(planned)}\n`);
        } else {
          cliContext.output(
            'stdout',
            `Windows plan: ${planned.product} (${planned.configuration})\n` +
              `  build:      ${planned.buildCommand.join(' ')}\n` +
              `  executable: ${planned.executable}\n` +
              `  machine:    ${planned.buildMachine}\n`,
          );
        }
        return;
      }
      const { value: record } = await runProcessOperation(root, (context) =>
        runWindows(
          context,
          root,
          (line) => context.output('stderr', `${line}\n`),
          remoteOpt,
          remoteBuildOpt,
          configurationOpt,
        ),
      );
      if (options.json) {
        cliContext.output(
          'stdout',
          `${JSON.stringify({
            platform: 'windows',
            product: record.product,
            launchId: record.launchId,
            executable: record.executable,
            appDir: record.appDir,
            build: record.build,
            pid: record.app?.pid ?? null,
          })}\n`,
        );
      } else {
        const pidText = record.app?.pid ? ` (pid ${record.app.pid})` : '';
        cliContext.output('stdout', `Started ${record.product}${pidText}.\n`);
      }
    },
  });
}

const windows: Op = windowsOp();
export default windows;
