import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_ROTATE_BYTES, type StimContext } from '@stim-cli/core';
import { validHostedAppArguments, type LinuxAppRecord, type LinuxBuild } from '@stim-cli/core/state';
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
import { getExecutor } from '../exec.ts';
import {
  crossesGitBoundary,
  linuxConfigurationLabel,
  parseCargoJsonMessage,
  prepareCmakeFileApiQuery,
  resolveLinuxAppPlan,
  resolveLinuxConfiguration,
  stageLinuxApp,
  verifyCargoBuiltExecutable,
  verifyCmakeBuiltExecutable,
  verifyMesonBuiltExecutable,
  type LinuxAppPlan,
} from '../integrations/linux-project.ts';
import { enforcePhase1LinuxBuildPlacement, planLinux, refuseLinuxDeviceBackend } from '../linux/plan.ts';
import { waitForLinuxRegistration } from '../linux/registration.ts';
import { linuxDir, linuxProcess, requiredLinuxRecord } from '../linux/state.ts';
import { LINUX_SUPERVISOR_EXIT_MS, stopLinuxAppHeld, stopLinuxProcesses } from '../linux/stop.ts';
import { createNdjsonWriter, logLines } from '../ndjson.ts';
import { clearClaimChild, markClaimChildPending, processGroupAlive } from '../ownership-claim.ts';
import { waitForGroupExit } from '../process-group-exit.ts';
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

const BUILD_KILL_GRACE_MS = 5000;
const BUILD_DRAIN_WAIT_MS = 5000;

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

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
  logFile: string,
  note: (line: string) => void,
  onStdoutLine?: (line: string) => boolean | void,
): Promise<void> {
  return withDrainingCancellation(context, signal, async () => {
    const writer = createNdjsonWriter(logFile, { maxBytes: LOG_ROTATE_BYTES });
    const [file, ...args] = command;
    if (!file) {
      writer.close();
      throw new Error('Linux build command is empty.');
    }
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
        () =>
          getExecutor().spawn(file, args, {
            cwd: root,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...context.env },
          }),
        { until: drainedPromise, forwardInterrupt: false, detached: true },
      );
    } catch (error) {
      writer.close();
      throw error;
    }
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
      writer.close();
    }
  });
}

async function buildAndStageLinuxApp({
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
  plan: LinuxAppPlan;
  configLabel: 'Debug' | 'Release';
  record: LinuxAppRecord;
  build: LinuxBuild;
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
    if (plan.configureCommand) {
      if (plan.kind === 'cmake' && plan.containmentDir) {
        prepareCmakeFileApiQuery(plan.containmentDir);
      }
      note(phaseLine('Configuring', `${plan.product} (${configLabel})`));
      await runBuildStep(context, signal, root, plan.configureCommand, buildLogFile, note);
      if (plan.kind === 'cmake' && plan.containmentDir && plan.buildTarget) {
        verifyCmakeBuiltExecutable(plan.containmentDir, plan.buildTarget, plan.executable);
      } else if (plan.kind === 'meson' && plan.containmentDir && plan.buildTarget) {
        verifyMesonBuiltExecutable(plan.containmentDir, plan.buildTarget, plan.executable);
      }
    }
    note(phaseLine('Building', `${plan.product} (${configLabel})`));
    progress.step('compile');
    if (plan.kind === 'cargo' && plan.cargoTarget) {
      const cargoMessages: Record<string, unknown>[] = [];
      await runBuildStep(
        context,
        signal,
        root,
        [...plan.buildCommand, '--message-format=json-render-diagnostics'],
        buildLogFile,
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
      await runBuildStep(context, signal, root, plan.buildCommand, buildLogFile, note);
    }
    const stagedExe = stageLinuxApp(root, plan.executable, appDir, plan.containmentDir);
    const durationMs = Date.now() - buildStart;
    record.executable = stagedExe;
    record.build = {
      ...build,
      state: 'ok',
      finishedAt: new Date().toISOString(),
      durationMs,
    };
    await writeWorkspaceStateAsync(root, { linux: record });
    recordFinishedBuild(root, {
      platform: 'linux',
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
      await writeWorkspaceStateAsync(root, { linux: record });
    } catch {}
    recordFinishedBuild(root, {
      platform: 'linux',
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

export async function runLinux(
  context: StimContext,
  root: string,
  note: (line: string) => void = (line) => context.output('stderr', `${line}\n`),
  remoteFlag?: string,
  buildMachineFlag?: string,
  configurationFlag?: string,
): Promise<LinuxAppRecord> {
  refuseLinuxDeviceBackend(remoteFlag);
  const configuration = resolveLinuxConfiguration(configurationFlag);
  const configLabel = linuxConfigurationLabel(configuration);
  root = realpathSync(root);
  if (context.cwd && crossesGitBoundary(root, context.cwd)) {
    throw Object.assign(new Error(NO_PROJECT_REFUSAL.message), NO_PROJECT_REFUSAL);
  }
  const { settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: runCancellationSignal(context) ?? context.signal,
  });
  const [shape] = settingShapeErrors(settings);
  if (shape) throw new Error(`${shape} ${SETTING_SHAPE_REMEDY}`);
  const selected = resolveBuildPlacement(buildMachineFlag);
  if (selected.failure) throw Object.assign(new Error(selected.failure.message), selected.failure);
  enforcePhase1LinuxBuildPlacement(selected.selected);
  const configuredRemote = settingValueAt(settings, 'linux.remote');
  const requestedRemote = remoteFlag ?? (typeof configuredRemote === 'string' ? configuredRemote : undefined);
  refuseLinuxDeviceBackend(requestedRemote);
  const plan = resolveLinuxAppPlan(root, settings, configuration, context.env);

  if (requestedRemote && requestedRemote !== 'local') {
    throw Object.assign(
      new Error(
        `Hosted Linux execution on "${requestedRemote}" is not yet enabled on this worker. Run stim linux locally on a Linux host, or wait for hosted Linux device-host support.`,
      ),
      {
        code: 'STIM_UNSUPPORTED',
        remedy: 'Run stim linux on a Linux machine with Cargo, Meson, or CMake installed.',
      },
    );
  }
  if (process.platform !== 'linux') {
    throw Object.assign(
      new Error(
        'stim linux local runs require Linux. Configure a remote Linux machine with `stim remote add` once hosted Linux sessions are enabled, or run `stim linux --plan` to inspect the resolved plan.',
      ),
      {
        code: 'STIM_UNSUPPORTED',
        remedy: 'Run `stim linux --plan --json` off Linux, or run `stim linux` on a Linux host.',
      },
    );
  }
  if (!validHostedAppArguments(plan.arguments)) {
    throw new Error('linux.arguments is too large or contains NUL/line breaks.');
  }

  await ensureWorkspaceStorageAsync(root, context.signal);
  return withNativeBuildRun(
    context,
    root,
    { command: 'linux', platform: 'linux' },
    async (claim) => {
      const runSignal = runCancellationSignal(context);
      const buildSignal = runSignal ? AbortSignal.any([context.signal, runSignal]) : context.signal;
      const progress = startBuildProgress({ root, platform: 'linux', slot: 'default', claim, note });
      return withWorkspaceProcessLock(
        workspaceDir(root),
        'linux-launch',
        async () => {
          const previous = requiredLinuxRecord(root);
          if (!previous?.host) await stopLinuxAppHeld(root, context);
          await withConfigLockAsync(() => upsertProject(root, {}));
          await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, buildSignal);

          const appDir = join(linuxDir(root), 'app');
          const launchId = randomUUID();
          const runId = randomUUID();
          const startedAt = new Date().toISOString();
          const build: LinuxBuild = {
            state: 'running',
            startedAt,
            configuration: configLabel,
            buildMachine: selected.selected,
            builtOn: 'local',
          };
          const record: LinuxAppRecord = {
            launchId,
            runId,
            arguments: plan.arguments,
            product: plan.product,
            appDir,
            executable: plan.executable,
            build,
            supervisor: linuxProcess(process.pid),
          };
          await writeWorkspaceStateAsync(root, { linux: record }, buildSignal);

          await buildAndStageLinuxApp({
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
            throw Object.assign(new Error('Linux build cancelled.'), {
              code: 'STIM_CANCELLED',
              remedy: 'Re-run `stim linux` when ready.',
            });
          }

          note(phaseLine('Launching', plan.product));
          progress.step('launch');
          const claims = [...operationState(context).declaring];
          const child = spawnDeclared(
            context,
            () =>
              getExecutor().spawn(process.execPath, [spawnEntry('linux-run'), root, record.launchId], {
                cwd: root,
                detached: true,
                stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
                env: { ...context.env, STIM_BACKGROUND_LAUNCH: '1' },
              }),
            { detached: true },
          );
          const supervisor = child.pid !== undefined ? linuxProcess(child.pid) : undefined;
          child.unref();
          const registered = await waitForLinuxRegistration(
            root,
            record.launchId,
            child,
            Date.now() + 30_000,
            (current) => {
              if (!supervisor || !sameProcessRecord(current.supervisor, supervisor)) {
                throw new Error('The Linux launch supervisor changed before handoff.');
              }
              for (const declared of claims) clearClaimChild(declared);
            },
          );
          if (!registered) {
            if (supervisor) {
              try {
                await stopLinuxProcesses([supervisor], LINUX_SUPERVISOR_EXIT_MS, context);
              } catch {}
            }
            throw new Error(`Linux app ${plan.product} did not register within 30s; see stim logs.`);
          }
          try {
            recordBuildPhase(root, 'linux', startedAt, 'launch', progress.durations().launch ?? 0);
          } catch {}
          return registered;
        },
        { external: true, ownerPurpose: 'run Linux app', signal: buildSignal, declareSpawnsFor: context },
      ).finally(() => progress.clear());
    },
    { write: note },
  );
}

function linuxOp(): Op {
  return defineOp({
    name: 'linux',
    description: 'Build and launch the owned Linux desktop app',
    options: {
      configuration: {
        flags: '--configuration <name>',
        description: 'Build configuration: Debug (default) or Release',
      },
      remote: {
        flags: '--remote <machine>',
        description: 'Run on a remote Linux machine (or local)',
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
      const foundRoot = findProjectRoot(cliContext.cwd);
      const root = foundRoot && !crossesGitBoundary(foundRoot, cliContext.cwd) ? foundRoot : null;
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
        const planned = await planLinux(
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
            `Linux plan: ${planned.product} (${planned.configuration})\n` +
              `  build:      ${planned.buildCommand.join(' ')}\n` +
              `  executable: ${planned.executable}\n` +
              `  machine:    ${planned.buildMachine}\n`,
          );
        }
        return;
      }
      const { value: record } = await runProcessOperation(root, (context) =>
        runLinux(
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
            platform: 'linux',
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

const linux: Op = linuxOp();
export default linux;
