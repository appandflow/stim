import { withDrainingCancellation } from '../../engine/operation-state.ts';
import { throwIfCancelled } from '../../cancellation.ts';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import chalk from 'chalk';
import {
  createWarnOnce,
  timeoutFromEnv,
  PROVIDER_LOAD_TIMEOUT_ENV,
  PROVIDER_LOAD_TIMEOUT_MS,
  buildResolveTimeoutMs,
  buildUploadTimeoutMs,
  resolveTieredBuild,
  storeTieredBuild,
  type LoadCacheProviderResult,
  type ProviderCallResult,
} from '@stim-cli/cache/tiers';
import {
  prepareProviderDownloadDir,
  providerDownloadPath,
  providerUploadOutcome,
  storedAppId,
  workerScopedKey,
} from '../../cache/build-cache.ts';
import { settleFingerprintCheck } from '../../fingerprint/operation.ts';
import { skippedMissReason } from '../../cache/miss-reason.ts';
import { clearCorruptCompilationCache, COMPILATION_CACHE_CORRUPT } from '../../cache/compilation-cache-corruption.ts';
import { buildPlacementRecord, type PlacementCandidate } from '../../placement-log.ts';
import { formatDuration, phaseLine, shortHash, stepTimer } from '../../command-output.ts';
import { BuildHeadroomRefusal } from '../../engine/build-headroom-run.ts';
import { BuildSlotCapacityError } from '../../engine/build-slots.ts';
import {
  acquireArtifact,
  settleArtifactCleanup,
  settleArtifactUploads,
  type ArtifactRun,
} from '../../engine/acquire-artifact.ts';
import type { ReadyArtifact } from '../../engine/artifact-lifecycle.ts';
import type { EasBuildResult } from '../../engine/eas-build.ts';
import { admitOrBuildOnEas } from '../../engine/eas-build-fallback.ts';
import {
  RESOLVE_TIMEOUT_MS,
  easAuthNote,
  isEasAuthFailureText,
  type LoadProjectProviderResult,
} from '../../engine/remote-cache.ts';
import type { RunRecorder } from '../../engine/stats.ts';
import type { BuildPhase, BuildProgress } from '../../engine/build-progress.ts';
import { retainFailedTranscript } from '../../engine/failed-transcript.ts';
import { COMPILATION_CACHE_NOT_RUN, compilationCacheActivityLine } from '../../engine/xcode.ts';
import type { NdjsonWriter } from '../../ndjson.ts';
import { artifactCachePolicy } from '../../optimizations.ts';
import { claimFailure } from '../../ownership-claim.ts';
import type { OffloadChoice, BuildHandoff, OffloadOutcome } from '../../offload/client.ts';
import type { pairedMachines } from '../../offload/build-machines.ts';
import {
  busyBuildMachineRemedy,
  fingerprintMismatchRemedy,
  missingPackageManagerRemedy,
  prebuildFailedRemedy,
  workerBuildFailedRemedy,
  automaticBuild,
  podsFailedRemedy,
  namedBuildMachine,
  OffloadRefusal,
  requireLocalBuild,
} from '../../build-placement.ts';
import { workspaceDir, workspaceOutputDir } from '../../workspace/paths.ts';
import type { RecordedBuild } from '../../engine/recorded-build.ts';
import type { CacheHitLevel, CompilationCacheActivity } from '../../engine/build-facts.ts';
import { machineCapacity, type BuildMissReason, type MachineCapacity } from '@stim-cli/core/state';
import type { IosDeps } from './dependencies.ts';
import { finishIosUpload } from './result.ts';
import { iosHostRefusal, isReleaseConfiguration, PLATFORM, printDiagnostics, xcodeFailureReport } from './support.ts';
import {
  IosRecipeRefusal as ArtifactRefusal,
  type IosArtifactRecipe,
  type IosSourcePreparation,
} from '../../integrations/ios-project.ts';
import { cancelledFailure, runCancellationSignal } from '../../engine/native-run.ts';
import type { BuildFailureFields, FailArgs, RemoteUploadLike, WaitedForBuild } from './types.ts';
import type { StimContext } from '@stim-cli/core';
import { nodePinBuildWarning } from '../../stimd/metro/project-node.ts';
import { repositoryRoot } from '../../stimd/metro/server-expo.ts';

const PROVIDER_SKIPPED_ON_DEVICE =
  'a device build is local-tier only: its cache key names the iphoneos slice, and a remote or provider entry is keyed for the simulator';

interface IosArtifactRequest {
  context: StimContext;
  buildMachine?: string;
  root: string;
  logFile: string;
  recipe: IosArtifactRecipe;
  physical: boolean;
  configuration: string | null;
  cache: {
    policy: ReturnType<typeof artifactCachePolicy>;
    providerConfig: ReturnType<IosDeps['resolveCacheProviderConfig']>;
    disabledByFlag: boolean;
  };
  easBuild: Extract<EasBuildResult, { ok: true }> | null;
  /** The remote.easBuildFallback profile when this run may build on EAS Build while no build slot is free. */
  easFallbackProfile?: string | null;
  maxBuilds: number | null | undefined;
  progress: {
    phase: (name: unknown, text: string) => void;
    note: (line: string) => void;
    logWriter: () => NdjsonWriter;
    stats: Pick<
      RunRecorder,
      'setCacheKey' | 'setUncached' | 'setBuildMs' | 'setPodsMs' | 'setPlacement' | 'deviceSlotWaitMs'
    >;
    step: (phase: BuildPhase) => void;
    miss: (reason: BuildMissReason, provisional?: boolean) => void;
    hit: () => void;
    place: (remote: { host: string; phase: string } | null) => void;
    waitingOn: (root: string | null) => void;
    waitingFor?: BuildProgress['waitingFor'];
    incremental?: BuildProgress['incremental'];
  };
}

type IosArtifactDeps = { localBuildHostRefusal?: ReturnType<typeof iosHostRefusal> } & Partial<
  Pick<IosDeps, 'hostPlatform'>
> &
  Pick<
    IosDeps,
    | 'loadCacheProvider'
    | 'checkEasAuth'
    | 'resolveRemote'
    | 'uploadRemote'
    | 'acquireBuildLock'
    | 'releaseBuildLock'
    | 'waitForBuild'
    | 'acquireBuildSlot'
    | 'releaseBuildSlot'
    | 'now'
  >;

/** The caller owns this installable app's temporary copies until release(). */
export interface PreparedIosArtifact {
  handoff?: BuildHandoff | null;
  path: string;
  bundleId: string | null;
  cache: {
    identity: { fingerprint: string; key: string } | null;
    hit: CacheHitLevel;
    providerName: string | null;
    buildMachine: string;
    builtOn?: string;
    /** The remote machine that compiled the app, when the build was offloaded. */
    offloadedTo: string | null;
    /** Why the app was built here after the run considered offloading it. */
    offloadFallback: string | null;
    /** Why `offloadedTo` took the build. */
    offloadReason?: string | null;
    readEnabled: boolean;
    missReason: BuildMissReason | null;
    waitedForBuild: WaitedForBuild | null;
    compilation: CompilationCacheActivity;
  };
  failureFields: BuildFailureFields;
  /** Returns true when an abandoned provider requires command termination after cleanup. */
  completeUploads(): Promise<boolean>;
  /** Waits for cache uploads that read temporary copies before removing them; repeated calls are safe. */
  release(): void | Promise<void>;
}

type IosArtifactResult =
  | { ok: true; artifact: PreparedIosArtifact }
  | { ok: false; failure: FailArgs; compilationCache: CompilationCacheActivity };

function fail(failure: FailArgs): never {
  throw new ArtifactRefusal(failure);
}

export async function acquireIosArtifact(
  {
    context,
    root,
    logFile,
    recipe,
    physical,
    configuration,
    buildMachine = 'auto',
    cache,
    easBuild,
    easFallbackProfile = null,
    maxBuilds,
    progress,
  }: IosArtifactRequest,
  d: IosArtifactDeps,
): Promise<IosArtifactResult> {
  const {
    phase,
    note,
    logWriter,
    stats,
    step,
    miss,
    hit: lateHit,
    place,
    waitingOn,
    waitingFor,
    incremental,
  } = progress;
  const cachePolicy = recipe.localCacheOnly ? { ...cache.policy, remote: false } : cache.policy;
  const release = isReleaseConfiguration(configuration);
  const embedsJs = (runtime: string) => release && !recipe.offload?.request(runtime).native;
  const signal = runCancellationSignal(context) ?? context.signal;
  const cacheTarget = (key: string) => ({ projectRoot: root, platform: 'ios' as const, key, signal });
  let useBuildCache = cachePolicy.read;
  let cacheIneligible: string | null = null;
  const cacheProviderConfig = cache.providerConfig;
  let compilationCache: CompilationCacheActivity = COMPILATION_CACHE_NOT_RUN;
  let run!: ArtifactRun;

  let fingerprint = '';
  let cacheKey = '';
  let storeHash: string | null = null;
  let storeKey: string | null = null;
  let appPath: string | null = null;
  let bundleId: string | null = null;
  let cacheHit: CacheHitLevel = false;
  let offloadedTo: string | null = null;
  let offloadReason: string | null = null;
  let handoff: BuildHandoff | null = null;
  let offloadFallback: string | null = null;
  let fallbackMachine: string | null = null;
  let hereReason = 'no remote machine is paired';
  let remoteNotAsked = false;
  let workerFailed = false;
  let slotWaitMs: number | undefined;
  let builtOn: string | undefined;
  const hostRefusal = d.localBuildHostRefusal ?? (d.hostPlatform ? iosHostRefusal(d.hostPlatform(), true) : null);
  const fallBack = (
    reason: string,
    line: string = reason,
    info: { code?: string; machine?: string; candidates?: PlacementCandidate[]; remedy?: string } = {},
  ) => {
    logWriter().write(
      buildPlacementRecord({
        platform: PLATFORM,
        buildMachine,
        candidates: info.candidates,
        event: 'placement_fallback',
        fallback: { code: info.code ?? 'fallback', reason, machine: info.machine },
      }),
    );
    if (namedBuildMachine(buildMachine) || hostRefusal)
      throw new OffloadRefusal(buildMachine, reason, info.remedy ?? hostRefusal?.remedy);
    requireLocalBuild(buildMachine, reason, info.remedy);
    if (info.code === 'offload-failed' || info.code === COMPILATION_CACHE_CORRUPT) workerFailed = true;
    offloadFallback = reason;
    buildFailure = { ...buildFailure, offloadFallback: reason };
    phase('build', `${line} -> building here`);
  };
  let remote: LoadProjectProviderResult | null = null;
  let abandonedRemote = false;
  let uploadPending: Promise<RemoteUploadLike> | null = null;
  let providerUpload: Promise<ProviderCallResult<void>> | null = null;
  let providerName: string | null = null;
  let providerLoad: Promise<LoadCacheProviderResult> | null = null;
  const cacheWarn = createWarnOnce((line) => note(chalk.yellow(phaseLine('cache', line))));
  const loadProvider =
    cachePolicy.remote && cacheProviderConfig && !physical
      ? () =>
          (providerLoad ??= d.loadCacheProvider({
            projectRoot: root,
            config: cacheProviderConfig,
            env: context.env,
            timeoutMs: timeoutFromEnv(PROVIDER_LOAD_TIMEOUT_ENV, PROVIDER_LOAD_TIMEOUT_MS, context.env),
          }))
      : null;
  if (cacheProviderConfig && physical) {
    note(chalk.dim(phaseLine('cache', PROVIDER_SKIPPED_ON_DEVICE)));
  }
  let waitedForBuild: WaitedForBuild | null = null;
  let releasedWait: { facts: WaitedForBuild; who: string } | null = null;
  let swapFellBack = false;
  let buildFailure: BuildFailureFields = {};
  let missReason: BuildMissReason | null = null;

  async function resolveInitialFingerprint(): Promise<void> {
    if (easBuild?.ok) {
      fingerprint = storeHash = easBuild.fingerprint;
      cacheKey = storeKey = easBuild.cacheKey;
      appPath = easBuild.path;
      cacheHit = easBuild.cacheHit;
      providerName = 'eas';
      stats.setCacheKey(cacheKey);
      await recipe.validateExternal(appPath);
      return;
    }
    if (useBuildCache) step('cache-lookup');
    const fingerprintTimer = stepTimer(d.now);
    const identity = await recipe.identity();
    if ('cacheIneligible' in identity) {
      cacheIneligible = identity.cacheIneligible;
      useBuildCache = false;
      stats.setUncached();
      if (identity.incremental !== undefined) incremental?.(identity.incremental);
      phase('fingerprint', `unavailable: ${cacheIneligible}`);
      for (const line of identity.stderrTail ?? []) note(chalk.dim(phaseLine('', line)));
      return;
    }
    fingerprint = identity.hash;
    cacheKey = identity.key;
    stats.setCacheKey(cacheKey);
    storeHash = fingerprint;
    storeKey = cacheKey;

    const found = await withDrainingCancellation(context, signal, () =>
      resolveTieredBuild({
        timeoutMs: buildResolveTimeoutMs(context.env),
        local: recipe.cache(),
        loadProvider,
        target: { projectRoot: root, platform: PLATFORM, key: cacheKey },
        destinationDir: providerDownloadPath(workspaceOutputDir(root)),
        ensureDestination: (dir) => prepareProviderDownloadDir(dir, root),
        skipRead: !useBuildCache,
        warn: cacheWarn,
        signal,
      }),
    );
    const cached = found?.tier === 'local' ? found.path : null;
    cacheHit = cached ? 'local' : false;
    phase(
      'fingerprint',
      `${shortHash(fingerprint)} ${cached ? 'hit' : 'miss'}${useBuildCache ? '' : cache.disabledByFlag ? ' (--no-build-cache)' : ' (cache reuse off in config)'} ${fingerprintTimer()}`,
    );
    if (found?.tier === 'provider') {
      cacheHit = 'remote';
      providerName = found.providerName ?? null;
      phase('cache', `provider hit (${providerName})${found.storedLocally ? ' -> stored locally' : ''}`);
    }
    appPath = found?.path ?? null;
    return;
  }

  async function resolveRemoteArtifact(): Promise<LoadProjectProviderResult | null> {
    if (cacheIneligible || !recipe.expoCache) return null;
    if (!appPath) {
      const loaded: LoadProjectProviderResult = await recipe.expoCache.load(Boolean(cacheProviderConfig));
      if (loaded?.unavailable) {
        note(chalk.yellow(phaseLine('cache', `provider not usable: ${loaded.unavailable}`)));
      } else if (loaded?.provider) {
        remote = loaded;
      }
      if (remote?.name === 'eas') {
        const auth = await d.checkEasAuth({ context, projectRoot: root, owner: loaded?.owner || null });
        const authNote = easAuthNote(auth as Parameters<typeof easAuthNote>[0]);
        if (authNote) note(chalk.yellow(phaseLine('cache', authNote)));
        if (auth?.code === 'logged-out') remote = null;
      }
    }

    if (remote && useBuildCache) {
      const remoteTimer = stepTimer(d.now);
      const hit = await d.resolveRemote({
        context,
        logWriter: logWriter(),
        provider: remote.provider,
        platform: PLATFORM,
        projectRoot: root,
        fingerprintHash: fingerprint,
        runOptions: recipe.expoCache?.runOptions ?? null,
      });
      if (hit?.appPath) {
        let stored = null;
        try {
          stored =
            (await recipe.cache().store({ ...cacheTarget(cacheKey), sourcePath: hit.appPath, overwrite: false })) ??
            null;
        } catch (e) {
          throwIfCancelled(signal, 'build cache backfill');
          note(
            chalk.yellow(phaseLine('cache', `remote hit could not be stored locally: ${(e as Error)?.message || e}`)),
          );
        }
        appPath = stored || hit.appPath;
        cacheHit = 'remote';
        phase('cache', `remote hit (${remote.name})${stored ? ' -> stored locally' : ''} ${remoteTimer()}`);
      } else if (hit?.timedOut) {
        abandonedRemote = true;
        note(
          chalk.yellow(
            phaseLine(
              'cache',
              `${remote.name} did not answer within ${formatDuration(RESOLVE_TIMEOUT_MS)}; building instead`,
            ),
          ),
        );
      } else if (hit?.failed) {
        const authNote =
          remote.name === 'eas' && isEasAuthFailureText(hit.failed)
            ? easAuthNote({ code: 'logged-out', reason: hit.failed })
            : null;
        note(
          chalk.yellow(
            phaseLine('cache', authNote || `${remote.name} could not be used: ${hit.failed}; building instead`),
          ),
        );
      } else {
        phase('cache', `remote miss (${remote.name}) ${remoteTimer()}`);
      }
    }
    return remote;
  }

  async function awaitSharedBuild(): Promise<void> {
    if (!useBuildCache || appPath) return;
    const shared = await run.claimSharedBuild({
      key: cacheKey,
      fingerprint,
      phase: (text) => {
        step('wait');
        phase('build', text);
      },
      waitingOn,
      warn: (text) => note(chalk.yellow(phaseLine('build', text))),
      out: note,
    });
    if (shared.refusal) {
      fail({ ...shared.refusal, build: { fingerprint, cacheKey, cacheHit, cacheSkipped: !useBuildCache } });
    }
    releasedWait = shared.released;
    if (shared.hit) {
      appPath = shared.hit.path;
      cacheHit = 'local';
      waitedForBuild = shared.hit.waited;
    }
  }

  const installableCachedApp = async (path: string) => {
    const prepared = await recipe.materialize(path, {
      fresh: false,
      ownTemporary: (directory) => run.own(directory),
    });
    if (!prepared) swapFellBack = true;
    return prepared;
  };

  async function prepareCachedArtifact(cachedPath: string): Promise<string | null> {
    const prepared = await installableCachedApp(cachedPath);
    if (!prepared) {
      cacheHit = false;
      waitedForBuild = null;
    }
    return prepared;
  }

  function reasonForMiss(rekeyedBy: string[]): { reason: BuildMissReason; diff: Record<string, unknown> | null } {
    if (swapFellBack) {
      return {
        reason: skippedMissReason('the cached app could not be reused, so this run built it fresh'),
        diff: null,
      };
    }
    if (cacheIneligible) return { reason: skippedMissReason(cacheIneligible), diff: null };
    if (!useBuildCache) {
      return {
        reason: skippedMissReason(
          cache.disabledByFlag ? 'cache reuse turned off by --no-build-cache' : 'cache reuse off in config',
        ),
        diff: null,
      };
    }
    return recipe.explain(rekeyedBy);
  }

  function explainMiss(rekeyedBy: string[]): void {
    const explained = reasonForMiss(rekeyedBy);
    missReason = explained.reason;
    if (explained.diff) logWriter().write(explained.diff);
    buildFailure = { ...buildFailure, missReason };
    miss(missReason);
    phase('cache', `miss: ${missReason.summary}`);
    if (missReason.kind === 'no-baseline') {
      const untracked = recipe.untrackedLine();
      if (untracked) note(chalk.dim(phaseLine('fingerprint', untracked)));
    }
  }

  async function settleStoreKeyAfterCompile(): Promise<void> {
    if (!storeHash || !storeKey) return;
    const identity = await recipe.validate();
    storeHash = identity?.hash ?? null;
    storeKey = identity?.key ?? null;
    buildFailure = { ...buildFailure, fingerprint: storeHash, cacheKey: storeKey };
  }

  async function takeBuildSlot(): Promise<ReadyArtifact<string> | void> {
    requireLocalBuild(buildMachine);
    if (hostRefusal) fail({ ...hostRefusal, build: buildFailure });
    await recipe.beforeLocalBuild?.();
    if (!maxBuilds) return;
    if (easFallbackProfile && !workerFailed && !(remoteNotAsked && !offloadFallback)) {
      const admitted = await admitOrBuildOnEas({
        run,
        context,
        root,
        platform: PLATFORM,
        profile: easFallbackProfile,
        maxBuilds,
        why: offloadFallback ?? hereReason,
        phase,
        note,
        record: (entry) => logWriter().write(entry),
      });
      if (admitted.kind === 'slot') {
        slotWaitMs = admitted.slotWaitMs;
        return;
      }
      if (admitted.kind === 'eas') {
        const built = admitted.build;
        fingerprint = storeHash = built.fingerprint;
        cacheKey = storeKey = built.cacheKey;
        appPath = built.path;
        providerName = 'eas';
        remote = null;
        stats.setCacheKey(cacheKey);
        if (built.started) {
          builtOn = offloadedTo = 'eas';
          offloadReason = `${admitted.reason}; EAS build ${built.buildId} of profile ${easFallbackProfile} (remote.easBuildFallback)`;
        } else cacheHit = 'remote';
        await recipe.validateExternal(appPath);
        return { ready: appPath };
      }
    }
    try {
      const buildSlot = await run.takeBuildSlot({
        signal,
        automatic: automaticBuild(buildMachine),
        out: note,
        waitingFor: (info) => waitingFor?.(info, 'build-slot'),
      });
      slotWaitMs = buildSlot.slotWaitMs;
    } catch (e) {
      throwIfCancelled(signal, 'iOS build');
      requireLocalBuild(buildMachine);
      const refusal = e instanceof BuildSlotCapacityError ? e : claimFailure(e, 'stim ios');
      if (refusal) {
        fail({ code: refusal.code, message: refusal.message, remedy: refusal.remedy, build: buildFailure });
      }
      note(
        chalk.yellow(phaseLine('build', `could not take a build slot: ${(e as Error)?.message || e}; building anyway`)),
      );
    }
  }

  interface Candidate {
    localEnabled: boolean;
    cacheOnly: boolean;
    here: MachineCapacity;
    code: string;
    reason: string;
    runtime: string;
    machines: ReturnType<typeof pairedMachines>;
  }

  /** Whether this build should leave this machine, before any machine is asked; null builds here. */
  async function placeBuild(): Promise<Candidate | null> {
    if (d.localBuildHostRefusal) fail({ ...d.localBuildHostRefusal, build: buildFailure });
    if (cacheIneligible && !recipe.offload?.uncached) {
      if (namedBuildMachine(buildMachine) || hostRefusal) throw new OffloadRefusal(buildMachine, cacheIneligible);
      hereReason = cacheIneligible;
      return null;
    }
    const { buildPlacementCandidates, offloadPlacement, offloadCheck } = await import('../../offload/client.ts');
    const { machines, localEnabled } = buildPlacementCandidates(buildMachine, !hostRefusal);
    if (hostRefusal && machines.length === 0 && !namedBuildMachine(buildMachine))
      fail({ ...hostRefusal, build: buildFailure });
    if (localEnabled && machines.length === 0 && !namedBuildMachine(buildMachine) && buildMachine !== 'local')
      return null;
    const { runtime, unsupported } =
      buildMachine === 'local'
        ? { runtime: null, unsupported: null }
        : ((await recipe.offload?.context()) ?? {
            runtime: null,
            unsupported: 'this project integration does not support offloaded builds',
          });
    const here = machineCapacity();
    const placement = offloadPlacement({
      localEnabled,
      machines: machines.length,
      here,
      unsupported,
      selected: buildMachine,
      ...(hostRefusal ? { localDisabled: 'this machine cannot build iOS' } : {}),
    });
    if (!placement.offload) {
      hereReason = placement.reason;
      remoteNotAsked = placement.code === 'this-mac-free';
      if (
        placement.code === 'this-mac-free' &&
        runtime &&
        !embedsJs(runtime) &&
        useBuildCache &&
        cachePolicy.remote &&
        recipe.offload !== undefined
      ) {
        return {
          localEnabled,
          cacheOnly: true,
          here,
          code: placement.code,
          reason: placement.reason,
          runtime,
          machines,
        };
      }
      logWriter().write(
        buildPlacementRecord({
          platform: PLATFORM,
          buildMachine,
          stays: { code: placement.code, reason: placement.reason },
        }),
      );
      if (buildMachine !== 'local') phase('build', `placement: here (${placement.reason})`);
      return null;
    }
    const named = machines.find((each) => each.machine === buildMachine);
    const offload = recipe.offload;
    if (placement.code === 'named' && named && offload && runtime) {
      const { problems } = await offloadCheck(root, async () => [await offload.target(runtime)])(named);
      const { predictedRefusal } = await import('../../offload/build-machines.ts');
      const predicted = predictedRefusal(buildMachine, problems);
      if (predicted) throw new OffloadRefusal(buildMachine, predicted.reason, predicted.remedy);
    }
    return {
      localEnabled,
      cacheOnly: false,
      here,
      code: placement.code,
      reason: placement.reason,
      runtime: runtime!,
      machines,
    };
  }

  let localCocoapods: string | null = null;
  const workerFailureRemedy = (machine: string, outcome: Extract<OffloadOutcome, { ok: false }>) =>
    outcome.remedy ??
    fingerprintMismatchRemedy(outcome.reason) ??
    missingPackageManagerRemedy(machine, outcome.reason) ??
    podsFailedRemedy(machine, outcome.reason, localCocoapods) ??
    prebuildFailedRemedy(machine, outcome.reason) ??
    workerBuildFailedRemedy(machine, outcome.reason, !hostRefusal) ??
    busyBuildMachineRemedy(machine, [], outcome.refusalReason);
  let preflightInputs:
    | ReturnType<NonNullable<NonNullable<IosArtifactRecipe['offload']>['fingerprintInputs']>>
    | undefined;

  /** Asks the paired machines once the post-mutation key is known; null builds here. */
  async function chooseMachine(candidate: Candidate): Promise<OffloadChoice | null> {
    const offload = recipe.offload;
    if (!offload) return null;
    let asked: PlacementCandidate[] = [];
    const target = await offload.target(candidate.runtime);
    localCocoapods = target.platform === 'ios' ? target.local.cocoapods : null;
    const request = offload.request(candidate.runtime);
    let queryPeer = Boolean(useBuildCache && cachePolicy.remote && storeHash && !request.native && !release);
    if (queryPeer) {
      preflightInputs = offload.fingerprintInputs?.().catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'reportCleanup' in error) throw error;
        signal?.throwIfAborted();
        return { uncertain: error instanceof Error ? error.message : String(error) };
      });
      const inputs = await preflightInputs;
      queryPeer = Boolean(inputs && !('uncertain' in inputs));
      if (!queryPeer && candidate.cacheOnly) return null;
    }
    const { chooseBuildMachine, closeOffload, placementDetail } = await import('../../offload/client.ts');
    const choice = await chooseBuildMachine({
      projectRoot: root,
      target,
      here: candidate.here,
      note: (line) => note(chalk.dim(phaseLine('build', `offload: ${line}`))),
      machines: candidate.machines,
      selected: buildMachine,
      onCandidates: (each) => (asked = each),
      cacheOnly: candidate.cacheOnly,
      ...(hostRefusal && !namedBuildMachine(buildMachine) ? { localEnabled: false } : {}),
      ...(queryPeer && storeHash ? { reactNativeArtifact: { fingerprint: storeHash, request } } : {}),
      ...(useBuildCache &&
      cachePolicy.remote &&
      storeHash &&
      storeKey &&
      offload.request(candidate.runtime).native?.provider === 'xcode'
        ? { artifact: { fingerprint: storeHash, cacheKey: storeKey } }
        : {}),
    });
    if (typeof choice === 'string') {
      if (candidate.cacheOnly) return null;
      const only = candidate.machines.length === 1 ? candidate.machines[0]!.machine : null;
      if (only && choice.startsWith(`${only}: `)) fallbackMachine = only;
      fallBack(choice, choice, {
        code: 'no-remote-mac-took-it',
        candidates: asked,
        remedy: asked.some((each) => each.code === 'plugin-tools')
          ? 'Run the install command above on that machine, or rerun with --remote-build local.'
          : busyBuildMachineRemedy(buildMachine, asked),
      });
      return null;
    }
    run.openOffload(() => closeOffload(choice));
    logWriter().write(
      buildPlacementRecord({
        platform: PLATFORM,
        buildMachine,
        candidates: asked,
        chose: { machine: choice.machine, reason: `${candidate.reason}${placementDetail(choice)}` },
      }),
    );
    phase('build', `placement: ${choice.machine} (${candidate.reason}${placementDetail(choice)})`);
    return choice;
  }

  /** Builds on the chosen machine and installs the fetched app, kept in the workspace until the next offload, with no cache store; false builds here instead unless a machine was named. */
  async function compileElsewhereUncached({
    choice,
    candidate,
  }: {
    choice: OffloadChoice;
    candidate: Candidate;
  }): Promise<boolean> {
    const offload = recipe.offload;
    if (!offload) return false;
    const { offloadBuild, remotePhaseText, placementDetail } = await import('../../offload/client.ts');
    const stagingDir = join(workspaceDir(root), 'offload', PLATFORM);
    const outcome = await offloadBuild({
      choice,
      expectedFingerprint: null,
      request: offload.request(candidate.runtime),
      stagingDir,
      onPhase: (name, msg) => phase(name, remotePhaseText(name, msg, choice.machine)),
      onEnter: (name) => {
        if (name === 'compile' || name === 'build') {
          builtOn = choice.machine;
          buildFailure = { ...buildFailure, builtOn };
        }
        place({ host: choice.machine, phase: name });
        step('compile');
      },
      onRecord: (record) => logWriter().write({ ...record, offloadedTo: choice.machine }),
      note: (line) => phase('build', line),
    });
    place(null);
    let reason = outcome.ok ? null : outcome.reason;
    let prepared: string | null = null;
    if (outcome.ok) {
      if (!outcome.sourceDigest || !(await offload.unchanged(outcome.sourceDigest))) {
        reason = 'the checkout here changed while it built';
      } else {
        const kept = join(workspaceDir(root), 'offload', `${PLATFORM}-app`);
        try {
          rmSync(kept, { recursive: true, force: true });
          mkdirSync(kept, { recursive: true });
          const app = join(kept, basename(outcome.artifactPath));
          renameSync(outcome.artifactPath, app);
          prepared = await recipe.materialize(app, { fresh: true, ownTemporary: (directory) => run.own(directory) });
          if (!prepared) reason = 'the fetched app is not installable';
        } catch (e) {
          reason = `could not keep the fetched app: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    throwIfCancelled(signal, 'offloaded build');
    step('compile');
    if (!outcome.ok || !prepared) {
      const why = reason ?? 'the fetched app is not installable';
      if (
        !outcome.ok &&
        why.startsWith('deps-failed: ') &&
        (namedBuildMachine(buildMachine) || !candidate.localEnabled)
      )
        fail({
          code: 'STIM_DEPS_FAILED',
          message: `${choice.machine}: ${why.slice('deps-failed: '.length)}`,
          remedy: `Fix the package install error reported by ${choice.machine}, then run the same command again.`,
          build: { ...buildFailure, buildMachine, builtOn: choice.machine },
        });
      fallbackMachine = choice.machine;
      fallBack(`${choice.machine}: ${why}`, `offload failed: ${why}`, {
        code: 'offload-failed',
        machine: choice.machine,
        remedy: outcome.ok ? undefined : workerFailureRemedy(choice.machine, outcome),
      });
      logWriter().write({ src: 'build', level: 'warn', event: 'offload_failed', msg: why, machine: choice.machine });
      return false;
    }
    const { timings } = outcome;
    appPath = prepared;
    builtOn = outcome.machine;
    offloadedTo = outcome.machine;
    offloadReason = `${candidate.reason}${placementDetail(choice)}`;
    stats.setPlacement({
      decision: 'offloaded',
      machine: outcome.machine,
      reason: offloadReason,
      buildMs: timings.totalMs,
    });
    phase(
      'build',
      `built on ${outcome.machine} in ${formatDuration(timings.totalMs)}: offer ${formatDuration(timings.offerMs)}, ` +
        `sync ${formatDuration(timings.syncMs)}, build ${formatDuration(timings.workerMs)}, fetch ${formatDuration(timings.fetchMs)}`,
    );
    logWriter().write({
      src: 'build',
      level: 'info',
      event: 'offload_done',
      msg: `built on ${outcome.machine}`,
      timings,
    });
    return true;
  }

  /** Builds on the chosen machine and stores the app under the post-mutation key; false builds here instead unless a machine was named. */
  async function compileElsewhere({
    choice,
    candidate,
  }: {
    choice: OffloadChoice;
    candidate: Candidate;
  }): Promise<boolean> {
    const runtime = candidate.runtime;
    if (recipe.offload?.uncached) return compileElsewhereUncached({ choice, candidate });
    if (!storeKey || !storeHash) {
      if (namedBuildMachine(buildMachine)) fallBack('the build fingerprint or cache key is unavailable');
      return false;
    }
    const { offloadBuild, remotePhaseText, placementDetail } = await import('../../offload/client.ts');
    const stagingDir = join(workspaceDir(root), 'offload', PLATFORM);
    const outcome = await offloadBuild({
      choice,
      expectedFingerprint: storeHash,
      request: recipe.offload!.request(runtime),
      fingerprintInputs: preflightInputs ? () => preflightInputs! : recipe.offload!.fingerprintInputs,
      stagingDir,
      onPhase: (name, msg) => phase(name, remotePhaseText(name, msg, choice.machine)),
      onEnter: (name) => {
        if (name === 'compile' || name === 'build' || name === 'prebuild' || name === 'pods') {
          builtOn = choice.machine;
          buildFailure = { ...buildFailure, builtOn };
        }
        place({ host: choice.machine, phase: name });
        step(name === 'prebuild' || name === 'pods' ? name : 'compile');
      },
      onRecord: (record) => logWriter().write({ ...record, offloadedTo: choice.machine }),
      note: (line) => phase('build', line),
    });
    place(null);
    let stored: string | null = null;
    let reason = outcome.ok ? null : outcome.reason;
    if (outcome.ok) {
      if (!(await recipe.offload!.unchanged())) {
        reason = 'the checkout here changed while it built';
      } else {
        const rekeyed = outcome.builtFingerprint ? recipe.offload?.rekeyed?.(outcome.builtFingerprint) : undefined;
        if (rekeyed) {
          note(
            chalk.dim(
              phaseLine(
                'fingerprint',
                `${shortHash(storeHash)} -> ${shortHash(rekeyed.hash)} (as ${outcome.machine} built it)`,
              ),
            ),
          );
          storeHash = rekeyed.hash;
          storeKey = workerScopedKey(rekeyed.key, outcome.serverKey, root);
          buildFailure = { ...buildFailure, fingerprint: storeHash, cacheKey: storeKey };
        }
        try {
          stored =
            (await recipe.cache().store({
              ...cacheTarget(storeKey),
              sourcePath: outcome.artifactPath,
              overwrite: !useBuildCache || (embedsJs(runtime) && !outcome.cacheHit),
              origin: { machine: outcome.machine, serverKey: outcome.serverKey },
            })) ?? null;
        } catch (e) {
          reason = `could not store the app: ${(e as Error)?.message || e}`;
        }
      }
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    throwIfCancelled(signal, 'offloaded build cache copy');
    step('compile');
    const prepared = !stored
      ? null
      : outcome.ok && outcome.cacheHit
        ? await installableCachedApp(stored)
        : await recipe.materialize(stored, { fresh: true, ownTemporary: (directory) => run.own(directory) });
    if (!outcome.ok || !prepared) {
      const why = reason ?? 'the stored app is not installable';
      if (candidate.cacheOnly) return false;
      fallbackMachine = choice.machine;
      const corrupt = outcome.ok ? undefined : outcome.compilationCacheCorrupt;
      if (corrupt !== undefined && namedBuildMachine(buildMachine))
        fail({
          code: COMPILATION_CACHE_CORRUPT,
          message: `${choice.machine}: ${corrupt}`,
          remedy: `Run the same command again. If the message says Stim did not empty the cache on ${choice.machine}, rerun with --remote-build local to build here.`,
          build: buildFailure,
        });
      const detail = !outcome.ok && outcome.remedy ? `${why} -- ${outcome.remedy}` : why;
      fallBack(`${choice.machine}: ${why}`, `offload failed: ${detail}`, {
        code: corrupt === undefined ? 'offload-failed' : COMPILATION_CACHE_CORRUPT,
        machine: choice.machine,
        remedy: outcome.ok ? undefined : workerFailureRemedy(choice.machine, outcome),
      });
      logWriter().write({ src: 'build', level: 'warn', event: 'offload_failed', msg: reason, machine: choice.machine });
      return false;
    }
    const { timings } = outcome;
    appPath = prepared;
    if (outcome.cacheHit) cacheHit = 'remote';
    builtOn = outcome.machine;
    offloadedTo = outcome.machine;
    offloadReason = `${candidate.reason}${placementDetail(choice)}`;
    handoff = outcome.handoff ?? null;
    stats.setPlacement({
      decision: 'offloaded',
      machine: outcome.machine,
      reason: offloadReason,
      buildMs: timings.totalMs,
    });
    phase(
      'build',
      `${outcome.cacheHit ? 'reused artifact from' : 'built on'} ${outcome.machine} in ${formatDuration(timings.totalMs)}: offer ${formatDuration(timings.offerMs)}, ` +
        `sync ${formatDuration(timings.syncMs)}, build ${formatDuration(timings.workerMs)}, fetch ${formatDuration(timings.fetchMs)}`,
    );
    compilationCache = outcome.compilationCache;
    phase('cache', `compilation cache on ${outcome.machine} ${compilationCacheActivityLine(compilationCache)}`);
    logWriter().write({
      src: 'build',
      level: 'info',
      event: 'offload_done',
      msg: `${outcome.cacheHit ? 'reused artifact from' : 'built on'} ${outcome.machine}`,
      timings,
    });
    return true;
  }

  let nodePinChecked = false;
  const warnNodePin = () => {
    if (nodePinChecked || !recipe.runsProjectNode) return;
    nodePinChecked = true;
    const warning = nodePinBuildWarning(root, context.env, { top: repositoryRoot(root) ?? root });
    if (warning)
      note(
        chalk.yellow(
          phaseLine(
            'build',
            `${warning}, and if .xcode.env.local beside the Podfile sets NODE_BINARY, set it to the node in that directory`,
          ),
        ),
      );
  };

  async function prepareSource(): Promise<IosSourcePreparation> {
    await recipe.prepare(() => miss(reasonForMiss([]).reason, true), warnNodePin);
    return recipe.reconcile();
  }

  async function revalidateSource({
    identity,
    mutationLabel,
  }: IosSourcePreparation): Promise<ReadyArtifact<string> | null> {
    if (cacheIneligible || !identity) {
      storeHash = null;
      storeKey = null;
      buildFailure = { ...buildFailure, fingerprint: null, cacheKey: null };
    } else if (identity.key !== storeKey) {
      storeHash = identity.hash;
      storeKey = identity.key;
      buildFailure = { ...buildFailure, fingerprint: storeHash, cacheKey: storeKey };
      const late = useBuildCache
        ? await recipe
            .cache()
            .resolve({ ...cacheTarget(storeKey), destinationDir: providerDownloadPath(workspaceOutputDir(root)) })
        : null;
      if (late) {
        const prepared = await installableCachedApp(late);
        if (prepared) {
          appPath = prepared;
          cacheHit = 'local';
          lateHit();
          phase('cache', `hit ${shortHash(storeHash)} (post-${mutationLabel} key)`);
          if (releasedWait) {
            waitedForBuild = releasedWait.facts;
            phase(
              'build',
              `waited ${formatDuration(waitedForBuild.ms)} for ${releasedWait.who}'s build -> installed from cache -- stim guide lifecycle concurrency`,
            );
          }
        }
      }
    }
    return appPath ? { ready: appPath } : null;
  }

  async function acquireRemoteArtifact(
    offload: Candidate,
    { rekeyedBy }: IosSourcePreparation,
  ): Promise<ReadyArtifact<string> | null> {
    explainMiss(rekeyedBy);
    step('compile');
    const uncached = recipe.offload?.uncached === true;
    if (!storeKey && !uncached)
      fallBack('no cache key to store the app under', 'offload failed: no cache key to store the app under');
    const choice = storeKey || uncached ? await chooseMachine(offload) : null;
    if (choice) await compileElsewhere({ choice, candidate: offload });
    return appPath ? { ready: appPath } : null;
  }

  async function compileHere(offload: Candidate | null, { rekeyedBy }: IosSourcePreparation): Promise<string> {
    warnNodePin();
    if (!offload) explainMiss(rekeyedBy);
    step('compile');
    if (offload && !offload.cacheOnly) {
      stats.setPlacement({
        decision: 'fell-back',
        slotWaitMs,
        deviceSlotWaitMs: stats.deviceSlotWaitMs(),
        reason: offloadFallback ?? 'offload failed',
        ...(fallbackMachine ? { machine: fallbackMachine } : {}),
      });
    } else {
      stats.setPlacement({
        decision: 'here',
        reason: hereReason,
        slotWaitMs,
        deviceSlotWaitMs: stats.deviceSlotWaitMs(),
      });
    }
    requireLocalBuild(buildMachine);
    builtOn = 'here';
    buildFailure = { ...buildFailure, builtOn };
    const tool = recipe.buildTool ?? 'xcodebuild';
    phase('build', `compiling ${configuration || 'Debug'} with ${tool}`);
    const result = await recipe.compile();
    compilationCache = result.compilationCache;
    if (!recipe.buildTool) phase('cache', `compilation cache ${compilationCacheActivityLine(compilationCache)}`);
    if (!result.ok) {
      phase('build', `FAILED after ${formatDuration(result.durationMs)}`);
      printDiagnostics(note, result, tool);
      const transcript = retainFailedTranscript(logFile);
      const report = result.compilationCacheCorruption
        ? await clearCorruptCompilationCache(result.compilationCacheCorruption, root)
        : { code: result.code, ...xcodeFailureReport(result, transcript, tool) };
      fail({
        code: report.code,
        message: report.message,
        remedy: report.remedy,
        logPath: transcript,
        build: { ...buildFailure, diagnostics: result.diagnostics },
      });
    }
    stats.setBuildMs(result.durationMs);
    phase('build', `ok (${formatDuration(result.durationMs)})`);
    appPath = result.appPath;
    bundleId = result.bundleId;

    return appPath;
  }

  async function storeArtifact(artifactPath: string): Promise<void> {
    if (storeKey && cachePolicy.write) {
      const key = storeKey;
      try {
        const stored = await withDrainingCancellation(context, signal, () =>
          storeTieredBuild({
            timeoutMs: buildUploadTimeoutMs(context.env),
            local: recipe.cache(),
            loadProvider,
            target: { projectRoot: root, platform: PLATFORM, key },
            sourcePath: artifactPath,
            overwrite: !useBuildCache || swapFellBack,
            warn: cacheWarn,
            signal,
          }),
        );
        const pending = stored.providerUpload;
        providerUpload = pending ? withDrainingCancellation(context, signal, () => pending) : null;
        void providerUpload?.catch(() => {});
        providerName = stored.providerName ?? providerName;
      } catch (e) {
        throwIfCancelled(signal, 'build cache storage');
        note(chalk.yellow(`Could not store the build in the shared cache: ${(e as Error)?.message || e}`));
      }
    }
  }

  async function finishArtifact(artifactPath: string): Promise<string> {
    let installPath = artifactPath;
    const prepared = await recipe.materialize(installPath, {
      fresh: true,
      ownTemporary: (directory) => run.own(directory),
    });
    if (!prepared)
      fail({
        code: 'STIM_INSTALL_FAILED',
        message: 'The project integration could not prepare the built app for installation.',
        remedy: 'Check the artifact preparation details above, then retry.',
        build: { ...buildFailure, appPath: installPath },
      });
    installPath = prepared;

    if (remote && !physical && storeHash) {
      uploadPending = d.uploadRemote({
        context,
        logWriter: logWriter(),
        provider: remote.provider,
        platform: PLATFORM,
        projectRoot: root,
        fingerprintHash: storeHash,
        buildPath: installPath,
        runOptions: recipe.expoCache?.runOptions ?? null,
      });
      void uploadPending.catch(() => {});
    }

    return installPath;
  }

  const acquired = await acquireArtifact<string, IosSourcePreparation, Candidate, FailArgs>(
    {
      platform: PLATFORM,
      command: 'stim ios',
      lifecycle: (driver) => {
        run = driver;
        return {
          resolve: async () => {
            await resolveInitialFingerprint();
            if (easBuild) return { kind: 'ready', artifact: appPath! };
            remote = await resolveRemoteArtifact();
            if (appPath) return { kind: 'cached', artifact: appPath };
            miss(reasonForMiss([]).reason);
            return { kind: 'miss' };
          },
          claim: useBuildCache
            ? async () => {
                await awaitSharedBuild();
                return appPath;
              }
            : undefined,
          reuse: async (cached) => {
            appPath = await prepareCachedArtifact(cached);
            if (appPath) lateHit();
            else if (swapFellBack) miss(reasonForMiss([]).reason);
            return appPath;
          },
          build: {
            placement: {
              select: () => {
                buildFailure = { fingerprint, cacheKey, cacheHit, cacheSkipped: !useBuildCache, buildMachine };
                return placeBuild();
              },
              acquire: acquireRemoteArtifact,
            },
            admit: takeBuildSlot,
            prepare: prepareSource,
            revalidate: revalidateSource,
            compile: compileHere,
            validate: async () => {
              await settleStoreKeyAfterCompile();
              return storeKey ? 'cacheable' : 'uncacheable';
            },
            store: storeArtifact,
            finish: finishArtifact,
          },
        };
      },
      settleBeforeRelease: async () => {
        await recipe.fingerprintCheck?.()?.join();
      },
      settleFailed: async () => {
        await settleArtifactCleanup(
          undefined,
          recipe.fingerprintCheck?.()?.cancel(),
          settleArtifactUploads(uploadPending, providerUpload),
        );
      },
      refuse: (error) => {
        if (error instanceof OffloadRefusal || error instanceof BuildHeadroomRefusal)
          return {
            code: error.code,
            message: error.message,
            remedy: error.remedy,
            build: { ...buildFailure, buildMachine, ...(builtOn ? { builtOn } : {}) },
          };
        if (error instanceof ArtifactRefusal)
          return { ...error.failure, build: { ...buildFailure, ...error.failure.build } };
        const cancelled = cancelledFailure(context, PLATFORM, {
          code: 'STIM_CANCELLED',
          message: 'during app preparation',
        });
        return cancelled
          ? { ...cancelled, build: { ...buildFailure, buildMachine, ...(builtOn ? { builtOn } : {}) } }
          : null;
      },
      releaseFailed: (subject, e) => note(chalk.dim(`Could not release ${subject}: ${(e as Error)?.message || e}`)),
      temporaryReleaseFailed: () => {},
    },
    { root, outputPath: recipe.outputPath, logFile, deps: d, context },
  );
  if (!acquired.ok) {
    await recipe.fingerprintCheck?.()?.cancel();
    return { ok: false, failure: acquired.failure, compilationCache };
  }
  appPath = acquired.artifact;
  const artifact: PreparedIosArtifact = {
    handoff,
    path: appPath,
    bundleId: bundleId ?? (cacheHit && storeKey ? storedAppId(PLATFORM, storeKey) : null),
    cache: {
      identity: storeHash && storeKey ? { fingerprint: storeHash, key: storeKey } : null,
      hit: cacheHit,
      providerName: (remote as LoadProjectProviderResult | null)?.name ?? providerName,
      buildMachine,
      ...(builtOn ? { builtOn } : {}),
      offloadedTo,
      offloadFallback: offloadedTo ? null : offloadFallback,
      offloadReason: offloadedTo ? offloadReason : null,
      readEnabled: useBuildCache,
      missReason: cacheHit ? null : missReason,
      waitedForBuild,
      compilation: compilationCache,
    },
    failureFields: {
      ...buildFailure,
      buildMachine,
      ...(builtOn ? { builtOn } : {}),
      fingerprint: storeHash,
      cacheKey: storeKey,
      cacheHit,
      cacheSkipped: !useBuildCache,
    },
    completeUploads: async () => {
      const uploadWasAbandoned = await finishIosUpload(uploadPending, remote, phase, note);
      const outcome = providerUploadOutcome(providerUpload ? await providerUpload : null, providerName, context.env);
      if (outcome) {
        if (outcome.warn) note(chalk.yellow(phaseLine('cache', outcome.line)));
        else phase('cache', outcome.line);
      }
      await settleFingerprintCheck(
        recipe.fingerprintCheck?.() ?? null,
        PLATFORM,
        (line) => note(chalk.yellow(phaseLine('fingerprint', line))),
        (record) => logWriter().write(record),
      );
      return abandonedRemote || uploadWasAbandoned;
    },
    release: async () => {
      await settleArtifactCleanup(
        undefined,
        recipe.fingerprintCheck?.()?.cancel(),
        settleArtifactUploads(providerUpload, uploadPending),
      );
      acquired.release();
    },
  };
  return { ok: true, artifact };
}

export async function acquireIosArtifactOrRecorded(
  recorded: RecordedBuild | null,
  request: IosArtifactRequest,
  d: IosArtifactDeps,
): Promise<IosArtifactResult> {
  return recorded ? recordedIosArtifact(recorded) : acquireIosArtifact(request, d);
}

/** The app `bundleId` as installed on the run's booted owned simulator; the run neither builds nor installs it. */
export async function installedIosArtifact({
  bundleId,
  booted,
  installedApp,
  runCommand,
}: {
  bundleId: string;
  booted: (() => Promise<{ ok: true; udid: string } | { ok: false; reason: string }>) | undefined;
  installedApp: (udid: string, bundleId: string) => Promise<string | null>;
  runCommand: string;
}): Promise<IosArtifactResult> {
  const device = booted ? await booted() : { ok: false as const, reason: 'The run has no owned simulator to boot.' };
  if (!device.ok) {
    return {
      ok: false,
      failure: {
        code: 'STIM_NO_DEVICE',
        message: device.reason,
        remedy: `Run \`${runCommand}\` to boot, install and launch it.`,
      },
      compilationCache: COMPILATION_CACHE_NOT_RUN,
    };
  }
  const appPath = await installedApp(device.udid, bundleId);
  if (!appPath) {
    return {
      ok: false,
      failure: {
        code: 'STIM_NO_RECORDED_BUILD',
        message: `${bundleId} is no longer installed on simulator ${device.udid}, so there is no app to relaunch without a build.`,
        remedy: `Run \`${runCommand}\` to build, install and launch it.`,
      },
      compilationCache: COMPILATION_CACHE_NOT_RUN,
    };
  }
  return recordedIosArtifact({ appPath, bundleId, builtAt: '' });
}

function recordedIosArtifact(recorded: RecordedBuild): { ok: true; artifact: PreparedIosArtifact } {
  return {
    ok: true,
    artifact: {
      path: recorded.appPath,
      bundleId: recorded.bundleId,
      cache: {
        identity: recorded.cache ? { fingerprint: recorded.cache.fingerprint, key: recorded.cache.key } : null,
        hit: recorded.cache?.hit ?? false,
        providerName: null,
        buildMachine: 'local',
        offloadedTo: null,
        offloadFallback: null,
        readEnabled: Boolean(recorded.cache),
        missReason: null,
        waitedForBuild: null,
        compilation: COMPILATION_CACHE_NOT_RUN,
      },
      failureFields: {},
      completeUploads: async () => false,
      release: () => {},
    },
  };
}
