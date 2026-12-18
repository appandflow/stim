import { randomBytes } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { isAbsolute, join, resolve } from 'node:path';
import { type StimContext, withAmbientContext } from '@stim-cli/core';
import {
  findProjectRoot,
  openLogDir,
  RUN_ID_ENV,
  validRunId,
  userHome,
  easMachineStateRoot,
} from '@stim-cli/core/state';
import { phaseLine } from '../command-output.ts';
import { stopWorkspaceNow } from '../commands/stop.ts';
import { runReload } from '../commands/reload.ts';
import { startDevServer } from '../commands/start.ts';
import { recordDiskFloorRefusal } from '../daemon/floor.ts';
import {
  findCommandWorkspaceAsync,
  findProjectRoot as findStartRoot,
  projectProblem,
  noProjectRefusal,
} from '../workspace/project.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import { recordWorkspaceUseAsync } from '../workspace/workspace-state.ts';
import { restoreLightenedDependencies } from '../workspace/lightened.ts';
import { readDoctorReport, repairDoctorReport } from '../commands/doctor.ts';
import { readRemoteList } from '../commands/remote.ts';
import { doctorIo } from '../offload/tailnet.ts';
import {
  parseLocationRequest,
  parsePermissionRequest,
  parsePushRequest,
  parseNetworkRequest,
  runDeviceTool,
} from '../commands/device-tools.ts';
import { recordDoctorCheck } from '../guide-status.ts';
import { executeGc, readGcReport, saveGcReportCache, sweepGcReport } from '../commands/gc.ts';
import { runGcThroughStimd } from '../daemon/client.ts';
import { gcItemTimeoutMs, validGcItem } from '../commands/gc/item.ts';
import { addWorktreeTarget, removeWorktreeTarget, warmWorktreeTarget } from '../commands/worktree.ts';
import { runReport, trackReportResource } from '../report-runtime.ts';
import { readWorkspaceLogs, followWorkspaceLogs } from '../engine/logs.ts';
import { readProjectStats } from '../engine/stats-report.ts';
import { buildAndroidOperation } from '../commands/android/build.ts';
import { runAndroidOperation } from '../commands/android.ts';
import { buildIosOperation } from '../commands/ios/build.ts';
import { runIosOperation } from '../commands/ios.ts';
import { buildMacosOperation } from '../commands/macos-build.ts';
import { runLinux } from '../commands/linux.ts';
import { planLinux } from '../linux/plan.ts';
import { runWindows } from '../commands/windows.ts';
import { planWindows } from '../windows/plan.ts';
import { runMacos } from '../commands/macos.ts';
import { runWeb } from '../commands/web.ts';
import { readIosBuildPlan } from '../commands/ios/next-build.ts';
import { readAndroidBuildPlan } from '../commands/android/next-build.ts';
import { isProjectPluginFailure } from '../integrations/ios-operation-scope.ts';
import { planMacos } from '../macos/plan.ts';
import { releaseWorkspaceLeasesAsync } from '../engine/device-lease.ts';
import { BuildSlotCapacityError } from '../engine/build-slots.ts';
import { ServiceError, startServices, stopServices } from '../services.ts';
import { validateDeviceSlot } from '../devices/device-slots.ts';
import type { FailArgs } from '../commands/ios/types.ts';
import { operationState } from '../engine/operation-state.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { getProject, refuseRelativeStimPaths } from '../workspace/config.ts';
import { runOperation, type Admission, type ApiOperation, type OperationRefusal } from '../run-operation.ts';
import { STIM_VERSION as version } from '../stim-version.ts';
import { ensureWorkspaceStorageAsync, workspaceLogsDir } from '../workspace/paths.ts';
import { ensureHomeIdentity } from '../workspace/home-identity.ts';
import { decodeSecret } from '@stim-cli/core/noise-session';
import { mutateSetting } from '../workspace/settings-write.ts';
import { readSettingsContext, readSettingsPayload, SettingsRefusal } from '../workspace/settings-payload.ts';
import {
  cacheProviderSettingError,
  resolveProjectSettingsAsync,
  settingShapeErrors,
  SETTING_SHAPE_REMEDY,
  inertSettingWarning,
  unknownSettingKeys,
} from '../workspace/settings.ts';
import { clientProjectRoot, StimError, verifiedClientProjectPath } from './facade.ts';
import type {
  StimBuildOptions,
  StimBuildResult,
  EngineClient,
  EngineOptions,
  EngineRunOptions,
  StimFailure,
  StimLogsOptions,
  StimReadOptions,
  StimPlanOptions,
  StimDoctorOptions,
  StimDoctorRepairOptions,
  StimDeviceUnlockOptions,
  StimDeviceToolOptions,
  StimMachineAccessOptions,
  EngineGcOptions,
  EngineServicesOptions,
  StimGcMutationOptions,
  StimGcItemOptions,
  StimSettingWriteOptions,
  StimRunResult,
  StimReloadOptions,
  StimReloadResult,
  StimStartOptions,
  StimStartResult,
  StimStopOptions,
  StimStopResult,
  StimWorktreeAddOptions,
  StimWorktreeWarmOptions,
  StimWorktreeRemoveOptions,
} from './types.ts';

/**
 * F3's per-op entry: runs the operation `name` of a client made from `ctx` (the options of `createStim`) with `args`,
 * in this build. Resolves the operation's result, or rejects a plain `{code, message, remedy, details}`, so a caller
 * of another build can wrap it in its own `StimError`.
 */
export async function runOp(name: string, args: unknown[], ctx: EngineOptions): Promise<unknown> {
  try {
    const client = createLocalStim(ctx, true);
    const op: unknown = name === 'projectRoot' ? undefined : Reflect.get(client, name);
    if (typeof op !== 'function')
      throw new StimError({
        code: 'STIM_BAD_ARG',
        message: `${name} is not an operation of stim ${version}.`,
        remedy: 'Run stim engine update, or call an operation this version has.',
      });
    return await Reflect.apply(op, client, args);
  } catch (error) {
    if (!(error instanceof StimError)) throw error;
    throw { code: error.code, message: error.message, remedy: error.remedy, details: error.details };
  }
}

const GC_LEVELS: readonly unknown[] = ['normal', 'high', 'critical'];

export function createLocalStim(options: EngineOptions, requirePathEvidence = false): EngineClient {
  const projectRoot = clientProjectRoot(options, ['buildCache', options.buildCache]);
  const supplied = requirePathEvidence
    ? options.lexicalProjectPath
    : (options.lexicalProjectPath ?? options.projectRoot);
  const lexicalStart =
    typeof supplied === 'string' && (!requirePathEvidence || isAbsolute(supplied))
      ? (verifiedClientProjectPath(supplied, projectRoot) ?? null)
      : null;
  const base = options.env ?? process.env;
  const home = options.home ?? (base.STIM_HOME || join(userHome(base), '.stim'));
  const clientContext = {
    ...options,
    projectRoot,
    env: {
      ...base,
      ...(options.home === undefined ? {} : { STIM_HOME: options.home }),
      ...(options.buildCache === undefined ? {} : { STIM_BUILD_CACHE: options.buildCache }),
      FORCE_COLOR: '0',
    },
  };
  const begin = (
    name: ApiOperation | null,
    signal: AbortSignal | undefined,
    cancelOnProgress = false,
    platform?: string,
  ): Operation => {
    const controller = cancelOnProgress ? new AbortController() : undefined;
    const abort = () => controller?.abort();
    if (controller) {
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    }
    const callback: Operation['callback'] = {};
    const output: StimContext['output'] = (stream, message) => {
      if ('error' in callback) return;
      try {
        options.onProgress?.({ stream, message: stripVTControlCharacters(message) });
      } catch (error) {
        callback.error = error;
        controller?.abort();
      }
    };
    const operation = operationContext(clientContext, home, output, controller?.signal ?? signal);
    if (controller) operationState(operation).abortOperation = abort;
    return {
      name,
      platform,
      lexicalStart,
      admission: options.admission ?? 'command',
      context: operation,
      callback,
      dispose: () => signal?.removeEventListener('abort', abort),
    };
  };
  const beginReport = (op: ApiOperation, signal: AbortSignal | undefined): Operation => {
    const operation = begin(op, signal, true);
    operation.context.env.STIM_HOME = clientContext.env.STIM_HOME;
    for (const name of ['AGENT_DEVICE_STATE_DIR', 'AGENT_DEVICE_CLAIMS_DIR', 'AGENT_DEVICE_IOS_RUNNER_LEASE_DIR']) {
      const directory = operation.context.env[name]?.trim();
      if (directory) operation.context.env[name] = resolve(operation.context.cwd, directory);
    }
    return operation;
  };
  const report = async <T>(
    name: ApiOperation,
    signal: AbortSignal | undefined,
    work: (context: StimContext) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> => {
    const operation = beginReport(name, signal);
    try {
      return await read(operation, (context) =>
        runReport(context, (request) => withAmbientContext(request, () => work(request)), timeoutMs),
      );
    } finally {
      operation.dispose();
    }
  };
  return {
    projectRoot,
    start: ({ signal, ...request }: StimStartOptions = {}) => {
      const operation = begin('start', signal, true);
      operation.context.env.STIM_HOME = clientContext.env.STIM_HOME;
      return lifecycle(operation, (context) => start(context, request));
    },
    identity: ({ signal }: StimReadOptions = {}) =>
      read(begin('identity', signal), (operation) => ensureHomeIdentity(operation.signal)),
    doctor: async ({ signal, platform, record }: StimDoctorOptions = {}) => {
      if (platform !== undefined && platform !== 'ios' && platform !== 'android')
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: 'platform must be ios or android.',
            remedy: 'Pass ios or android, or leave platform out.',
          }),
        );
      const result = await report('doctor', signal, (context) =>
        readDoctorReport(context, platform, version, false, lexicalStart),
      );
      if (record !== true) return result;
      return read(begin(null, signal), async (context) => {
        await recordDoctorCheck(result.project, platform, version, context.signal);
        return result;
      });
    },
    remoteMachines: ({ signal }: StimReadOptions = {}) =>
      report('remoteMachines', signal, (context) => readRemoteList(version, doctorIo(context), undefined, context)),
    repairDoctor: async ({ signal, platform, beforeRepair }: StimDoctorRepairOptions = {}) => {
      if (platform !== undefined && platform !== 'ios' && platform !== 'android')
        throw new StimError({
          code: 'STIM_BAD_ARG',
          message: 'platform must be ios or android.',
          remedy: 'Pass ios or android, or leave platform out.',
        });
      const result = await report(
        'repairDoctor',
        signal,
        (context) => repairDoctorReport(context, platform, version, beforeRepair, lexicalStart),
        120_000,
      );
      await read(begin(null, signal), (context) =>
        recordDoctorCheck(result.report.project, platform, version, context.signal),
      );
      return result;
    },
    unlockDevice: ({ signal, platform, slot, beforeUnlock }: StimDeviceUnlockOptions = {}) =>
      read(begin('unlockDevice', signal), async (context) => {
        if (platform !== undefined && platform !== 'ios' && platform !== 'android')
          throw new StimError({
            code: 'STIM_BAD_ARG',
            message: 'platform must be ios or android.',
            remedy: 'Pass ios or android, or leave platform out.',
          });
        if (slot !== undefined) validateDeviceSlot(slot);
        const root = findStartRoot(context.projectRoot);
        if (!root) throw new StimError(noProjectRefusal(context.projectRoot));
        beforeUnlock?.(root);
        context.signal.throwIfAborted();
        return releaseWorkspaceLeasesAsync(root, { platform, slot }, context.signal);
      }),
    deviceTool: ({ signal, request, slot, beforeTool }: StimDeviceToolOptions) => {
      signal?.throwIfAborted();
      if (slot !== undefined) validateDeviceSlot(slot);
      const parsed =
        request.tool === 'location'
          ? parseLocationRequest(request.platform, 'clear' in request ? { clear: request.clear } : { set: request.set })
          : request.tool === 'permission'
            ? parsePermissionRequest(request.platform, request.action, request.service)
            : request.tool === 'push'
              ? parsePushRequest(request.platform, { payload: request.payload })
              : parseNetworkRequest(request.platform, request.state);
      return report('deviceTool', undefined, async (context) => {
        const result = await runDeviceTool(
          parsed,
          {
            cwd: context.projectRoot,
            slot,
            beforeTool: (workspace) => {
              signal?.throwIfAborted();
              beforeTool?.(workspace);
            },
          },
          { out: () => {}, note: () => {} },
        );
        if ('code' in result) throw new StimError(result);
        return result;
      });
    },
    requestMachineAccess: async ({ signal, ticket }: StimMachineAccessOptions = {}) => {
      if (ticket !== undefined && (typeof ticket !== 'string' || !decodeSecret(ticket.trim())))
        throw new StimError({
          code: 'STIM_BAD_ARG',
          message: 'The setup ticket must encode 32 random bytes.',
          remedy: 'Pass the setup ticket exactly as it was printed, or leave ticket out.',
        });
      const result = await report(
        'requestMachineAccess',
        signal,
        (context) => {
          context.env.STIM_ACCESS_TICKET = ticket?.trim();
          return readDoctorReport(context, 'ios', version, true, lexicalStart);
        },
        120_000,
      );
      return read(begin(null, signal), async (context) => {
        await recordDoctorCheck(result.project, 'ios', version, context.signal);
        return result;
      });
    },
    plan: ({ signal, ...request }: StimPlanOptions) =>
      report('plan', signal, (context) => {
        const task = Promise.resolve().then(async () => {
          if (request.platform === 'macos' || request.platform === 'windows' || request.platform === 'linux') {
            try {
              if (request.platform !== 'macos') {
                const plan = request.platform === 'linux' ? planLinux : planWindows;
                const { platform, product, configuration, buildMachine, remote } = await plan(
                  context,
                  context.projectRoot,
                );
                return {
                  platform,
                  product,
                  configuration,
                  buildMachine,
                  remote,
                  cacheKey: null,
                  fingerprint: null,
                  cacheHit: false,
                  cacheSkipped: true,
                  basis: 0,
                  expectedMs: null,
                } as const;
              }
              return await planMacos(context, findStartRoot(context.projectRoot) ?? context.projectRoot);
            } catch (cause) {
              if (cause instanceof Error && 'reportCleanup' in cause) throw cause;
              context.signal.throwIfAborted();
              const code =
                cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
                  ? cause.code
                  : 'STIM_BAD_ARG';
              const remedy =
                cause instanceof Error && 'remedy' in cause && typeof cause.remedy === 'string'
                  ? cause.remedy
                  : request.platform === 'linux'
                    ? 'Check the Linux project settings with stim linux --plan.'
                    : request.platform === 'windows'
                      ? 'Check the Windows project settings with stim windows --plan.'
                      : 'Check the macOS project settings in stim guide macos.';
              throw new StimError({
                code,
                message: cause instanceof Error ? cause.message : String(cause),
                remedy,
              });
            }
          }
          if (request.platform !== 'ios' && request.platform !== 'android')
            throw new StimError({
              code: 'STIM_BAD_ARG',
              message: 'platform must be ios, android, macos, windows or linux.',
              remedy: 'Pass platform ios, android, macos, windows or linux.',
            });
          const selectors = { slot: validateDeviceSlot(request.slot) };
          const result = await (
            request.platform === 'ios'
              ? readIosBuildPlan(context, selectors, undefined, lexicalStart)
              : readAndroidBuildPlan(context, selectors, {}, lexicalStart)
          ).catch((error: unknown) => {
            if (!(error instanceof Error) || !isProjectPluginFailure(error) || context.signal.aborted) throw error;
            const text = (key: string) => {
              const value: unknown = Reflect.get(error, key);
              return typeof value === 'string' ? value : null;
            };
            throw new StimError({
              code: text('code') ?? 'STIM_NO_PROJECT',
              message: error.message,
              remedy: text('remedy'),
            });
          });
          context.signal.throwIfAborted();
          if ('platform' in result) return result;
          throw new StimError({ ...result.refusal, details: { lines: result.lines } });
        });
        trackReportResource(
          context,
          task.then(
            () => undefined,
            (cause: unknown) => {
              if (cause instanceof Error && 'reportCleanup' in cause) throw cause;
            },
          ),
          () => {},
        );
        return task;
      }),
    gc: ({ signal, pressure, measureBuildState, budgetMs, record, onPart }: EngineGcOptions = {}) => {
      if (pressure !== undefined && !GC_LEVELS.includes(pressure))
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: 'pressure must be normal, high or critical.',
            remedy: 'Pass pressure as normal, high or critical, or leave it out.',
          }),
        );
      return report(
        'gc',
        signal,
        async (context) => {
          const deps = { operation: context, easLedgerRoot: easMachineStateRoot(context.env) };
          if (record) {
            const { cache, payload } = await sweepGcReport(deps, onPart);
            saveGcReportCache(cache);
            return payload;
          }
          const result = await readGcReport({ pressure, measureBuildState }, deps);
          if ('code' in result) throw new StimError(result);
          return result;
        },
        budgetMs,
      );
    },
    collectGarbage: ({ signal, pressure }: StimGcMutationOptions = {}) => {
      if (pressure !== undefined && !GC_LEVELS.includes(pressure))
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: 'pressure must be normal, high or critical.',
            remedy: 'Pass pressure as normal, high or critical, or leave it out.',
          }),
        );
      const operation = beginReport('collectGarbage', signal);
      const request = { pressure, json: true, walkUnknown: false as const };
      return lifecycle(operation, (context) =>
        runReport(context, (bounded) =>
          withAmbientContext(bounded, () =>
            executeGc(
              request,
              { operation: bounded, easLedgerRoot: easMachineStateRoot(bounded.env) },
              (_stream, line) => bounded.output('stderr', `${line}\n`),
              (asked, gcOperation, onAction) =>
                withAmbientContext({ ...bounded }, () => runGcThroughStimd(asked, gcOperation, onAction)),
            ).then(({ payload, exitCode }) => {
              if ('code' in payload) throw new StimError(payload);
              return { report: payload, exitCode };
            }),
          ),
        ),
      );
    },
    deleteGarbageItem: ({ signal, item }: StimGcItemOptions) => {
      if (!validGcItem(item))
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: 'item names no cleanup item.',
            remedy:
              'Pass a cache dir, workspace-outputs, an archive id with an optional part, watchman, gradle-daemons, a runtime id or a system-image package.',
          }),
        );
      const operation = beginReport('deleteGarbageItem', signal);
      return lifecycle(operation, (context) =>
        runReport(
          context,
          (bounded) =>
            withAmbientContext({ ...bounded }, () =>
              runGcThroughStimd({ item, client: 'desktop' }, bounded).then((result) => {
                if (result.refusal) throw new StimError(result.refusal);
                return { results: result.results, exitCode: result.failures ? (1 as const) : (0 as const) };
              }),
            ),
          gcItemTimeoutMs(item),
        ),
      );
    },

    addWorktree: ({ signal, path, branch, commitish }: StimWorktreeAddOptions) => {
      const invalid = [
        ['path', path, true],
        ['branch', branch, false],
        ['commitish', commitish, false],
      ].find(([, value, required]) => (value === undefined ? required : typeof value !== 'string' || !value));
      if (invalid)
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: `${String(invalid[0])} must be a nonempty string.`,
            remedy: 'Pass path as a nonempty path, and branch and commitish as nonempty strings or leave them out.',
          }),
        );
      return lifecycle(beginReport('addWorktree', signal), (context) =>
        runReport(
          context,
          (bounded) =>
            withAmbientContext(bounded, () => {
              const task = addWorktreeTarget({ cwd: bounded.cwd, path, branch, commitish, operation: bounded });
              trackReportResource(
                bounded,
                task.then(
                  () => undefined,
                  (cause: unknown) => {
                    if (
                      cause instanceof WorkspaceProcessCleanupError ||
                      (cause instanceof Error && 'reportCleanup' in cause)
                    )
                      throw cause;
                  },
                ),
                () => {},
              );
              return task;
            }),
          90 * 60_000,
        ),
      );
    },
    warmWorktree: ({ signal, beforeWarm }: StimWorktreeWarmOptions = {}) =>
      lifecycle(beginReport('warmWorktree', signal), (context) =>
        runReport(
          context,
          (bounded) =>
            withAmbientContext(bounded, () => {
              const task = warmWorktreeTarget({ cwd: bounded.cwd, operation: bounded, beforeWarm });
              trackReportResource(
                bounded,
                task.then(
                  () => undefined,
                  (cause: unknown) => {
                    if (
                      cause instanceof WorkspaceProcessCleanupError ||
                      (cause instanceof Error && 'reportCleanup' in cause)
                    )
                      throw cause;
                  },
                ),
                () => {},
              );
              return task;
            }),
          90 * 60_000,
        ),
      ),
    removeWorktree: ({ signal, target, force, beforeRemove }: StimWorktreeRemoveOptions = {}) => {
      const invalid =
        target !== undefined && (typeof target !== 'string' || target.length === 0)
          ? 'target must be a nonempty path.'
          : force !== undefined && typeof force !== 'boolean'
            ? 'force must be a boolean.'
            : null;
      if (invalid)
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: invalid,
            remedy: 'Pass target as a nonempty path and force as a boolean, or leave them out.',
          }),
        );
      return lifecycle(beginReport('removeWorktree', signal), (context) =>
        runReport(context, (bounded) =>
          withAmbientContext(bounded, () => {
            let exitCode: 0 | 1 = 0;
            const task = removeWorktreeTarget(resolve(bounded.cwd, target ?? '.'), {
              force,
              beforeRemove,
              operation: bounded,
              output: {
                error: (line) => bounded.output('stderr', `${line}\n`),
                fail: () => {
                  exitCode = 1;
                },
              },
            }).then((removed) => ({ removed, exitCode }));
            trackReportResource(
              bounded,
              task.then(
                () => undefined,
                (cause: unknown) => {
                  if (
                    cause instanceof WorkspaceProcessCleanupError ||
                    (cause instanceof Error && 'reportCleanup' in cause)
                  )
                    throw cause;
                },
              ),
              () => {},
            );
            return task;
          }),
        ),
      );
    },
    settings: ({ signal }: StimReadOptions = {}) =>
      read(begin('settings', signal), async (operation) =>
        readSettingsPayload(
          await readSettingsContext(
            operation.projectRoot,
            { ...operation.env, STIM_HOME: clientContext.env.STIM_HOME },
            note(operation),
            operation.signal,
          ),
          operation.signal,
        ),
      ),
    setSetting: (key, value, { signal, scope, beforeWrite, source }: StimSettingWriteOptions = {}) =>
      read(begin('setSetting', signal), (operation) =>
        mutateSetting(
          { action: 'set', key, value, scope },
          {
            cwd: operation.projectRoot,
            env: { ...operation.env, STIM_HOME: clientContext.env.STIM_HOME },
            note: note(operation),
            signal: operation.signal,
            beforeWrite,
            source,
          },
        ),
      ),
    unsetSetting: (key, { signal, scope, beforeWrite, source }: StimSettingWriteOptions = {}) =>
      read(begin('unsetSetting', signal), (operation) =>
        mutateSetting(
          { action: 'unset', key, scope },
          {
            cwd: operation.projectRoot,
            env: { ...operation.env, STIM_HOME: clientContext.env.STIM_HOME },
            note: note(operation),
            signal: operation.signal,
            beforeWrite,
            source,
          },
        ),
      ),
    stats: ({ signal }: StimReadOptions = {}) =>
      read(
        begin('stats', signal),
        async (operation) =>
          (await readProjectStats(findProjectRoot(operation.projectRoot), operation.env, operation.signal)).report,
      ),
    logs: ({ signal, ...request }: StimLogsOptions = {}) =>
      read(begin('logs', signal), (operation) => readWorkspaceLogs(operation, request)),
    followLogs: ({ signal, ...request }, onRecord, onBackfill) => {
      const operation = begin('followLogs', signal);
      return read(operation, async (readContext) => {
        const stop = await followWorkspaceLogs(readContext, request, onRecord, onBackfill);
        if ('error' in operation.callback) stop();
        return stop;
      });
    },
    build: (({ signal, ...request }: StimBuildOptions) =>
      lifecycle(begin('build', signal, true, request.platform), (operation) =>
        build(operation, request, lexicalStart),
      )) as EngineClient['build'],
    run: (({ signal, ...request }: EngineRunOptions) =>
      lifecycle(
        begin('run', signal, true, request.platform),
        (operation) => run(operation, request, lexicalStart),
        request,
      )) as EngineClient['run'],
    services: ({ signal, action, name }: EngineServicesOptions) =>
      read(begin('services', signal), async (context) => {
        const root = context.projectRoot;
        if (!getProject(root))
          throw new StimError({
            code: 'STIM_NO_PROJECT',
            message: `No Stim workspace is registered at ${root}.`,
            remedy: 'Pass a workspace path from the status payload.',
          });
        await recordWorkspaceUseAsync(root, new Date(), context.env, context.projectRoot, context.signal);
        const serviceRun = { operation: context, signal: context.signal };
        try {
          return await (action === 'start'
            ? startServices(root, name, serviceRun)
            : stopServices(root, name, 'command', serviceRun));
        } catch (error) {
          if (error instanceof ServiceError || error instanceof BuildSlotCapacityError)
            throw new StimError({ code: error.code, message: error.message, remedy: error.remedy });
          throw error;
        }
      }),
    stop: ({ signal, ...request } = {}) =>
      read(begin('stop', signal), (operation) =>
        stopAt(operation, findStartRoot(operation.projectRoot) ?? operation.projectRoot, request),
      ),
    reload: async ({ signal, ...request }: StimReloadOptions = {}) => {
      const requestOperation = begin('reload', signal, true);
      try {
        return await read(requestOperation, (context) =>
          runReport(context, (operation) =>
            withAmbientContext(operation, () => {
              const result = reload(operation, request);
              trackReportResource(
                operation,
                result.then(
                  () => undefined,
                  () => undefined,
                ),
                () => {},
              );
              return result;
            }),
          ),
        );
      } finally {
        requestOperation.dispose();
      }
    },
    diagnostics({ signal, ...request } = {}) {
      if (request.tail !== undefined && (!Number.isSafeInteger(request.tail) || request.tail < 0)) {
        return Promise.reject(
          new StimError({
            code: 'STIM_BAD_ARG',
            message: 'tail must be a non-negative integer.',
            remedy: 'Pass tail as a whole number of records, 0 or more.',
          }),
        );
      }
      return read(begin('diagnostics', signal), async (operation) => {
        const directory = workspaceLogsDir(operation.projectRoot);
        if (request.tail === 0) return { directory, records: [] };
        const view = await openLogDir(directory, { signal: operation.signal });
        try {
          return {
            directory,
            records: await view.query({ tail: request.tail ?? 200, errorsOnly: request.errors ?? false }),
          };
        } finally {
          await view.close();
        }
      });
    },
  };
}

async function stopAt(
  operation: StimContext,
  root: string,
  request: Omit<StimStopOptions, 'signal'>,
): Promise<StimStopResult> {
  request.beforeStop?.(root);
  const logs = workspaceLogsDir(root);
  let result: Awaited<ReturnType<typeof stopWorkspaceNow>>;
  try {
    result = await stopWorkspaceNow({ root, slot: request.slot, report: note(operation), operation });
  } catch (error) {
    if (operation.signal.aborted) throw error;
    const failure = error as Partial<StimFailure>;
    throw new StimError({
      code: failure.code ?? 'STIM_RUN_FAILED',
      message: error instanceof Error ? error.message : String(error),
      remedy: failure.remedy ?? null,
      details: { logs, cause: failure.details },
    });
  }
  if ('refusal' in result) throw new StimError({ ...result.refusal, details: { logs, cause: result.remote } });
  return result;
}

/**
 * Stops the registered workspace `root` whose folder no longer exists, by its registry path, as `stop` does. Its
 * child processes run in the Stim home, since a missing folder cannot be their working directory.
 */
export function stopMissingWorkspace(
  root: string,
  { signal, env = process.env, onProgress, ...request }: StimStopOptions & Pick<EngineOptions, 'env' | 'onProgress'>,
): Promise<StimStopResult> {
  const home = env.STIM_HOME || join(userHome(env), '.stim');
  const callback: Operation['callback'] = {};
  const output: StimContext['output'] = (stream, message) => {
    if ('error' in callback) return;
    try {
      onProgress?.({ stream, message: stripVTControlCharacters(message) });
    } catch (error) {
      callback.error = error;
    }
  };
  const context = operationContext({ env: { ...env, FORCE_COLOR: '0' }, projectRoot: root }, home, output, signal);
  context.cwd = home;
  return read(
    { name: 'stop', platform: undefined, admission: 'none', context, callback, dispose: () => {} },
    (operation) => stopAt(operation, root, request),
  );
}

/** Pins an existing daemon for the duration of a CI job. */
export async function holdCIStimd(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  ownedInstance: string | null,
  signal?: AbortSignal,
): Promise<() => void> {
  const home = env.STIM_HOME || join(userHome(env), '.stim');
  const context: StimContext = {
    home,
    buildCache: null,
    projectRoot,
    cwd: projectRoot,
    env,
    runId: 'ci',
    signal: signal ?? new AbortController().signal,
    output: () => {},
  };
  return withAmbientContext(context, async () =>
    (await import('../daemon/client.ts')).holdExistingStimd(ownedInstance, signal, env),
  );
}

function operationContext(
  client: EngineOptions & { env: NodeJS.ProcessEnv; projectRoot: string },
  home: string,
  output: StimContext['output'],
  signal: AbortSignal | undefined,
): StimContext {
  const runId = validRunId(client.env[RUN_ID_ENV]) ?? randomBytes(6).toString('hex');
  return {
    home,
    buildCache: client.buildCache ?? null,
    projectRoot: client.projectRoot,
    cwd: client.projectRoot,
    runId,
    env: { ...client.env, STIM_HOME: home, [RUN_ID_ENV]: runId },
    signal: signal ?? new AbortController().signal,
    output,
  };
}

interface Operation {
  /** The client method this operation runs; null for a later step of one that already passed `runOperation`. */
  name: ApiOperation | null;
  platform: string | undefined;
  lexicalStart?: string | null;
  admission: Admission;
  context: StimContext;
  /** The first exception the client's onProgress threw; output stops at it and the operation rejects with it. */
  callback: { error?: unknown };
  dispose(): void;
}

async function read<T>(
  { name, platform, lexicalStart, admission, context, callback }: Operation,
  operation: (context: StimContext, projectRefusal?: OperationRefusal) => Promise<T>,
): Promise<T> {
  const { signal } = context;
  if (signal.aborted) throw cancelled();
  let result: T;
  try {
    refuseRelativeStimPaths(context.env);
    result = await withAmbientContext(context, async () => {
      const entered = await runOperation({
        caller: 'api',
        operation: name,
        platform,
        admission,
        cwd: context.projectRoot,
        lexicalStart,
        env: context.env,
      });
      if ('refusal' in entered) {
        if (entered.refusal.code === 'STIM_NO_PROJECT') return operation(context, entered.refusal);
        throw new StimError(entered.refusal);
      }
      const state = operationState(context);
      const previousOpToken = state.stimdOpToken;
      if (entered.opToken) state.stimdOpToken = entered.opToken;
      const cancel = () => entered.end?.();
      context.signal.addEventListener('abort', cancel, { once: true });
      if (context.signal.aborted) cancel();
      try {
        return await operation(context);
      } finally {
        context.signal.removeEventListener('abort', cancel);
        state.stimdOpToken = previousOpToken;
        entered.end?.();
      }
    });
  } catch (error) {
    const cleanupUnresolved =
      error instanceof Error &&
      ('reportCleanup' in error || ('code' in error && error.code === 'STIM_CLAIM_UNAVAILABLE'));
    if ('error' in callback && !cleanupUnresolved) throw callback.error;
    if (signal.aborted && !cleanupUnresolved) throw cancelled();
    if (error instanceof StimError) throw error;
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('STIM_')) {
      const remedy =
        error instanceof SettingsRefusal
          ? error.remedy
          : (cleanupUnresolved || error.code === 'STIM_DAEMON_UNAVAILABLE') &&
              'remedy' in error &&
              typeof error.remedy === 'string'
            ? error.remedy
            : null;
      throw new StimError(
        { code: error.code, message: error.message, remedy },
        cleanupUnresolved ? { cause: error } : undefined,
      );
    }
    throw error;
  }
  if ('error' in callback) throw callback.error;
  if (signal.aborted) throw cancelled();
  return result;
}

function note(operation: StimContext): (line: string) => void {
  return (line) => operation.output('stderr', `${line}\n`);
}

function cancelled(): StimError {
  return new StimError({ code: 'STIM_CANCELLED', message: 'The Stim operation was cancelled.' });
}

async function lifecycle<T>(
  operation: Operation,
  work: (context: StimContext) => Promise<T>,
  runOptions?: EngineRunOptions,
): Promise<T> {
  try {
    return await read(operation, async (context, projectRefusal) => {
      const logs = workspaceLogsDir(context.projectRoot);
      try {
        if (projectRefusal) {
          if (!runOptions) throw Object.assign(new Error(projectRefusal.message), projectRefusal);
          validateRunOptions(runOptions);
          if (runOptions.platform === 'ios' || runOptions.platform === 'android') validateDeviceSlot(runOptions.slot);
          const output = note(context);
          output(phaseLine('error', `${projectRefusal.code}: ${projectRefusal.message}`));
          output(phaseLine('remedy', projectRefusal.remedy));
          throw new StimError({ ...projectRefusal, details: projectRefusal });
        }
        return await work(context);
      } catch (error) {
        const failure = error as Partial<StimFailure>;
        throw new StimError(
          {
            code: failure?.code ?? 'STIM_RUN_FAILED',
            message: error instanceof Error ? error.message : String(error),
            remedy: failure?.remedy ?? null,
            details: {
              logs,
              cause:
                error instanceof WorkspaceProcessCleanupError
                  ? { retainedClaimRoots: [...new Set(error.claims.map((claim) => claim.root))] }
                  : failure?.details,
            },
          },
          { cause: error instanceof StimError && !('reportCleanup' in error) ? (error.cause ?? error) : error },
        );
      }
    });
  } finally {
    operation.dispose();
  }
}

async function start(context: StimContext, options: StimStartOptions): Promise<StimStartResult> {
  if (options.waitSeconds !== undefined && (!Number.isSafeInteger(options.waitSeconds) || options.waitSeconds <= 0)) {
    throw new StimError({
      code: 'STIM_BAD_ARG',
      message: 'waitSeconds must be a positive whole number.',
      remedy: 'Pass waitSeconds as a whole number of seconds above 0, or leave it out.',
    });
  }
  const root = findStartRoot(context.projectRoot);
  if (!root) throw new StimError(noProjectRefusal(context.projectRoot));
  const lightened = await restoreLightenedDependencies(root, context);
  if (lightened) throw new StimError(lightened);
  const problem = projectProblem(root, 'dev-server');
  if (problem) throw new StimError({ code: 'STIM_NO_PROJECT', ...problem });
  options.beforeStart?.(root);
  context.signal.throwIfAborted();
  const startContext = { ...context, projectRoot: root };
  operationState(startContext).stimdOpToken = operationState(context).stimdOpToken;
  return withAmbientContext(startContext, async () => {
    const { context: settingsContext, settings } = await resolveProjectSettingsAsync(root, {
      env: context.env,
      signal: context.signal,
    });
    const shapeErrors = settingShapeErrors(settings);
    if (shapeErrors.length) {
      throw new StimError({ code: 'STIM_BAD_ARG', message: shapeErrors.join('\n'), remedy: SETTING_SHAPE_REMEDY });
    }
    for (const key of unknownSettingKeys(settings)) note(context)(inertSettingWarning(key));
    const cacheError = cacheProviderSettingError(settings);
    if (cacheError) note(context)(`Warning: ${cacheError} No cache provider is used.`);
    await ensureWorkspaceStorageAsync(root, context.signal);
    await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, context.signal);
    const result = await startDevServer({
      root,
      settings,
      settingsContext,
      waitSeconds: options.waitSeconds,
      remote: options.remote,
      resetCache: options.resetCache,
      out: (line) => context.output('stdout', `${line}\n`),
      note: note(context),
    });
    if (!result.ok) {
      for (const line of result.lines) note(context)(line);
      if (!context.signal.aborted) recordDiskFloorRefusal('start', result.error.code);
      throw new StimError({
        ...result.error,
        details: {
          lines: result.lines,
          ...(result.retainedClaimRoots ? { retainedClaimRoots: result.retainedClaimRoots } : {}),
        },
      });
    }
    return result.facts;
  });
}

async function reload(context: StimContext, options: StimReloadOptions): Promise<StimReloadResult> {
  if (options.platform !== undefined && !['ios', 'android', 'web'].includes(options.platform)) {
    throw new StimError({
      code: 'STIM_BAD_ARG',
      message: 'platform must be ios, android or web.',
      remedy: 'Pass ios, android or web, or leave platform out.',
    });
  }
  const root = await findCommandWorkspaceAsync(
    context.projectRoot,
    (cwd) => repoRootAsync(cwd, { env: context.env, signal: context.signal }),
    note(context),
  );
  context.signal.throwIfAborted();
  if (!root)
    throw new StimError({
      code: 'STIM_NO_PROJECT',
      message: `No Stim environment is registered for ${context.projectRoot}.`,
      remedy: 'Run stim start first.',
    });
  options.beforeReload?.(root);
  context.signal.throwIfAborted();
  await recordWorkspaceUseAsync(root, new Date(), context.env, context.projectRoot, context.signal);
  const result = await runReload({ root, platform: options.platform, signal: context.signal });
  if (!result.ok) throw new StimError(result.error);
  return result.facts;
}

async function build(
  context: StimContext,
  options: StimBuildOptions,
  lexicalStart?: string | null,
): Promise<StimBuildResult> {
  const root = context.projectRoot;
  switch (options.platform) {
    case 'ios':
      return { platform: 'ios', facts: await buildIosOperation(context, root, options, lexicalStart) };
    case 'android':
      return { platform: 'android', facts: await buildAndroidOperation(context, root, options, {}, lexicalStart) };
    case 'macos':
      return { platform: 'macos', facts: await buildMacosOperation(context, root, options) };
    default:
      throw new StimError({
        code: 'STIM_BAD_ARG',
        message: 'Unknown Stim build platform.',
        remedy: 'Pass platform ios, android or macos.',
      });
  }
}

function validateRunOptions(options: EngineRunOptions): void {
  const simulatorOnly = options.recordedBuild ? 'recordedBuild' : options.cleanAppState ? 'cleanAppState' : null;
  if (simulatorOnly && 'device' in options && options.device !== undefined)
    throw new StimError({
      code: 'STIM_BAD_ARG',
      message: `${simulatorOnly} applies to a simulator or emulator, not a physical device.`,
      remedy: `Drop device, or run without ${simulatorOnly}.`,
    });
}

async function run(
  context: StimContext,
  options: EngineRunOptions,
  lexicalStart?: string | null,
): Promise<StimRunResult> {
  validateRunOptions(options);
  const root = context.projectRoot;
  switch (options.platform) {
    case 'ios': {
      let error: FailArgs | undefined;
      const result = await runIosOperation(
        context,
        root,
        options,
        {},
        (failure) => {
          error = failure;
        },
        lexicalStart,
      );
      if (!result)
        throw new StimError({
          code: error?.code ?? 'STIM_RUN_FAILED',
          message: error?.message ?? 'The iOS run failed.',
          remedy: error?.remedy,
          details: error,
        });
      return { platform: 'ios', facts: result.facts };
    }
    case 'android': {
      const result = await runAndroidOperation(context, root, options, lexicalStart);
      if (!result.ok || !result.facts)
        throw new StimError({
          code: result.error?.code ?? 'STIM_RUN_FAILED',
          message: result.error?.message ?? 'The Android run failed.',
          remedy: result.error?.remedy,
          details: result.error,
        });
      return { platform: 'android', facts: result.facts };
    }
    case 'macos': {
      const record = await runMacos(
        context,
        root,
        note(context),
        options.remote,
        options.remoteBuild,
        options.configuration,
      );
      return {
        platform: 'macos',
        facts: {
          product: record.product,
          bundle: record.bundle,
          bundleId: record.bundleId,
          executable: record.executable,
          pid: record.app?.pid ?? null,
          launched: record.hostLaunched ?? record.app !== undefined,
          build: record.build,
          logs: { dir: workspaceLogsDir(root) },
        },
      };
    }
    case 'windows':
    case 'linux': {
      const runApp = options.platform === 'linux' ? runLinux : runWindows;
      const record = await runApp(
        context,
        root,
        note(context),
        options.remote,
        options.remoteBuild,
        options.configuration,
      );
      return {
        platform: options.platform,
        facts: {
          product: record.product,
          appDir: record.appDir,
          executable: record.executable,
          pid: record.app?.pid ?? null,
          launched: record.hostLaunched ?? record.app !== undefined,
          build: record.build,
          logs: { dir: workspaceLogsDir(root) },
        },
      };
    }
    case 'web': {
      const result = await runWeb({ root, headed: options.headed ?? false, note: note(context), context });
      if (!result.ok) throw new StimError(result.error);
      if (result.remedy) note(context)(result.remedy);
      return { platform: 'web', facts: result.facts };
    }
    default:
      throw new StimError({
        code: 'STIM_BAD_ARG',
        message: 'Unknown Stim platform.',
        remedy: 'Pass platform ios, android, macos, windows, linux or web.',
      });
  }
}
