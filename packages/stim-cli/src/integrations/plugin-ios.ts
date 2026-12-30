import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { machineCapacity, placementWord } from '@stim-cli/core/state';
import { OffloadRefusal } from '../build-placement.ts';
import { buildCacheKey, filesystemBuildCapability } from '../cache/build-cache.ts';
import { explainBuildMiss, skippedMissReason } from '../cache/miss-reason.ts';
import { processContext } from '../cli-operation.ts';
import { planFlagRefusal, planPayload } from '../commands/build-plan.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { hostedIosSelectors } from '../commands/ios/remote.ts';
import { iosProcessRuntime, type IosRuntimePlan } from '../commands/ios/launch.ts';
import {
  deviceModelRefusal,
  isReleaseConfiguration,
  resolveConfiguration,
  resolveDeviceType,
  resolveRuntime,
  resolveSchemeSelection,
} from '../commands/ios/support.ts';
import type { FailArgs, IosCommandOptions } from '../commands/ios/types.ts';
import type { Finding } from '../diagnostics/doctor.ts';
import { withSccache } from '../engine/sccache.ts';
import { runCaptured } from '../engine/deps.ts';
import { statsProjectKey } from '../engine/stats.ts';
import {
  COMPILATION_CACHE_UNAVAILABLE,
  HEARTBEAT_INTERVAL_MS,
  parseCompilationCacheActivity,
  readBundleId,
} from '../engine/xcode.ts';
import { iosToolchainAsync, type BuildTarget } from '../engine/toolchain.ts';
import { planHostedDevice } from '../device-host/plan-placement.ts';
import { getExecutor } from '../exec.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import { manifestDigest } from '../offload/manifest.ts';
import { sourceManifest } from '../offload/native-source.ts';
import { fillDevServerUrl, type ProjectPluginIos, type ProjectPluginIosLaunch } from '../project-plugin.ts';
import {
  parseIosRemote,
  remoteIosSetting,
  type ResolvedProjectSettings,
  SETTING_SHAPE_REMEDY,
  settingShapeErrors,
} from '../workspace/settings.ts';
import { devServerProbeAt } from '../stimd/metro/state.ts';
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
import { xcodeToolchain } from './native-xcode-ios.ts';
import { keyAfterBuild, pluginCacheIdentity, type PluginCacheIdentity } from './plugin-cache.ts';
import { pluginCheckoutParam } from './plugin-offload.ts';
import type { PlanRefusal, ProjectPlanResult } from './project-plan.ts';

type Awaitable<T> = T | Promise<T>;

export const PLAN_SKIPS_PLUGIN_CACHE = 'a plan does not look up plugin builds in the cache; the build itself does';

/** An iOS project type's own facts, as plain functions over plain data; the host builds the run, plan and doctor, and awaits each answer. */
export interface IosPlugin {
  /** Why the host does not cache this project's builds when the module has no `cache` member. */
  cacheIneligible: string;
  /** The module's cache plan for a build, checked only as an object; a throw is a reason to build uncached. */
  cache?(input: Parameters<ProjectPluginIos['build']>[0]): Promise<Record<string, unknown>>;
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
  dependencies(pins: Pins): Awaitable<{ bun?: string } | null>;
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
  compilerCache?: 'sccache';
  id: string;
  name: string;
  package: string;
  version: string;
  /** The lockfile integrity of a plugin installed with `stim plugin add`; absent for one loaded from a directory. */
  integrity?: string;
  buildTool: string;
  ios: IosPlugin;
  offload: IosPluginOffload;
  /** Whether `offload` can send a build to a build machine. */
  offloads?: true;
}

type PlanResult = Awaited<ReturnType<IosPluginOffload['plan']>>;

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

/** The plugin a build machine is asked for: its id, package, version and, for an install, its integrity. */
function pluginIdentity({ id, package: pkg, version, integrity }: IosPluginSource) {
  return { id, package: pkg, version, ...(integrity === undefined ? {} : { integrity }) };
}

export async function pluginOffloadTarget(
  root: string,
  source: IosPluginSource,
  { pins }: Planned,
): Promise<BuildTarget> {
  return {
    platform: 'ios',
    local: await iosToolchainAsync(root, null),
    runtime: null,
    cocoapodsPinned: false,
    plugin: { ...pluginIdentity(source), pins },
  };
}

export async function runPluginIosBuild(
  {
    id,
    ios,
    compilerCache,
  }: Pick<IosPluginSource, 'id' | 'compilerCache'> & {
    ios: Pick<IosPlugin, 'build' | 'result'>;
  },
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
    signal = scope?.context.signal,
    sccacheDir,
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
    signal?: AbortSignal;
    sccacheDir?: string;
    /** Whether a build that exits nonzero, on a signal or with a spawn error fails even when `result` names an app. */
    checkExit?: boolean;
  },
): Promise<IosCompileResult> {
  const { argv, env: buildEnv } = await ios.build({ root, scheme, configuration, simulator, arch, env });
  const capture = (childEnv: NodeJS.ProcessEnv) =>
    runCaptured({
      cmd: argv[0],
      args: argv.slice(1),
      cwd: root,
      env: childEnv,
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
  const run =
    compilerCache === 'sccache'
      ? await withSccache(root, buildEnv, capture, { context: scope?.context, signal, cacheDir: sccacheDir })
      : await capture(buildEnv);
  const common = {
    durationMs: run.durationMs,
    transcriptLines: run.transcript.length,
    compilationCache:
      run.transcript.map(parseCompilationCacheActivity).findLast((each) => each !== null) ??
      COMPILATION_CACHE_UNAVAILABLE,
  };
  const { app, diagnostics: errors } = await ios.result({
    lines: run.transcript,
    exitCode: run.code,
    error: run.error ? String(run.error) : null,
  });
  let rejected: string | null = null;
  if (app && (!checkExit || (run.code === 0 && !run.signal && !run.error))) {
    const appPath = isAbsolute(app) ? app : resolve(root, app);
    const exists = existsSync(appPath);
    const bundleId = exists ? await readBundleId(appPath) : null;
    if (bundleId) return { ...common, ok: true, appPath, bundleId };
    rejected = `named the app ${appPath}, which ${exists ? 'has no readable bundle id' : 'does not exist'}`;
  }
  const how =
    rejected ??
    (run.error
      ? `could not start, ${String(run.error)}`
      : run.signal
        ? `ended on ${run.signal}`
        : run.code === 0
          ? 'exited 0 without naming an app'
          : `exited ${run.code}`);
  const fallback = `The ${id} build failed with no diagnostic: it ${how}. stim logs --source build shows its output.`;
  for (const msg of errors.length ? errors : [fallback])
    logWriter.write({ src: 'build', level: 'error', event: 'build_diagnostic', msg });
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
  const env = context.operation?.env ?? {};
  const signal = context.operation?.signal;
  const arch = context.target.arch ?? context.target.keyArch ?? 'all';
  let cached: PluginCacheIdentity | null = null;
  let ineligible = ios.cacheIneligible;
  const read = async (cache: NonNullable<IosPlugin['cache']>) =>
    pluginCacheIdentity({
      source,
      member: 'ios.cache',
      root,
      build: { configuration: context.configuration, scheme: context.buildScheme ?? null, arch },
      plan: () =>
        cache({
          root,
          scheme: context.buildScheme,
          configuration: context.configuration,
          simulator: context.target.udid ?? null,
          arch,
          env,
        }),
      toolchain: () => xcodeToolchain(context.target.sdk, context.operation),
      env,
      signal,
    });
  const keyed = ({ snapshot }: PluginCacheIdentity) => ({
    hash: snapshot.hash,
    key: buildCacheKey('ios', snapshot.hash, {
      configuration: context.configuration ?? 'Debug',
      scheme: context.buildScheme,
      isSimulator: true,
      arch,
    }),
  });
  return {
    buildTool: source.buildTool,
    localCacheOnly: true,
    identity: async () => {
      if (ios.cache) {
        const found = await read(ios.cache);
        if (!('cacheIneligible' in found)) {
          cached = found;
          return keyed(found);
        }
        ineligible = found.cacheIneligible;
      }
      const incremental = await ios.incremental(root, context.configuration, env);
      return { cacheIneligible: ineligible, ...(incremental === undefined ? {} : { incremental }) };
    },
    cache: () =>
      filesystemBuildCapability({
        context: context.operation,
        sources: cached?.sources ?? null,
        readAppId: (path) => readBundleId(path),
      }),
    beforeLocalBuild: async () => {
      await boot();
    },
    prepare: async () => {},
    reconcile: async () => ({ identity: cached && keyed(cached), rekeyedBy: [], mutationLabel: '' }),
    validate: async () => {
      if (!cached || !ios.cache) return null;
      return keyAfterBuild(cached, await read(ios.cache), keyed(cached), (line) =>
        context.operation?.output('stderr', `${line}\n`),
      );
    },
    validateExternal() {
      throw new IosRecipeRefusal({
        code: 'STIM_BAD_ARG',
        message: `The ${source.name} integration does not use external builds.`,
        remedy: 'Build the app with stim ios.',
      });
    },
    materialize: async (path) => path,
    compile: () => compile(root, source, context, boot(), scope),
    explain: (rekeyedBy) => {
      if (!cached) return { reason: skippedMissReason(ineligible), diff: null };
      const { reason } = explainBuildMiss({
        root,
        platform: 'ios',
        current: { hash: cached.snapshot.hash, sources: cached.sources },
        rekeyedBy,
      });
      return { reason, diff: null };
    },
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
        return {
          platform: 'ios',
          runtime,
          configuration: context.configuration,
          scheme: context.buildScheme ?? null,
          isExpo: false,
          optimizations: null,
          plugin: {
            ...pluginIdentity(source),
            pins,
            payload,
            checkout,
            arch: context.target.arch ?? context.target.keyArch ?? 'all',
          },
        };
      },
      unchanged: async (sourceDigest) => {
        const found = await repoRootAsync(root, { env: context.operation?.env, signal });
        if (found === null) return false;
        const repoRoot = realpathSync(found);
        return sourceDigest === manifestDigest(await sourceManifest(repoRoot, false, signal));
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
  launch: ProjectPluginIosLaunch,
  devServer: boolean,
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
  const configuration = resolveConfiguration(options.configuration, settings);
  const hostedUnsupported =
    (await hostedProblem(ios, root, launch)) ??
    (devServer && !isReleaseConfiguration(configuration) ? DEBUG_HOSTED_UNSUPPORTED : undefined);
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
      missReason: skippedMissReason(ios.cache ? PLAN_SKIPS_PLUGIN_CACHE : ios.cacheIneligible),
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

// @ref LLP 0023#project-plugin-launch-data -- a hosted simulator's launch takes no arguments, so a plugin that declares some runs here only
async function hostedProblem(
  ios: IosPlugin,
  root: string,
  launch: ProjectPluginIosLaunch,
): Promise<string | undefined> {
  return (
    (await ios.simulator(root))?.reason ??
    (launch.arguments?.length ? 'a hosted simulator does not pass the launch arguments its plugin declares' : undefined)
  );
}

// @ref LLP 0023#project-plugin-dev-server -- a debug launch reaches the dev server on this Mac's localhost, which a hosted simulator does not share
const DEBUG_HOSTED_UNSUPPORTED = "a Debug build loads its JavaScript from the plugin's dev server on this Mac";

// @ref LLP 0023#project-plugin-dev-server -- a debug launch ensures the dev server and passes its URL; it is verified when the process lives and the server answers
function devServerRuntime(
  root: string,
  prepareMetro: IosRuntimePlan['prepare'],
  launch: ProjectPluginIosLaunch,
): IosRuntimePlan {
  const plan = iosProcessRuntime(
    async () => {
      const prepared = await prepareMetro();
      if (!prepared.ok) return prepared;
      const at = prepared.prepared.metroPort;
      if (at !== null) {
        const url = (launch.devServerArguments ?? []).map((arg) => fillDevServerUrl(arg, at));
        plan.launchArguments = [...(launch.arguments ?? []), ...url];
        const probe = devServerProbeAt(root);
        plan.devServer = probe ? { port: at, path: probe.path } : { port: at };
      }
      return { ok: true, prepared: { metroPort: null } };
    },
    'process',
    launch.arguments,
  );
  return plan;
}

export async function pluginIosProject(
  root: string,
  source: IosPluginSource,
  scope?: IosOperationScope,
  launch: ProjectPluginIosLaunch = {},
  devServer = false,
): Promise<IosProject> {
  const { ios } = source;
  const hostedUnsupported = await hostedProblem(ios, root, launch);
  return {
    plan: (options, resolved, operation) =>
      planPluginIos(root, source, launch, devServer, options, resolved, operation ?? processContext(root)),
    isExpo: false,
    targets: hostedUnsupported ? ['simulator'] : ['simulator', 'hosted'],
    ...(hostedUnsupported ? { hostedUnsupported } : {}),
    ...(devServer && !hostedUnsupported ? { debugHostedUnsupported: DEBUG_HOSTED_UNSUPPORTED } : {}),
    ...(source.offloads ? { offloads: true } : {}),
    eas: false,
    runtimeKind: () => 'process',
    bundleId: () => ios.bundleId(root),
    schemeProblem: (scheme, configuration) => schemeProblem(ios, scheme, configuration),
    runtime: ({ configuration, prepareMetro }) =>
      devServer && !isReleaseConfiguration(configuration)
        ? devServerRuntime(root, prepareMetro, launch)
        : iosProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } }), 'process', launch.arguments),
    artifact: (context) => pluginRecipe(root, source, context, scope),
  };
}
