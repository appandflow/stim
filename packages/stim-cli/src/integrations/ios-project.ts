import type { StimContext } from '@stim-cli/core';
import type { LocalBuildCache } from '@stim-cli/cache';
import type { FingerprintCheck } from '../fingerprint/operation.ts';
import type { BuildMissReason } from '@stim-cli/core/state';
import type { IosRuntimeKind, IosRuntimePlan } from '../commands/ios/launch.ts';
import type { FailArgs, IosCommandOptions } from '../commands/ios/types.ts';
import type { ProjectPlanResult } from './project-plan.ts';
import type { ResolvedProjectSettings } from '../workspace/settings.ts';
import type { BuildIosResult } from '../engine/xcode.ts';
import type { SimulatorArch } from '../engine/agent-device.ts';
import type { BuildPhase } from '../engine/build-progress.ts';
import type { RunEstimates } from '../engine/stats.ts';
import type { LoadProjectProviderResult } from '../engine/remote-cache.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import type { artifactCachePolicy, Optimizations } from '../optimizations.ts';
import type { chooseBuildMachine, offloadBuild } from '../offload/client.ts';

interface IosArtifactIdentity {
  hash: string;
  key: string;
}

export interface IosSourcePreparation {
  identity: IosArtifactIdentity | null;
  rekeyedBy: string[];
  mutationLabel: string;
}

export type IosCompileResult = Pick<BuildIosResult, 'durationMs' | 'transcriptLines' | 'compilationCache'> &
  (
    | { ok: true; appPath: string; bundleId: string }
    | Omit<Extract<BuildIosResult, { ok: false }>, 'durationMs' | 'transcriptLines' | 'compilationCache'>
  );

export interface IosArtifactRecipe {
  /** A folder on the volume the build writes most to, read when the build starts; the checkout when absent. */
  outputPath?: () => string;
  /** The tool named in local build progress and failures; xcodebuild when absent. */
  buildTool?: string;
  /** The app is cached only in this machine's store: no cache provider and no build machine's artifact cache. */
  localCacheOnly?: true;
  /** `incremental` says whether an uncached build compiles on output an earlier build left. */
  /** `stderrTail` is the last stderr lines of a fingerprint evaluator that failed. */
  identity(): Promise<IosArtifactIdentity | { cacheIneligible: string; incremental?: boolean; stderrTail?: string[] }>;
  /** The background check of a memoized fingerprint that identity() used, if any. */
  fingerprintCheck?(): FingerprintCheck | null;
  cache(): LocalBuildCache;
  /**
   * The local build runs the project's own Node code on the `node` first on `PATH`; `prepare` calls `beforeProjectNode`
   * right before a step here runs it.
   */
  runsProjectNode?: true;
  /** Settles before a build on this machine takes its build slot; not awaited for a build placed elsewhere. */
  beforeLocalBuild?(): Promise<void>;
  prepare(beforePrepare: () => void, beforeProjectNode?: () => void): Promise<void>;
  reconcile(): Promise<IosSourcePreparation>;
  validate(): Promise<IosArtifactIdentity | null>;
  validateExternal(path: string): void | Promise<void>;
  materialize(path: string, options: { fresh: boolean; ownTemporary(directory: string): void }): Promise<string | null>;
  compile(): Promise<IosCompileResult>;
  explain(rekeyedBy: string[]): { reason: BuildMissReason; diff: Record<string, unknown> | null };
  untrackedLine(): string | null;
  expoCache: {
    load(hasStimProvider: boolean): Promise<LoadProjectProviderResult>;
    runOptions: { configuration?: string; arch?: string } | null;
  } | null;
  offload: {
    /** The app is never cached: an offloaded build is keyed by the synced sources and installed without a cache store. */
    uncached?: true;
    context():
      | { runtime: string | null; unsupported: string | null }
      | Promise<{ runtime: string | null; unsupported: string | null }>;
    target(
      runtime: string,
    ): Parameters<typeof chooseBuildMachine>[0]['target'] | Promise<Parameters<typeof chooseBuildMachine>[0]['target']>;
    request(runtime: string): Extract<Parameters<typeof offloadBuild>[0]['request'], { platform: 'ios' }>;
    fingerprintInputs?: Parameters<typeof offloadBuild>[0]['fingerprintInputs'];
    /** Whether the sources still match the build; an uncached offload passes the digest of the sources it synced. */
    unchanged(sourceDigest?: string): Promise<boolean>;
    /** The identity of an app the machine built under another fingerprint, after its own pod install. */
    rekeyed?(fingerprint: string): IosArtifactIdentity;
  } | null;
}

export interface IosArtifactContext {
  operation?: StimContext;
  root: string;
  logFile: string;
  configuration: string | null;
  buildScheme?: string;
  buildProfile?: string;
  target: {
    udid: string | null;
    destination: string | null;
    sdk: string;
    arch: SimulatorArch | null;
    keyArch: SimulatorArch | null;
    offloadRuntime(): string | null;
    hostedArchitecture?: SimulatorArch;
    offloadRefusal: string | null;
    /** Settles once this run's own boot of the workspace simulator has finished; absent when the run boots none. */
    booted?(): Promise<{ ok: true; udid: string } | { ok: false; reason: string }>;
  };
  device: {
    udid: string;
    lanAddress: string | null;
    metroPort: number | null;
    signingName: string | null;
    signingSha1: string | null;
  } | null;
  easProfile?: string;
  optimizations: Optimizations['ios'];
  cache: ReturnType<typeof artifactCachePolicy>;
  phase(name: unknown, text: string): void;
  note(line: string): void;
  logWriter(): NdjsonWriter;
  estimates(): RunEstimates;
  step(phase: BuildPhase): void;
  setPodsMs(ms: number): void;
}

export interface IosProject {
  plan?(
    options: IosCommandOptions,
    resolved: ResolvedProjectSettings,
    operation?: StimContext,
  ): Promise<ProjectPlanResult>;
  isExpo: boolean;
  bundleId(): string | null | Promise<string | null>;
  schemeProblem(scheme: string | undefined, configuration?: string | null): FailArgs | null | Promise<FailArgs | null>;
  targets: readonly ('simulator' | 'physical' | 'remote' | 'hosted')[];
  /** Why this project leaves out the hosted target, which refusals and automatic placement name. */
  hostedUnsupported?: string;
  /** Why a launch in a Debug configuration leaves out the hosted target, which a Release launch keeps. */
  debugHostedUnsupported?: string;
  /** A plugin module's project whose builds can go to a build machine, so a non-Mac host does not refuse them up front. */
  offloads?: true;
  eas: boolean;
  runtimeKind(configuration: string | null): IosRuntimeKind;
  runtime(args: {
    configuration: string | null;
    prepareMetro: IosRuntimePlan['prepare'];
    prepareEmbedded: IosRuntimePlan['prepare'];
  }): IosRuntimePlan;
  artifact(context: IosArtifactContext): IosArtifactRecipe;
}

export class IosRecipeRefusal extends Error {
  readonly failure: FailArgs;

  constructor(failure: FailArgs) {
    super(failure.message ?? failure.code);
    this.failure = failure;
  }
}
