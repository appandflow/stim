import chalk from 'chalk';
import { scopedIosOperation } from '../../integrations/ios-operation-scope.ts';
import type { ClaimHandle } from '../../ownership-claim.ts';
import { withDrainingCancellation } from '../../engine/operation-state.ts';
import type { PlatformBuildOptions } from '@stim-cli/core/protocol';
import { constants, promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hostSimulatorArch, type StimContext } from '@stim-cli/core';
import { phaseLine } from '../../command-output.ts';
import { listIosRuntimes, pickDefaultIosCreation } from '../../devices/ios.ts';
import { workspaceShareURL } from '../../devices/stim-desktop.ts';
import { acquireBuildLock, releaseBuildLock, waitForBuild } from '../../engine/build-lock.ts';
import { acquireBuildSlot, releaseBuildSlot } from '../../engine/build-slots.ts';
import { recordFinishedBuild, startBuildProgress, tapBuildLog } from '../../engine/build-progress.ts';
import { artifactErrorCode, settleArtifactCleanup, unresolvedCleanup } from '../../engine/acquire-artifact.ts';
import type { CompilationCacheActivity } from '../../engine/build-facts.ts';
import { COMPILATION_CACHE_NOT_RUN, readBundleId } from '../../engine/xcode.ts';
import { ledgerCompilerCache } from '../../engine/build-ledger.ts';
import { runCancellationSignal, withNativeBuildRun } from '../../engine/native-run.ts';
import { cancelledError, throwIfCancelled } from '../../cancellation.ts';
import { checkEasAuth, resolveRemote, uploadRemote } from '../../engine/remote-cache.ts';
import { createRunRecorder, readRunEstimates, recordRunStats, statsProjectKey } from '../../engine/stats.ts';
import { projectRegistry } from '../../integrations/projects.ts';
import { createNdjsonWriter } from '../../ndjson.ts';
import { artifactCachePolicy, optimizationBuildProfile } from '../../optimizations.ts';
import { setRemoteLogSink } from '../../remote-log.ts';
import { admissionLimits, getProject, upsertProject, withConfigLockAsync } from '../../workspace/config.ts';
import { workspaceDir, workspaceLogsDir } from '../../workspace/paths.ts';
import {
  resolveCacheProviderConfig,
  resolveProjectSettingsAsync,
  SETTING_SHAPE_REMEDY,
} from '../../workspace/settings.ts';
import { recordWorkspaceUseAsync } from '../../workspace/workspace-state.ts';
import { ensureWorkspaceStorageSafely } from '../native-runtime.ts';
import { isEasBuildFailure, resolveEasDevelopmentBuild } from '../../engine/eas-build.ts';
import { acquireIosArtifact, type PreparedIosArtifact } from './artifact.ts';
import { DEFAULT_DEPS } from './dependencies.ts';
import { pruneArtifactCopies, recordBuild, recordedBuildKey } from '../../engine/recorded-build.ts';
import { lastBuildRecord } from './result.ts';
import {
  iosProjectPathError,
  moduleIosBuildHostRefusal,
  resolveConfiguration,
  resolveDeviceType,
  resolveIosBuildSetup,
  resolveRuntime,
  resolveSchemeSelection,
  simulatorBuildArch,
} from './support.ts';
import { detectIsExpo } from '../../workspace/project-files.ts';

export type IosBuildOptions = Omit<Extract<PlatformBuildOptions, { platform: 'ios' }>, 'platform'> & {
  /** Downloads this EAS profile's completed development build instead of compiling; not part of the Desktop transport. */
  easProfile?: string;
};

export interface IosBuildFacts {
  /** Owned simulator app, retained until a build replaces its recorded build or the worktree is removed. */
  appPath: string;
  bundleId: string | null;
  configuration: string;
  scheme: string | null;
  arch: 'arm64' | 'x86_64' | null;
  cacheKey: string | null;
  cacheHit: string | boolean;
  cacheSkipped: boolean;
  buildMachine: string;
  builtOn: string | null;
  compilationCache: CompilationCacheActivity;
  durationMs: number;
  logs: { dir: string };
  links: { workspace: string };
}

export async function buildIosOperation(
  context: StimContext,
  root: string,
  options: IosBuildOptions,
  lexicalStart?: string | null,
): Promise<IosBuildFacts> {
  const note = (line: string) => context.output('stderr', `${line}\n`);
  const selected = projectRegistry.selectIos(root, lexicalStart);
  if ('problem' in selected)
    throw Object.assign(new Error(selected.problem.message), {
      code: 'STIM_NO_PROJECT',
      remedy: selected.problem.remedy,
    });
  const { context: settingsContext, settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: runCancellationSignal(context) ?? context.signal,
  });
  const projectPathError = iosProjectPathError(settings, root, () => detectIsExpo(root));
  if (projectPathError)
    throw Object.assign(new Error(projectPathError), { code: 'STIM_BAD_ARG', remedy: SETTING_SHAPE_REMEDY });
  const builtIn = selected.iosModulePackage ? null : await selected.load(settings);
  const setup = resolveIosBuildSetup(
    options.remoteBuild,
    settings,
    (label, message) => note(phaseLine(label, message)),
    context.env,
  );
  if (!setup.ok) {
    const { failure } = setup;
    throw Object.assign(new Error(failure.message ?? failure.code), failure, { details: failure });
  }
  const { buildMachine, optimizations } = setup;
  const configuration = options.easProfile !== undefined ? null : resolveConfiguration(options.configuration, settings);
  const buildScheme = resolveSchemeSelection(options, settings);
  const validateScheme = async (integration: Awaited<ReturnType<typeof selected.load>>) => {
    const problem = await integration.schemeProblem(buildScheme, configuration);
    if (problem) throw Object.assign(new Error(problem.message ?? problem.code), problem);
  };
  if (builtIn) await validateScheme(builtIn);
  if (options.arch !== undefined && !['arm64', 'x86_64', 'all'].includes(options.arch))
    throw Object.assign(new Error('iOS build arch must be arm64, x86_64 or all.'), { code: 'STIM_BAD_ARG' });
  const arch =
    options.arch === 'all'
      ? null
      : (options.arch ?? simulatorBuildArch({ physical: false, remoteArch: null, hostArch: hostSimulatorArch() }));
  const phase = (label: unknown, line: string) => note(phaseLine(label, line));
  await ensureWorkspaceStorageSafely(root, { note });
  return withDrainingCancellation(context, context.signal, () =>
    withNativeBuildRun(
      context,
      root,
      { command: 'build', platform: 'ios' },
      scopedIosOperation(context, async (scope, claim: ClaimHandle) => {
        const integration = builtIn ?? (await selected.load(settings, scope));
        if (!builtIn) await validateScheme(integration);
        const cache = artifactCachePolicy(
          optimizations,
          options.buildCache !== false,
          integration.runtimeKind(configuration) === 'embedded-js',
        );
        await withConfigLockAsync(() => {
          if (!getProject(root)) upsertProject(root, {});
        });
        await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, context.signal);
        const started = Date.now();
        const startedAt = new Date(started).toISOString();
        const progress = startBuildProgress({ root, platform: 'ios', slot: 'default', claim, note });
        const logs = workspaceLogsDir(root);
        const logFile = join(logs, 'build-artifact-ios.ndjson');
        const writer = tapBuildLog(
          createNdjsonWriter(logFile, { truncate: true, fields: { platform: 'ios' } }),
          progress,
        );
        setRemoteLogSink(context, (entry) => writer.write(entry));
        const projectKey = statsProjectKey({
          root,
          commonDir: settingsContext.gitCommonDir,
          repoRoot: settingsContext.repoRoot,
        });
        const stats = createRunRecorder({
          platform: 'ios',
          write: recordRunStats,
          now: Date.now,
          note,
          phases: () => progress.durations(),
          deviceSetup: () => false,
          incremental: () => progress.incrementalKnown(),
        });
        stats.setProject(projectKey);
        progress.estimate(projectKey);
        const easBuild = await resolveEasDevelopmentBuild({
          context,
          root,
          platform: 'ios',
          profile: options.easProfile,
          note,
          isExpo: integration.isExpo,
          physical: false,
          selectors: [options.scheme, options.configuration],
          buildCache: options.buildCache,
          env: context.env,
          signal: runCancellationSignal(context) ?? context.signal,
        });
        if (isEasBuildFailure(easBuild))
          throw Object.assign(new Error(easBuild.message ?? easBuild.code), easBuild, { details: easBuild });
        let artifact: PreparedIosArtifact | undefined;
        let artifactFailure: unknown;
        let directory: string | undefined;
        let built: IosBuildFacts | null = null;
        let compilation: CompilationCacheActivity = COMPILATION_CACHE_NOT_RUN;
        let failureAfterCleanup: ReturnType<typeof cancelledError> | null = null;
        const finish = (status: string, appPath?: string, errorCode?: string, message?: string) => {
          try {
            recordFinishedBuild(
              root,
              lastBuildRecord({
                ledger: { scheme: buildScheme, message, compilerCache: ledgerCompilerCache(compilation) },
                startedAt,
                status,
                appPath,
                errorCode,
                configuration,
                durationMs: Date.now() - started,
                fingerprint: artifact?.cache.identity?.fingerprint,
                cacheKey: artifact?.cache.identity?.key,
                cacheHit: artifact?.cache.hit,
                cacheSkipped: artifact ? !artifact.cache.readEnabled : !cache.read,
                bundleId: artifact?.bundleId,
                buildMachine,
                builtOn: artifact?.cache.builtOn,
                offloadedTo: artifact?.cache.offloadedTo,
                offloadFallback: artifact?.cache.offloadFallback,
                offloadReason: artifact?.cache.offloadReason,
              }),
              { artifactOnly: true },
            );
          } catch (error) {
            note(phaseLine('state', `could not record the build: ${(error as Error)?.message || error}`));
          }
        };
        try {
          const acquired = await acquireIosArtifact(
            {
              context,
              root,
              logFile,
              configuration,
              buildMachine,
              physical: false,
              recipe: integration.artifact({
                operation: context,
                root,
                logFile,
                configuration,
                buildScheme,
                buildProfile: optimizationBuildProfile('ios', optimizations),
                target: {
                  udid: null,
                  destination: 'generic/platform=iOS Simulator',
                  sdk: 'iphonesimulator',
                  arch,
                  keyArch: arch,
                  offloadRuntime: () => {
                    const runtimes = listIosRuntimes();
                    return (
                      pickDefaultIosCreation([], runtimes, {
                        deviceType: resolveDeviceType(null, settings) ?? undefined,
                        runtime: resolveRuntime(null, settings) ?? undefined,
                      })?.runtimeId ??
                      runtimes.toSorted((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0]
                        ?.identifier ??
                      null
                    );
                  },
                  ...(arch ? { hostedArchitecture: arch } : {}),
                  offloadRefusal: null,
                },
                device: null,
                optimizations: optimizations.ios,
                easProfile: options.easProfile,
                cache,
                phase,
                note,
                logWriter: () => writer,
                estimates: () => readRunEstimates({ projectKey, platform: 'ios' }),
                step: progress.step,
                setPodsMs: (ms) => stats.setPodsMs(ms),
              }),
              cache: {
                policy: cache,
                providerConfig: resolveCacheProviderConfig(settingsContext),
                disabledByFlag: options.buildCache === false,
              },
              easBuild,
              maxBuilds: admissionLimits().maxBuilds,
              progress: {
                phase,
                note,
                logWriter: () => writer,
                stats,
                step: progress.step,
                miss: progress.miss,
                hit: progress.hit,
                place: progress.place,
                waitingOn: progress.waitingOn,
                waitingFor: progress.waitingFor,
                incremental: progress.incremental,
              },
            },
            {
              loadCacheProvider: async (input) => (await import('@stim-cli/cache')).loadCacheProvider(input),
              localBuildHostRefusal:
                selected.iosModulePackage && !integration.offloads
                  ? moduleIosBuildHostRefusal(DEFAULT_DEPS.hostPlatform())
                  : null,
              checkEasAuth,
              resolveRemote,
              uploadRemote,
              acquireBuildLock,
              releaseBuildLock,
              waitForBuild,
              acquireBuildSlot,
              releaseBuildSlot,
              now: Date.now,
            },
          );
          compilation = acquired.ok ? acquired.artifact.cache.compilation : acquired.compilationCache;
          if (!acquired.ok)
            throw Object.assign(new Error(acquired.failure.message ?? 'The iOS build failed.'), acquired.failure);
          artifact = acquired.artifact;
          artifact.bundleId ??= (await readBundleId(artifact.path)) ?? (await integration.bundleId());
          throwIfCancelled(runCancellationSignal(context), 'iOS build');
          const artifacts = join(workspaceDir(root), 'artifacts');
          await fs.mkdir(artifacts, { recursive: true });
          directory = await fs.mkdtemp(join(artifacts, 'ios-'));
          const appPath = join(directory, basename(artifact.path));
          await fs.cp(artifact.path, appPath, {
            recursive: true,
            verbatimSymlinks: true,
            mode: constants.COPYFILE_FICLONE,
            filter: () => {
              throwIfCancelled(runCancellationSignal(context), 'iOS build');
              return true;
            },
          });
          throwIfCancelled(runCancellationSignal(context), 'iOS build');
          await artifact.completeUploads();
          const links = {
            workspace: await workspaceShareURL(
              root,
              { platform: 'ios' },
              runCancellationSignal(context) ?? context.signal,
            ),
          };
          throwIfCancelled(runCancellationSignal(context), 'iOS build');
          built = {
            appPath,
            bundleId: artifact.bundleId,
            configuration: configuration ?? 'Debug',
            scheme: buildScheme ?? null,
            arch,
            cacheKey: artifact.cache.identity?.key ?? null,
            cacheHit: artifact.cache.hit,
            cacheSkipped: !artifact.cache.readEnabled,
            buildMachine,
            builtOn: artifact.cache.builtOn ?? null,
            compilationCache: artifact.cache.compilation,
            durationMs: Date.now() - started,
            logs: { dir: logs },
            links,
          };
        } catch (error) {
          artifactFailure = error;
          const cleanup = unresolvedCleanup(error);
          const failure =
            !cleanup && runCancellationSignal(context)?.aborted ? cancelledError('iOS build', error) : error;
          try {
            finish(
              'failed',
              undefined,
              artifactErrorCode(failure),
              failure instanceof Error ? failure.message : String(failure),
            );
            stats.record({ failed: true, durationMs: Date.now() - started });
          } catch (diagnosticError) {
            if (!cleanup) throw diagnosticError;
          }
          throw failure;
        } finally {
          await settleArtifactCleanup(artifactFailure, artifact?.release());
          failureAfterCleanup = built && runCancellationSignal(context)?.aborted ? cancelledError('iOS build') : null;
          if (failureAfterCleanup) {
            finish('failed', undefined, failureAfterCleanup.code, failureAfterCleanup.message);
            stats.record({ failed: true, durationMs: Date.now() - started });
          }
          if ((!built || failureAfterCleanup) && directory) await fs.rm(directory, { recursive: true, force: true });
          if (built && !failureAfterCleanup) {
            finish('ok', built.appPath);
            recordBuild(
              root,
              recordedBuildKey({
                platform: 'ios',
                scheme: resolveSchemeSelection({ scheme: options.scheme }, settings),
                configuration: resolveConfiguration(options.configuration, settings),
              }),
              { appPath: built.appPath, bundleId: built.bundleId },
            );
            await pruneArtifactCopies(root, 'ios', dirname(built.appPath), (line) =>
              phase('artifacts', chalk.yellow(line)),
            );
            stats.record({
              failed: false,
              durationMs: Date.now() - started,
              cacheHit:
                artifact?.cache.hit === 'local' || artifact?.cache.hit === 'remote' ? artifact?.cache.hit : false,
              offloadedTo: artifact?.cache.offloadedTo,
              waited: artifact?.cache.waitedForBuild,
            });
          }
          writer.close();
          progress.clear();
        }
        if (failureAfterCleanup) throw failureAfterCleanup;
        return built;
      }),
      { write: (line) => phase('lock', line) },
    ),
  );
}
