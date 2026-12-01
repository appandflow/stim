import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { machineCapacity, placementWord } from '@stim-cli/core/state';
import { OffloadRefusal } from '../build-placement.ts';
import { filesystemBuildCapability } from '../cache/build-cache.ts';
import { skippedMissReason } from '../cache/miss-reason.ts';
import { processContext } from '../cli-operation.ts';
import { planFlagRefusal, planPayload } from '../commands/build-plan.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { hostedIosSelectors } from '../commands/ios/remote.ts';
import { iosProcessRuntime } from '../commands/ios/launch.ts';
import {
  deviceModelRefusal,
  resolveConfiguration,
  resolveDeviceType,
  resolveRuntime,
  resolveSchemeSelection,
} from '../commands/ios/support.ts';
import type { FailArgs, IosCommandOptions } from '../commands/ios/types.ts';
import type { DoctorContext, Finding } from '../diagnostics/doctor.ts';
import { runCaptured } from '../engine/deps.ts';
import { statsProjectKey } from '../engine/stats.ts';
import { COMPILATION_CACHE_UNAVAILABLE, HEARTBEAT_INTERVAL_MS, readBundleId } from '../engine/xcode.ts';
import { iosToolchainAsync, type BuildTarget } from '../engine/toolchain.ts';
import { planHostedDevice } from '../device-host/plan-placement.ts';
import { getExecutor } from '../exec.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import { manifestDigest } from '../offload/manifest.ts';
import { sourceManifest } from '../offload/native-source.ts';
import { iosSyncPlan } from '../offload/signing-files.ts';
import type { ProjectPluginIos } from '../project-plugin.ts';
import {
  parseIosRemote,
  remoteIosSetting,
  type ResolvedProjectSettings,
  SETTING_SHAPE_REMEDY,
  settingShapeErrors,
} from '../workspace/settings.ts';
import { readHostedNative } from '../workspace/placement-state.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import {
  IosRecipeRefusal,
  type IosArtifactContext,
  type IosArtifactRecipe,
  type IosCompileResult,
  type IosProject,
} from './ios-project.ts';
import type { IosOperationScope } from './ios-operation-scope.ts';
import { pluginCheckoutParam } from './plugin-offload.ts';
import type { ProjectDoctor } from './project-doctor.ts';
import type { PlanRefusal, ProjectPlanResult } from './project-plan.ts';

type Awaitable<T> = T | Promise<T>;

/** An iOS project type's own facts, as plain functions over plain data; the host builds the run, plan and doctor, and awaits each answer. */
export interface IosPlugin {
  /** Why the host never caches this project's builds. */
  cacheIneligible: string;
  configurationProblem(
    scheme: string | undefined,
    configuration: string | null | undefined,
  ): Awaitable<{ message: string; remedy: string } | null>;
  bundleId(root: string): Awaitable<string | null>;
  /** Why a build needs a simulator of its own; the host then refuses a hosted target and a build-only run. */
  simulator(root: string): Awaitable<{ reason: string; buildOnly: { message: string; remedy: string } } | null>;
  /** Whether a build compiles on output an earlier build left; undefined when the project cannot tell. */
  incremental(root: string, configuration: string | null, env: NodeJS.ProcessEnv): Awaitable<boolean | undefined>;
  build: ProjectPluginIos['build'];
  /** The built app's path and the failure diagnostics, read from the build's output and exit; `error` is a spawn failure. */
  result(run: {
    lines: readonly string[];
    exitCode: number | null;
    error: string | null;
  }): Awaitable<{ app: string | null; diagnostics: string[] }>;
  doctor(): Awaitable<Finding[]>;
}

/** The checkout an offloaded build asks for: the folder a repository-root app builds in, and the app's path to a second checkout. */
export interface IosPluginCheckout {
  name: string;
  sibling: string | null;
}

/** How a project type's iOS builds go to a build machine, run by the client, the machine's job and its build. */
export interface IosPluginOffload<
  Pins extends Record<string, unknown> = Record<string, unknown>,
  Payload extends Record<string, unknown> = Record<string, unknown>,
> {
  /** What an offloaded build of the app at `root` carries, or why it builds on this Mac. */
  plan(
    root: string,
    env: NodeJS.ProcessEnv,
  ): Awaitable<{ pins: Pins; payload: Payload; checkout: IosPluginCheckout } | { unsupported: string }>;
  /** The pins a request carries as this Stim reads them; null when they are malformed. */
  pins(value: unknown): Pins | null;
  /** The payload a build request carries as this Stim reads it; null when it is malformed. */
  payload(value: unknown): Payload | null;
  /** Why a machine refuses a malformed offer or build request. */
  malformed: { offer: string; start: string };
  /** Why a machine refuses the pins and payload (null in an offer) that `pins` and `payload` read; null when it accepts them. */
  check?(pins: Pins, payload: Payload | null): Promise<string | null>;
  /** What this machine lacks of the toolchain `pins` need, each with the commands that install it. */
  tools(pins: Pins, env: NodeJS.ProcessEnv): Awaitable<Array<{ reason: string; commands: string[] }>>;
  /** This machine's checkout for `pins`, and the commit a second checkout beside the app is placed at; null for none. */
  source(pins: Pins): Awaitable<{ dir: string; commit: string } | null>;
  /** Why the synced project at `root` cannot build with `payload`, as a build refusal; null when it can. */
  project(root: string, payload: Payload): Awaitable<{ code: string; message: string } | null>;
  /** The environment the build runs with, from this machine's; `sibling` is the placed second checkout, or null. */
  env(input: {
    root: string;
    payload: Payload;
    env: NodeJS.ProcessEnv;
    source: string | null;
    sibling: string | null;
  }): Awaitable<NodeJS.ProcessEnv>;
}

export interface IosPluginSource {
  id: string;
  name: string;
  version: string;
  buildTool: string;
  ios: IosPlugin;
  offload: IosPluginOffload;
  /** A project type built into Stim, whose machine build takes only Debug or Release and no scheme or architecture. */
  builtIn?: true;
}

type PlanResult = Awaited<ReturnType<IosPluginOffload['plan']>>;

/** The offload of a project type built into Stim, whose plan answers synchronously. */
export type BuiltInIosPluginOffload<
  Pins extends Record<string, unknown> = Record<string, unknown>,
  Payload extends Record<string, unknown> = Record<string, unknown>,
> = Omit<IosPluginOffload<Pins, Payload>, 'plan'> & {
  plan(root: string, env: NodeJS.ProcessEnv): Awaited<ReturnType<IosPluginOffload<Pins, Payload>['plan']>>;
};

export type BuiltInIosPluginSource = Omit<IosPluginSource, 'offload' | 'builtIn'> & {
  offload: BuiltInIosPluginOffload;
  builtIn: true;
};
type Planned = Exclude<PlanResult, { unsupported: string }>;

function checkedPlan(name: string, planned: PlanResult): PlanResult {
  if ('unsupported' in planned || pluginCheckoutParam(planned.checkout)) return planned;
  return { unsupported: `${name} asks for a checkout layout a build machine does not place` };
}

/** `offload.plan`, with the checkout layout a build machine would refuse turned into a reason to build here; synchronous when the plugin's plan is. */
export function pluginOffloadPlan(
  { name, offload }: IosPluginSource,
  root: string,
  env: NodeJS.ProcessEnv,
): Awaitable<PlanResult> {
  const planned = offload.plan(root, env);
  return planned instanceof Promise ? planned.then((each) => checkedPlan(name, each)) : checkedPlan(name, planned);
}

export async function pluginOffloadTarget(
  root: string,
  { id, version }: IosPluginSource,
  { pins }: Planned,
): Promise<BuildTarget> {
  return {
    platform: 'ios',
    local: await iosToolchainAsync(root, null),
    runtime: null,
    cocoapodsPinned: false,
    plugin: { id, version, pins },
  };
}

export async function runPluginIosBuild(
  { id, ios }: IosPluginSource,
  {
    root,
    scheme,
    configuration,
    simulator,
    arch = 'all',
    env,
    logWriter,
    onHeartbeat,
    estimateMs,
    scope,
    checkExit = scope !== undefined,
  }: {
    root: string;
    scheme?: string;
    configuration: string | null;
    simulator: string | null;
    arch?: Parameters<IosPlugin['build']>[0]['arch'];
    env: NodeJS.ProcessEnv;
    logWriter: NdjsonWriter;
    onHeartbeat: (line: string) => void;
    estimateMs: number | null;
    scope?: IosOperationScope;
    /** Whether a build that exits nonzero, on a signal or with a spawn error fails even when `result` names an app. */
    checkExit?: boolean;
  },
): Promise<IosCompileResult> {
  const { argv, env: buildEnv } = await ios.build({ root, scheme, configuration, simulator, arch, env });
  const run = await runCaptured({
    cmd: argv[0],
    args: argv.slice(1),
    cwd: root,
    env: buildEnv,
    spawn: (file, args, opts) => getExecutor().spawn(file, args, opts),
    managedContext: scope?.context,
    now: Date.now,
    heartbeatMs: HEARTBEAT_INTERVAL_MS,
    onHeartbeat,
    logWriter,
    event: `${id}_build`,
    label: 'build',
    estimateMs,
  });
  const common = {
    durationMs: run.durationMs,
    transcriptLines: run.transcript.length,
    compilationCache: COMPILATION_CACHE_UNAVAILABLE,
  };
  const { app, diagnostics: errors } = await ios.result({
    lines: run.transcript,
    exitCode: run.code,
    error: run.error ? String(run.error) : null,
  });
  if (app && (!checkExit || (run.code === 0 && !run.signal && !run.error))) {
    const appPath = isAbsolute(app) ? app : resolve(root, app);
    const bundleId = existsSync(appPath) ? await readBundleId(appPath) : null;
    if (bundleId) return { ...common, ok: true, appPath, bundleId };
  }
  return {
    ...common,
    ok: false,
    code: 'STIM_BUILD_FAILED',
    diagnostics: errors.slice(0, 10).map((message) => ({ message })),
    truncated: Math.max(0, errors.length - 10),
    exitCode: run.code,
    tail: run.transcript.slice(-20),
  };
}

async function compile(
  root: string,
  source: IosPluginSource,
  context: IosArtifactContext,
  booting: ReturnType<NonNullable<IosArtifactContext['target']['booted']>> | null,
  scope?: IosOperationScope,
): Promise<IosCompileResult> {
  const run = (simulator: string | null) =>
    runPluginIosBuild(source, {
      root,
      scheme: context.buildScheme,
      configuration: context.configuration,
      simulator,
      arch: context.target.arch ?? context.target.keyArch ?? 'all',
      env: context.operation?.env ?? {},
      logWriter: context.logWriter(),
      onHeartbeat: context.note,
      estimateMs: context.estimates().coldBuildMs,
      scope,
    });
  if (!booting) {
    const needs = await source.ios.simulator(root);
    if (needs) throw new IosRecipeRefusal({ code: 'STIM_BAD_ARG', ...needs.buildOnly });
    return run(null);
  }
  const booted = await booting;
  if (!booted.ok)
    throw new IosRecipeRefusal({
      code: 'STIM_NO_DEVICE',
      message: booted.reason,
      remedy: 'Run stim ios again to re-establish an owned simulator for this workspace.',
    });
  return run(booted.udid);
}

function pluginRecipe(
  root: string,
  source: IosPluginSource,
  context: IosArtifactContext,
  scope?: IosOperationScope,
): IosArtifactRecipe {
  const { ios } = source;
  let booting: ReturnType<NonNullable<IosArtifactContext['target']['booted']>> | null = null;
  const boot = () => (booting ??= context.target.booted?.() ?? null);
  let plan: Awaitable<PlanResult> | undefined;
  let settled: PlanResult | undefined;
  const offloadPlan = () => {
    if (!plan) {
      plan = pluginOffloadPlan(source, root, context.operation?.env ?? {});
      if (plan instanceof Promise) plan = plan.then((result) => (settled = result));
      else settled = plan;
    }
    return plan;
  };
  const offloaded = (): Planned => {
    void offloadPlan();
    if (!settled) throw new Error(`An ${source.name} offload was not planned yet`);
    if ('unsupported' in settled) throw new Error(`An ${source.name} offload has no plan: ${settled.unsupported}`);
    return settled;
  };
  return {
    buildTool: source.buildTool,
    identity: async () => {
      const incremental = await ios.incremental(root, context.configuration, context.operation?.env ?? {});
      return { cacheIneligible: ios.cacheIneligible, ...(incremental === undefined ? {} : { incremental }) };
    },
    cache: () =>
      filesystemBuildCapability({
        context: context.operation,
        sources: null,
        readAppId: (path) => readBundleId(path),
      }),
    beforeLocalBuild: async () => {
      await boot();
    },
    prepare: async () => {},
    reconcile: async () => ({ identity: null, rekeyedBy: [], mutationLabel: '' }),
    validate: async () => null,
    validateExternal() {
      throw new IosRecipeRefusal({
        code: 'STIM_BAD_ARG',
        message: `The ${source.name} integration does not use external builds.`,
        remedy: 'Build the app with stim ios.',
      });
    },
    materialize: async (path) => path,
    compile: () => compile(root, source, context, boot(), scope),
    explain: () => ({ reason: skippedMissReason(ios.cacheIneligible), diff: null }),
    untrackedLine: () => null,
    expoCache: null,
    offload: {
      uncached: true,
      context: async () => {
        const runtime = context.target.offloadRuntime();
        const planned = context.target.offloadRefusal || !runtime ? null : await offloadPlan();
        return {
          runtime,
          unsupported:
            context.target.offloadRefusal ??
            (!runtime
              ? 'no simulator runtime is available for worker selection'
              : planned && 'unsupported' in planned
                ? planned.unsupported
                : null),
        };
      },
      target: async () => {
        await offloadPlan();
        return pluginOffloadTarget(root, source, offloaded());
      },
      request: (runtime) => {
        const { pins, payload, checkout } = offloaded();
        const plugin = { id: source.id, version: source.version, pins, payload, checkout };
        return {
          platform: 'ios',
          runtime,
          configuration: context.configuration,
          scheme: source.builtIn ? null : (context.buildScheme ?? null),
          isExpo: false,
          optimizations: null,
          plugin: source.builtIn ? plugin : { ...plugin, arch: context.target.arch ?? context.target.keyArch ?? 'all' },
        };
      },
      syncPlan: iosSyncPlan,
      unchanged: async (sourceDigest) => {
        const signal = context.operation?.signal;
        const found = await repoRootAsync(root, { env: context.operation?.env, signal });
        if (found === null) return false;
        const repoRoot = realpathSync(found);
        const files = await sourceManifest(repoRoot, false, signal);
        const synced = await iosSyncPlan(
          repoRoot,
          files.map((file) => file.path),
        );
        return sourceDigest === manifestDigest(files.filter((file) => !synced.omit.has(file.path)));
      },
    },
  };
}

async function schemeProblem(
  ios: IosPlugin,
  scheme: string | undefined,
  configuration: string | null | undefined,
): Promise<FailArgs | null> {
  const problem = await ios.configurationProblem(scheme, configuration);
  return problem ? { code: 'STIM_BAD_ARG', ...problem } : null;
}

async function pluginBuildPlacement(
  root: string,
  source: IosPluginSource,
  preference: string,
  env: NodeJS.ProcessEnv,
): Promise<{ refusal: PlanRefusal } | { buildPlacement: { preference: string; reason: string } } | null> {
  if (placementWord(preference) === 'local') return null;
  const planned = await pluginOffloadPlan(source, root, env);
  if (!('unsupported' in planned)) return null;
  const { buildPlacementCandidates, offloadPlacement } = await import('../offload/client.ts');
  const { machines, localEnabled } = buildPlacementCandidates(preference);
  try {
    const placement = offloadPlacement({
      machines: machines.length,
      here: machineCapacity(),
      unsupported: planned.unsupported,
      localEnabled,
      selected: preference,
    });
    return { buildPlacement: { preference, reason: `builds on this machine: ${placement.reason}` } };
  } catch (error) {
    if (!(error instanceof OffloadRefusal)) throw error;
    return { refusal: { code: error.code, message: error.message, remedy: error.remedy } };
  }
}

async function planPluginIos(
  root: string,
  source: IosPluginSource,
  options: IosCommandOptions,
  { context, settings }: ResolvedProjectSettings,
  operation: StimContext,
): Promise<ProjectPlanResult> {
  if (options.easProfile !== undefined) return { refusal: planFlagRefusal('--eas-profile') };
  const [shapeError, ...moreShapeErrors] = settingShapeErrors(settings);
  if (shapeError)
    return {
      refusal: { code: 'STIM_BAD_ARG', message: shapeError, remedy: SETTING_SHAPE_REMEDY },
      lines: moreShapeErrors,
    };
  const remote = options.remote !== undefined ? parseIosRemote(options.remote) : remoteIosSetting(settings);
  if (remote?.kind === 'backend')
    return {
      refusal: {
        code: 'STIM_BAD_ARG',
        message: 'This project integration does not support the remote iOS target.',
        remedy: 'Use a local iOS simulator for this integration.',
      },
    };
  const { ios } = source;
  const hostedUnsupported = (await ios.simulator(root))?.reason;
  if (remote && hostedUnsupported && (remote.machine !== 'auto' || remote.placement === 'remote-only'))
    return {
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `This app cannot run on a hosted iOS simulator: ${hostedUnsupported}.`,
        remedy: 'Run it on a simulator on this Mac with --remote local, or unset ios.remote.',
      },
    };
  const layers = DEFAULT_DEPS.settingsLayers(context);
  const slot = options.slot ?? 'default';
  const modelRefusal = await deviceModelRefusal({
    slot,
    deviceTypeFlag: options.deviceType,
    runtimeFlag: options.runtime,
    deviceType: resolveDeviceType(options.deviceType, settings),
    runtime: resolveRuntime(options.runtime, settings),
    deviceTypeOrigin: DEFAULT_DEPS.settingOriginScope(layers, 'ios.deviceType'),
    runtimeOrigin: DEFAULT_DEPS.settingOriginScope(layers, 'ios.runtime'),
    physical: false,
    hosted: remote !== null && !hostedUnsupported,
    remoteBackend: null,
    listRuntimes: DEFAULT_DEPS.listIosRuntimes,
    signal: operation.signal,
  });
  if (modelRefusal) return { refusal: modelRefusal };
  let recorded;
  try {
    recorded = remote && hostedUnsupported ? readHostedNative(root, 'ios', slot)[slot] : undefined;
  } catch (error) {
    return {
      refusal: {
        code: 'STIM_HOSTING_REFUSED',
        message: error instanceof Error ? error.message : String(error),
        remedy:
          error instanceof Error && 'remedy' in error && typeof error.remedy === 'string'
            ? error.remedy
            : 'Run stim stop to reconcile the recorded hosted placement, then plan again.',
      },
    };
  }
  if (recorded)
    return {
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `This workspace's iOS simulator runs on ${recorded.machine}; run stim stop first.`,
        remedy: 'Run stim stop, then stim ios to run it on this Mac.',
      },
    };
  const configuration = resolveConfiguration(options.configuration, settings);
  const configurationProblem = await schemeProblem(ios, resolveSchemeSelection(options, settings), configuration);
  if (configurationProblem)
    return {
      refusal: {
        code: configurationProblem.code,
        message: configurationProblem.message ?? '',
        remedy: configurationProblem.remedy ?? '',
      },
    };
  let devicePlacement = remote && hostedUnsupported ? `this machine; ${hostedUnsupported}` : 'this machine';
  if (remote && !hostedUnsupported) {
    const planned = await planHostedDevice({
      operation,
      root,
      slot,
      platform: 'ios',
      machine: remote.machine,
      buildMachine: options.remoteBuild,
      ...(remote.placement ? { placement: remote.placement } : {}),
      selectors: hostedIosSelectors(
        resolveDeviceType(options.deviceType, settings),
        resolveRuntime(options.runtime, settings),
      ),
      sameKey: () => true,
    });
    if (planned.kind === 'refused')
      return { refusal: { code: planned.code, message: planned.message, remedy: planned.remedy } };
    devicePlacement = planned.kind === 'unknown' ? `unknown; ${planned.reason}` : planned.placement;
  }
  const placement = await pluginBuildPlacement(root, source, options.remoteBuild ?? 'auto', operation.env);
  const plan = planPayload(
    {
      platform: 'ios',
      slot,
      root,
      projectKey: statsProjectKey({ root, commonDir: context.gitCommonDir, repoRoot: context.repoRoot }),
    },
    {
      fingerprint: null,
      cacheKey: null,
      cacheHit: false,
      provider: null,
      cacheSkipped: false,
      prebuild: null,
      missReason: skippedMissReason(ios.cacheIneligible),
      refusal: placement && 'refusal' in placement ? placement.refusal : null,
    },
    await ios.incremental(root, configuration, operation.env),
  );
  const bundleId = await ios.bundleId(root);
  return {
    ...plan,
    placement: devicePlacement,
    ...(placement && 'buildPlacement' in placement ? { buildPlacement: placement.buildPlacement } : {}),
    ...(bundleId ? { bundleId } : {}),
  };
}

export async function pluginIosProject(
  root: string,
  source: IosPluginSource,
  scope?: IosOperationScope,
): Promise<IosProject> {
  const { ios } = source;
  const hostedUnsupported = (await ios.simulator(root))?.reason;
  return {
    plan: (options, resolved, operation) =>
      planPluginIos(root, source, options, resolved, operation ?? processContext(root)),
    isExpo: false,
    targets: hostedUnsupported ? ['simulator'] : ['simulator', 'hosted'],
    ...(hostedUnsupported ? { hostedUnsupported } : {}),
    eas: false,
    runtimeKind: () => 'process',
    bundleId: () => ios.bundleId(root),
    schemeProblem: (scheme, configuration) => schemeProblem(ios, scheme, configuration),
    runtime: () => iosProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })),
    artifact: (context) => pluginRecipe(root, source, context, scope),
  };
}

/** `hostFindings` are the findings the host still computes for this project type, after the plugin's own. */
export function pluginIosDoctor(
  source: BuiltInIosPluginSource,
  hostFindings: (context: DoctorContext) => Finding[],
): ProjectDoctor {
  return {
    inspect: async (context) => {
      if (context.options.platform && context.options.platform !== 'ios') return [];
      return [...(await source.ios.doctor()), ...hostFindings(context)];
    },
    offloadTargets: ({ root, options: { platform, operation, remoteEnv } }) => {
      if (platform && platform !== 'ios') return null;
      const plan = checkedPlan(source.name, source.offload.plan(root, operation?.env ?? remoteEnv ?? {}));
      return 'unsupported' in plan ? null : async () => [await pluginOffloadTarget(root, source, plan)];
    },
  };
}
