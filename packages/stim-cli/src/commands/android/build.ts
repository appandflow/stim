import chalk from 'chalk';
import { withDrainingCancellation } from '../../engine/operation-state.ts';
import type { PlatformBuildOptions } from '@stim-cli/core/protocol';
import type { StimContext } from '@stim-cli/core';
import { constants, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { providerUploadOutcome, storedAppId } from '../../cache/build-cache.ts';
import { settleFingerprintCheck } from '../../fingerprint/operation.ts';
import { phaseLine } from '../../command-output.ts';
import { hostSystemImageArch } from '../../devices/android.ts';
import { workspaceShareURL } from '../../devices/stim-desktop.ts';
import { acquireBuildLock, releaseBuildLock, waitForBuild } from '../../engine/build-lock.ts';
import { acquireBuildSlot, releaseBuildSlot } from '../../engine/build-slots.ts';
import { recordFinishedBuild, startBuildProgress, tapBuildLog } from '../../engine/build-progress.ts';
import { artifactErrorCode, settleArtifactCleanup, unresolvedCleanup } from '../../engine/acquire-artifact.ts';
import type { CcacheActivity } from '../../engine/build-facts.ts';
import { runCancellationSignal, withNativeBuildRun } from '../../engine/native-run.ts';
import { cancelledError, throwIfCancelled } from '../../cancellation.ts';
import { checkEasAuth, resolveRemote, uploadRemote } from '../../engine/remote-cache.ts';
import { createRunRecorder, readRunEstimates, recordRunStats, statsProjectKey } from '../../engine/stats.ts';
import { projectRegistry } from '../../integrations/projects.ts';
import { createNdjsonWriter } from '../../ndjson.ts';
import { resolveBuildPlacement } from '../../build-placement.ts';
import { setRemoteLogSink } from '../../remote-log.ts';
import { admissionLimits, getProject, upsertProject, withConfigLockAsync } from '../../workspace/config.ts';
import { workspaceDir, workspaceLogsDir } from '../../workspace/paths.ts';
import { resolveProjectSettingsAsync } from '../../workspace/settings.ts';
import { recordWorkspaceUseAsync } from '../../workspace/workspace-state.ts';
import { ensureWorkspaceStorageSafely } from '../native-runtime.ts';
import { pruneArtifactCopies, recordBuild, recordedBuildKey } from '../../engine/recorded-build.ts';
import { resolveVariant } from './support.ts';
import { isEasBuildFailure, resolveEasDevelopmentBuild } from '../../engine/eas-build.ts';
import { acquireAndroidArtifact, type PreparedAndroidArtifact } from './artifact.ts';
import { resolveAndroidBuildPlan } from './plan.ts';
import { finishAndroidUpload, persistLastBuild } from './result.ts';
import type { AndroidRecord } from './types.ts';
import type { AndroidArtifactContext } from '../../integrations/android-project.ts';
import { withIosOperationScope, type IosOperationScope } from '../../integrations/ios-operation-scope.ts';

export type AndroidBuildOptions = Omit<Extract<PlatformBuildOptions, { platform: 'android' }>, 'platform'> & {
  /** Downloads this EAS profile's completed development build instead of compiling; not part of the Desktop transport. */
  easProfile?: string;
};

export interface AndroidBuildFacts {
  /** Owned copy, retained until a build replaces its recorded build or the worktree is removed. */
  apkPath: string;
  androidPackage: string | null;
  variant: string;
  abi: string | null;
  cacheKey: string | null;
  cacheHit: string | boolean;
  cacheSkipped: boolean;
  buildMachine: string;
  builtOn: string | null;
  ccache: CcacheActivity;
  durationMs: number;
  logs: { dir: string };
  links: { workspace: string };
}

export async function buildAndroidOperation(
  context: StimContext,
  root: string,
  options: AndroidBuildOptions,
  {
    artifactScope,
    cachePolicy,
  }: {
    artifactScope?: AndroidArtifactContext['artifactScope'];
    cachePolicy?: { read: boolean; write: boolean; remote: boolean };
  } = {},
  lexicalStart?: string | null,
): Promise<AndroidBuildFacts> {
  return withIosOperationScope(context, (scope) =>
    buildAndroidInScope(context, root, options, { artifactScope, cachePolicy }, lexicalStart, scope),
  );
}

async function buildAndroidInScope(
  context: StimContext,
  root: string,
  options: AndroidBuildOptions,
  {
    artifactScope,
    cachePolicy,
  }: {
    artifactScope?: AndroidArtifactContext['artifactScope'];
    cachePolicy?: { read: boolean; write: boolean; remote: boolean };
  },
  lexicalStart: string | null | undefined,
  scope: IosOperationScope,
): Promise<AndroidBuildFacts> {
  const note = (line: string) => context.output('stderr', `${line}\n`);
  const selected = projectRegistry.selectAndroid(root, lexicalStart);
  if ('problem' in selected)
    throw Object.assign(new Error(selected.problem.message), {
      code: 'STIM_NO_PROJECT',
      remedy: selected.problem.remedy,
    });
  const { context: settingsContext, settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: runCancellationSignal(context) ?? context.signal,
  });
  const phase = (label: unknown, line: string) => note(phaseLine(label, line));
  const loadAndPlan = async () => {
    const integration = await selected.load({ context: settingsContext, settings }, scope);
    const plan = await resolveAndroidBuildPlan(
      {
        settings,
        settingsContext,
        env: context.env,
        easProfile: options.easProfile,
        variant: options.variant ?? null,
        buildCache: options.buildCache !== false,
      },
      {
        warn: phase,
        runtimeKind: integration.runtimeKind,
        variantProblem: integration.variantProblem,
        detectExpo: () => integration.isExpo,
      },
    );
    if (!plan.ok) throw Object.assign(new Error(plan.message), plan, { details: { lines: plan.lines } });
    return { integration, plan };
  };
  const builtIn = selected.androidModulePackage ? null : await loadAndPlan();
  const placement = resolveBuildPlacement(options.remoteBuild);
  if (placement.failure) throw Object.assign(new Error(placement.failure.message), placement.failure);
  if (options.abi !== undefined && !['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64', 'all'].includes(options.abi))
    throw Object.assign(new Error('Android build abi must be arm64-v8a, armeabi-v7a, x86, x86_64 or all.'), {
      code: 'STIM_BAD_ARG',
    });
  await ensureWorkspaceStorageSafely(root, { note });
  return withDrainingCancellation(context, context.signal, () =>
    withNativeBuildRun(
      context,
      root,
      { command: 'build', platform: 'android' },
      async (claim) => {
        const { integration, plan } = builtIn ?? (await loadAndPlan());
        const abi =
          options.abi === 'all'
            ? null
            : (options.abi ??
              (plan.plan.build.targetAbiOnly && !plan.plan.build.release ? hostSystemImageArch() : null));
        await withConfigLockAsync(() => {
          if (!getProject(root)) upsertProject(root, {});
        });
        await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, context.signal);
        const started = Date.now();
        const startedAt = new Date(started).toISOString();
        const progress = startBuildProgress({ root, platform: 'android', slot: 'default', claim, note });
        const logs = workspaceLogsDir(root);
        const buildLog = join(logs, 'build-artifact-android.ndjson');
        const writer = tapBuildLog(
          createNdjsonWriter(buildLog, { truncate: true, fields: { platform: 'android' } }),
          progress,
        );
        setRemoteLogSink(context, (entry) => writer.write(entry));
        const projectKey = statsProjectKey({
          root,
          commonDir: settingsContext.gitCommonDir,
          repoRoot: settingsContext.repoRoot,
        });
        const stats = createRunRecorder({
          platform: 'android',
          write: recordRunStats,
          now: Date.now,
          note,
          phases: () => progress.durations(),
          deviceSetup: () => false,
        });
        stats.setProject(projectKey);
        progress.estimate(projectKey);
        const record: AndroidRecord = { buildMachine: placement.selected, configuration: plan.plan.build.variant };
        const easBuild = await resolveEasDevelopmentBuild({
          context,
          root,
          platform: 'android',
          profile: options.easProfile,
          note,
          isExpo: integration.isExpo,
          physical: false,
          selectors: [options.variant],
          buildCache: options.buildCache,
          env: context.env,
          signal: runCancellationSignal(context) ?? context.signal,
        });
        if (isEasBuildFailure(easBuild))
          throw Object.assign(new Error(easBuild.message ?? easBuild.code), easBuild, { details: easBuild });
        let artifact: PreparedAndroidArtifact | undefined;
        let artifactFailure: unknown;
        let directory: string | undefined;
        let built: AndroidBuildFacts | null = null;
        let failureAfterCleanup: ReturnType<typeof cancelledError> | null = null;
        const finishRecord = (status: 'ok' | 'failed', errorCode?: string, message?: string) =>
          persistLastBuild({
            root,
            record,
            startedAt,
            durationMs: Date.now() - started,
            status,
            errorCode,
            message,
            out: note,
            recordBuild: (at, entry) => recordFinishedBuild(at, entry, { artifactOnly: true }),
          });
        try {
          const acquired = await acquireAndroidArtifact(
            {
              context,
              root,
              buildLog,
              writer,
              recipe: integration.artifact({
                operation: context,
                artifactScope,
                root,
                buildLog,
                writer,
                settings,
                buildPlan: { ...plan.plan.build, ...(cachePolicy ? { cache: cachePolicy } : {}) },
                target: { abi },
                phase,
                out: note,
                step: progress.step,
                estimates: () => readRunEstimates({ projectKey, platform: 'android' }),
              }),
              targetOffloadRefusal: null,
              buildPlan: { ...plan.plan.build, ...(cachePolicy ? { cache: cachePolicy } : {}) },
              cacheProviderConfig: plan.plan.cacheProviderConfig,
              requestedBuildCache: options.buildCache !== false,
              easBuild,
              androidPackage: (await integration.appIds()).androidPackage,
              record,
              maxBuilds: admissionLimits().maxBuilds,
              progress: {
                phase,
                out: note,
                stats,
                step: progress.step,
                miss: progress.miss,
                hit: progress.hit,
                place: progress.place,
                waitingOn: progress.waitingOn,
                waitingFor: progress.waitingFor,
              },
            },
            {
              acquireLock: acquireBuildLock,
              releaseLock: releaseBuildLock,
              waitForBuild,
              easAuth: checkEasAuth,
              resolveRemoteBuild: resolveRemote,
              uploadRemoteBuild: uploadRemote,
              loadCacheProviderModule: async (input) => (await import('@stim-cli/cache')).loadCacheProvider(input),
              storedAppId,
              acquireSlot: acquireBuildSlot,
              releaseSlot: releaseBuildSlot,
              now: Date.now,
            },
          );
          if (!acquired.ok)
            throw Object.assign(new Error(acquired.failure.message ?? 'Android build failed.'), acquired.failure, {
              details: acquired.failure.extra,
            });
          artifact = acquired.artifact;
          throwIfCancelled(runCancellationSignal(context), 'Android build');
          if (!artifact.apkPath)
            throw Object.assign(new Error('The Android build produced no APK.'), { code: 'STIM_BUILD_FAILED' });
          const artifacts = join(workspaceDir(root), 'artifacts');
          await fs.mkdir(artifacts, { recursive: true });
          directory = await fs.mkdtemp(join(artifacts, 'android-'));
          const apkPath = join(directory, 'app.apk');
          // Node's fs.copyFile has no AbortSignal; settle the copy before removing its destination.
          await fs.copyFile(artifact.apkPath, apkPath, constants.COPYFILE_FICLONE);
          throwIfCancelled(runCancellationSignal(context), 'Android build');
          await finishAndroidUpload(artifact.uploadPending, artifact.remote, phase);
          const uploaded = providerUploadOutcome(
            artifact.providerUpload ? await artifact.providerUpload : null,
            artifact.providerName,
            context.env,
          );
          if (uploaded) phase('cache', uploaded.line);
          await settleFingerprintCheck(
            artifact.fingerprintCheck,
            'android',
            (line) => phase('fingerprint', chalk.yellow(line)),
            (entry) => writer.write(entry),
          );
          const links = {
            workspace: await workspaceShareURL(
              root,
              { platform: 'android' },
              runCancellationSignal(context) ?? context.signal,
            ),
          };
          throwIfCancelled(runCancellationSignal(context), 'Android build');
          record.appPath = apkPath;
          record.bundleId = artifact.androidPackage;
          built = {
            apkPath,
            androidPackage: artifact.androidPackage,
            variant: plan.plan.build.variant ?? 'debug',
            abi,
            cacheKey: record.cacheKey ?? null,
            cacheHit: record.cacheHit ?? false,
            cacheSkipped: record.cacheSkipped ?? false,
            buildMachine: placement.selected,
            builtOn: record.builtOn ?? null,
            ccache: artifact.ccache,
            durationMs: Date.now() - started,
            logs: { dir: logs },
            links,
          };
        } catch (error) {
          artifactFailure = error;
          const cleanup = unresolvedCleanup(error);
          const failure =
            !cleanup && runCancellationSignal(context)?.aborted ? cancelledError('Android build', error) : error;
          try {
            finishRecord(
              'failed',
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
          failureAfterCleanup =
            built && runCancellationSignal(context)?.aborted ? cancelledError('Android build') : null;
          if (failureAfterCleanup) {
            finishRecord('failed', failureAfterCleanup.code, failureAfterCleanup.message);
            stats.record({ failed: true, durationMs: Date.now() - started });
          }
          if ((!built || failureAfterCleanup) && directory) await fs.rm(directory, { recursive: true, force: true });
          if (built && !failureAfterCleanup) {
            finishRecord('ok');
            recordBuild(
              root,
              recordedBuildKey({ platform: 'android', configuration: resolveVariant(options.variant, settings) }),
              {
                appPath: built.apkPath,
                bundleId: built.androidPackage,
                ...(artifact?.keepInstalledApp ? { keepInstalledApp: true } : {}),
              },
            );
            await pruneArtifactCopies(root, 'android', dirname(built.apkPath), (line) =>
              phase('artifacts', chalk.yellow(line)),
            );
            stats.record({
              failed: false,
              cacheHit: record.cacheHit === 'local' || record.cacheHit === 'remote' ? record.cacheHit : false,
              durationMs: Date.now() - started,
              offloadedTo: record.offloadedTo,
              waited: artifact?.waitedForBuild,
            });
          }
          writer.close();
          progress.clear();
        }
        if (failureAfterCleanup) throw failureAfterCleanup;
        return built;
      },
      { write: (line) => phase('lock', line) },
    ),
  );
}
