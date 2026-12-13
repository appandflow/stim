import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_ROTATE_BYTES, type StimContext } from '@stim-cli/core';
import { validHostedAppArguments, type LinuxAppRecord, type LinuxBuild } from '@stim-cli/core/state';
import { automaticBuild } from '../build-placement.ts';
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
import { withWorkspaceProcessLock, WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import {
  crossesGitBoundary,
  linuxConfigurationLabel,
  resolveLinuxAppPlan,
  resolveLinuxConfiguration,
  type LinuxAppPlan,
} from '../integrations/linux-project.ts';
import { linuxPlacement, planLinux, refuseLinuxDeviceBackend } from '../linux/plan.ts';
import { linuxDir, linuxProcess, requiredLinuxRecord } from '../linux/state.ts';
import { stopLinuxAppHeld } from '../linux/stop.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { launchLinuxApp } from '../linux/launch.ts';
import { buildLinuxApp } from '../linux/build.ts';
import { offloadDesktop } from '../offload/desktop.ts';
import { desktopHost, placeHostedDesktop } from '../device-host/hosted-desktop.ts';
import { upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { ensureWorkspaceStorageAsync, workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { findProjectRoot, NO_PROJECT_REFUSAL, noProjectRefusal } from '../workspace/project.ts';
import { resolveProjectSettingsAsync, settingShapeErrors, SETTING_SHAPE_REMEDY } from '../workspace/settings.ts';
import { recordWorkspaceUseAsync, writeWorkspaceStateAsync } from '../workspace/workspace-state.ts';

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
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
    const writer = createNdjsonWriter(buildLogFile, { maxBytes: LOG_ROTATE_BYTES });
    try {
      const staged = await offloadDesktop('linux', root, plan, appDir, build, writer, progress, note, signal);
      if (staged) record.executable = staged;
      else {
        slot = await acquireBuildSlot({
          context,
          signal,
          automatic: automaticBuild(build.buildMachine ?? 'local'),
          root,
          logFile: buildLogFile,
          out: note,
          waitingFor: (info) => progress.waitingFor(info, 'build-slot'),
        });
        record.executable = await buildLinuxApp(context, signal, root, plan, appDir, writer, note, progress);
      }
    } finally {
      writer.close();
    }
    const durationMs = Date.now() - buildStart;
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
      offloadedTo: build.offloadedTo,
      offloadFallback: build.offloadFallback,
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
      offloadedTo: build.offloadedTo,
      offloadFallback: build.offloadFallback,
      ledger: { message },
    });
    throw error;
  } finally {
    releaseBuildSlot(slot, retainSlot);
  }
}

function checkLinuxHost(recorded: string | undefined, requested: string | undefined): void {
  if (recorded && recorded !== requested)
    throw new Error(`This Linux app runs on ${recorded}. Run stim stop before changing hosts.`);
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
  const { remote, buildMachine } = linuxPlacement(settings, remoteFlag, buildMachineFlag);
  const plan = resolveLinuxAppPlan(root, settings, configuration, context.env);
  if (process.platform !== 'linux' && (!remote || remote === 'local' || buildMachine === 'local')) {
    if (!remote || remote === 'local') checkLinuxHost(requiredLinuxRecord(root)?.host?.machine, undefined);
    throw Object.assign(
      new Error('stim linux local runs require Linux. Use --remote with a Linux host and enable remote builds.'),
      {
        code: 'STIM_UNSUPPORTED',
        remedy: 'Run stim linux --remote auto --remote-build auto or inspect the plan with --plan --json.',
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
          const machine = await desktopHost('linux', root, remote, buildMachine, buildSignal, previous?.host);
          checkLinuxHost(previous?.host?.machine, machine);
          await stopLinuxAppHeld(root, context);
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
            buildMachine,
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
          const registered = machine
            ? await placeHostedDesktop('linux', root, machine, record, buildSignal, note)
            : await launchLinuxApp(context, root, record);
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
        description: 'Launch placement: local, auto, remote, remote-only, or a Linux host name',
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
            ...(record.host ? { host: record.host, launched: record.hostLaunched } : {}),
          })}\n`,
        );
      } else {
        const pidText = record.app?.pid ? ` (pid ${record.app.pid})` : '';
        cliContext.output(
          'stdout',
          `Started ${record.product}${record.host ? ' on ' + record.host.machine : pidText}.\n`,
        );
      }
    },
  });
}

const linux: Op = linuxOp();
export default linux;
