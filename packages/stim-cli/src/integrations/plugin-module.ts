import { nearestCargoDir } from '../engine/cargo-config.ts';
import { missingSccacheFinding } from '../engine/sccache.ts';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { StimContext } from '@stim-cli/core';
import {
  isJsonObject,
  isRepositoryFolder,
  parsePluginPackageEntry,
  pluginInstallProblem,
  pluginInstalls,
  pluginPackageDir,
  readPluginInstallRecord,
} from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
import type { Finding } from '../diagnostics/doctor.ts';
import { unresolvedCleanup } from '../engine/acquire-artifact.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { operationState } from '../engine/operation-state.ts';
import { fenceDeclaredSpawns } from '../engine/spawn-claims.ts';
import { getExecutor } from '../exec.ts';
import { startKitWorker, type KitWorker } from '../kit-host.ts';
import { TOP_LEVEL_DOCTOR } from '../plugin-builtins.ts';
import { reportTimeRemainingMs } from '../report-runtime.ts';
import { withIosOperationScope, type IosOperationScope } from './ios-operation-scope.ts';
import { pluginOffloadPlan, pluginOffloadTarget } from './plugin-ios.ts';
import { builtInProjectFolder } from './project-folder.ts';
import type { OutputClean, OutputUse, ProjectOutputMembers, ProjectOutputs } from './project-outputs.ts';
import { moduleIosProblem } from './project-registry.ts';
import {
  containedModule,
  holdsMarkers,
  readProjectPlugin,
  type ProjectPluginHost,
  type ProjectPluginLinkedOutputs,
  type ProjectPluginManifest,
} from '../project-plugin.ts';
import { freshProjectPlugins, isStimInstalled, pluginProjectAt, type ProjectPluginEntry } from './plugin-projects.ts';
import { bundledProjectIds } from './projects.ts';
import type { IosPlugin, IosPluginOffload, IosPluginSource } from './plugin-ios.ts';
import type { AndroidPlugin, AndroidPluginSource } from './plugin-android.ts';
import type { ProjectDoctor } from './project-doctor.ts';

const LOAD_TIMEOUT_MS = 30_000;
const OUTPUT_CLEAN_CALL_TIMEOUT_MS = 240_000;
const REPORT_RESERVE_MS = 20_000;

/** `ms`, or the time left before `deadline` when that is shorter. */
const until = (deadline: number, ms: number) => Math.ceil(Math.min(ms, deadline - performance.now()));
// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the module and its host children never see the setup ticket
const MODULE_OMITTED_ENV = ['STIM_ACCESS_TICKET'];

function moduleEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of MODULE_OMITTED_ENV) delete copy[name];
  return copy;
}

type PluginMatch = Pick<ProjectPluginEntry, 'reference' | 'dir' | 'package' | 'source' | 'install'> & {
  project: ProjectPluginManifest;
};

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]?.trim() || 'unknown error';
}

type FailureKind = 'manifest' | 'module' | { member: string };

/** The platform target whose members a project worker serves. */
type ModuleTarget = 'ios' | 'android';

/** The name a plugin author knows the worker member `member` of `target` by. */
const memberName = (member: string, target: ModuleTarget = 'ios') =>
  member === TOP_LEVEL_DOCTOR ? 'doctor' : `${target}.${member}`;

/** What to do about a plugin Stim installed that fails: update or remove it, since its files are not the user's to fix. */
const installedRemedy = (plugin: PluginMatch): string =>
  plugin.source === 'npm'
    ? `Update the plugin with stim plugin update ${plugin.package}, or remove it with stim plugin remove ${plugin.package}.`
    : 'Update Stim with stim engine update, or remove the plugin from the machine setting plugins.';

function failure(
  plugin: PluginMatch,
  root: string,
  why: string,
  kind: FailureKind = 'manifest',
  target: ModuleTarget = 'ios',
): Error {
  return Object.assign(
    new Error(`The plugin ${plugin.package} cannot serve the ${plugin.project.name} project at ${root}: ${why}.`),
    {
      code: 'STIM_NO_PROJECT',
      projectPluginFailure: true,
      remedy: isStimInstalled(plugin)
        ? installedRemedy(plugin)
        : typeof kind === 'object'
          ? `Fix ${memberName(kind.member, target)}() in the plugin at ${plugin.dir}, then retry.`
          : kind === 'module'
            ? `Fix ${plugin.project.module ?? 'the module'} in the plugin at ${plugin.dir}, then run stim doctor --platform ${target} in ${root} to check that it loads.`
            : `Fix the plugin at ${plugin.dir} (stim plugin test ${plugin.dir} checks its package.json), then retry.`,
    },
  );
}

/**
 * The host's `exec` under `context`: for an iOS operation (`declared`), whose children join its ownership claims, or for an
 * output member call outside any operation.
 */
function execHost(root: string, context: StimContext, signal: AbortSignal, declared: boolean) {
  function execWindow() {
    const controller = new AbortController();
    const childSignal = AbortSignal.any([signal, controller.signal]);
    const pending = new Set<Promise<unknown>>();
    let fence: ReturnType<typeof fenceDeclaredSpawns> | undefined;
    let closing: Promise<void> | undefined;
    return {
      start(args: Parameters<ProjectPluginHost['exec']>) {
        const child = run(
          childSignal,
          () => {
            if (declared && operationState(context).declaring.size) fence ??= fenceDeclaredSpawns(context);
          },
          ...args,
        );
        pending.add(child);
        void child.then(
          () => pending.delete(child),
          (error: unknown) => {
            if (unresolvedCleanup(error)) cleanupFailure ??= error;
            pending.delete(child);
          },
        );
        return child;
      },
      close() {
        controller.abort();
        return (closing ??= (async () => {
          await Promise.allSettled(pending);
          try {
            await fence?.finish(cleanupFailure);
          } catch (error) {
            cleanupFailure = error;
          }
        })());
      },
    };
  }

  let window: ReturnType<typeof execWindow> | undefined;
  let cleanupFailure: unknown;
  let closed = false;
  let tail = Promise.resolve();
  const checkCleanup = () => {
    if (cleanupFailure) throw cleanupFailure;
  };

  const run = async (
    childSignal: AbortSignal,
    protect: () => void,
    ...[file, args, options]: Parameters<ProjectPluginHost['exec']>
  ): ReturnType<ProjectPluginHost['exec']> => {
    childSignal.throwIfAborted();
    if (!isString(file) || !Array.isArray(args) || !args.every(isString))
      throw new TypeError('host.exec needs a program and an array of string arguments');
    const timeoutMs = options?.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new TypeError(`host.exec needs timeoutMs, a positive number of milliseconds, not ${describe(timeoutMs)}`);
    const env = options?.env ?? {};
    if (!isEnv(env)) throw new TypeError('host.exec needs an environment of string values');
    let stderr = '';
    const childEnv = Object.fromEntries(
      Object.entries({ ...context.env, ...env }).filter((pair): pair is [string, string] => pair[1] !== undefined),
    );
    protect();
    try {
      const stdout = await getExecutor().runFileAsync(file, [...args], {
        timeoutMs,
        signal: childSignal,
        ...(declared ? { context, declareFor: context } : {}),
        cleanupOnExit: true,
        cwd: root,
        env: childEnv,
        omitEnv: MODULE_OMITTED_ENV,
        untrimmed: true,
        onStderr: (captured) => {
          stderr = captured;
        },
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : undefined;
      if (
        childSignal.aborted ||
        !(error instanceof Error) ||
        !('status' in error) ||
        code === 'ETIMEDOUT' ||
        code === 'ENOBUFS'
      )
        throw error;
      return {
        code: typeof error.status === 'number' ? error.status : null,
        stdout: String(Reflect.get(error, 'stdout') ?? ''),
        stderr: String(Reflect.get(error, 'stderr') ?? ''),
      };
    }
  };
  return {
    exec(...args: Parameters<ProjectPluginHost['exec']>) {
      if (closed || !window) throw new Error('host.exec requires an active project plugin call');
      return window.start(args);
    },
    invoke<T>(call: () => Promise<T>): Promise<T> {
      const result = tail.then(async () => {
        checkCleanup();
        const active = execWindow();
        window = active;
        try {
          return await call();
        } finally {
          await active.close();
          window = undefined;
          checkCleanup();
        }
      });
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async dispose() {
      closed = true;
      await window?.close();
    },
    checkCleanup,
  };
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isProblem = (value: unknown): value is { message: string; remedy: string } =>
  isJsonObject(value) && isString(value.message) && isString(value.remedy);
const isEnv = (value: unknown): value is NodeJS.ProcessEnv =>
  isJsonObject(value) && Object.values(value).every((each) => each === undefined || isString(each));

function describe(value: unknown): string {
  try {
    return (JSON.stringify(value) ?? String(value)).slice(0, 120);
  } catch {
    return typeof value;
  }
}

type MemberCall = <T>(
  member: string,
  args: unknown[],
  valid: (value: unknown) => value is T,
  fallback?: () => T,
) => Promise<T>;

/** A member whose failure costs only its answer: it runs in a worker of its own, which its limit ends. */
const SOFT_MEMBERS = new Set(['cache']);

function memberCall(
  worker: KitWorker,
  fail: (why: string, kind: FailureKind) => Error,
  invoke: ReturnType<typeof execHost>['invoke'],
  target: ModuleTarget = 'ios',
): MemberCall {
  return async (member, args, valid, fallback) => {
    if (fallback && !worker.members.includes(member)) return fallback();
    const name = memberName(member, target);
    const failed = (why: string) =>
      SOFT_MEMBERS.has(member) ? new Error(`its ${name}() ${why}`) : fail(`its ${name}() ${why}`, { member });
    const value = await invoke(async () => {
      try {
        return await worker.call(member, ...args);
      } catch (error) {
        throw failed(`failed: ${reason(error)}`);
      }
    });
    if (!valid(value)) throw failed(`returned ${describe(value)}, which is not what it declares`);
    return value;
  };
}

const FINDING_CODE = /^[a-z][a-z0-9-]{0,63}$/;

const isFindings = (value: unknown): value is Finding[] =>
  Array.isArray(value) &&
  Array.from(value).every(
    (finding) =>
      isJsonObject(finding) &&
      (finding.code === undefined || (isString(finding.code) && FINDING_CODE.test(finding.code))) &&
      (finding.level === 'note' || finding.level === 'cost') &&
      isString(finding.title) &&
      isString(finding.detail) &&
      (finding.fix === null || isString(finding.fix)),
  );

function pluginFindings(findings: readonly Finding[], keepsCodes: boolean): Finding[] {
  return findings.map(({ code, level, title, detail, fix }) => {
    const finding: Finding = { level, title, detail, fix };
    // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- only a finding of a plugin Stim installed keeps its code
    if (keepsCodes && code !== undefined) finding.code = code;
    return finding;
  });
}

function doctorFailure(error: unknown): Finding {
  return { level: 'cost', title: 'A project plugin failed its doctor check', detail: reason(error), fix: null };
}

function outOfTime(plugin: PluginMatch): Finding {
  return {
    level: 'cost',
    title: 'A project plugin failed its doctor check',
    detail: `The report had too little time left to run the doctor of the plugin ${plugin.package}.`,
    fix: 'Run stim doctor in a terminal to get its checks.',
  };
}

async function doctorFindings(call: MemberCall, member: string, keepsCodes: boolean): Promise<Finding[]> {
  try {
    return pluginFindings(await call(member, [], isFindings, () => []), keepsCodes);
  } catch (error) {
    return [doctorFailure(error)];
  }
}

function checkedIos(
  keepsCodes: boolean,
  cacheIneligible: string,
  isolated: MemberCall | null,
  call: MemberCall,
  fail: (why: string, kind: FailureKind) => Error,
): IosPlugin {
  return {
    cacheIneligible,
    ...(isolated
      ? { cache: (input) => isolated('cache', [{ ...input, env: moduleEnv(input.env) }], isJsonObject) }
      : {}),
    configurationProblem: (scheme, configuration) =>
      call(
        'configurationProblem',
        [scheme, configuration],
        (value) => value === null || isProblem(value),
        () => null,
      ),
    bundleId: (root) =>
      call(
        'bundleId',
        [root],
        (value) => value === null || isString(value),
        () => null,
      ),
    simulator: (root) =>
      call(
        'simulator',
        [root],
        (value): value is Awaited<ReturnType<IosPlugin['simulator']>> =>
          value === null || (isJsonObject(value) && isString(value.reason) && isProblem(value.buildOnly)),
        () => null,
      ),
    incremental: (root, configuration, env) =>
      call(
        'incremental',
        [root, configuration, moduleEnv(env)],
        (value) => value === undefined || typeof value === 'boolean',
        () => undefined,
      ),
    build: async (input) => {
      const built = await call(
        'build',
        [{ ...input, env: moduleEnv(input.env) }],
        (value): value is Awaited<ReturnType<IosPlugin['build']>> =>
          isJsonObject(value) &&
          Array.isArray(value.argv) &&
          value.argv.length > 0 &&
          value.argv.every(isString) &&
          isEnv(value.env),
      );
      if (!isAbsolute(built.argv[0]))
        throw fail(`its ios.build() returned the program ${JSON.stringify(built.argv[0])}, not an absolute path`, {
          member: 'build',
        });
      return built;
    },
    result: (run) =>
      call(
        'result',
        [run],
        (value): value is Awaited<ReturnType<IosPlugin['result']>> =>
          isJsonObject(value) &&
          (value.app === null || isString(value.app)) &&
          Array.isArray(value.diagnostics) &&
          value.diagnostics.every(isString),
      ),
    doctor: () => doctorFindings(call, 'doctor', keepsCodes),
  };
}

function checkedAndroid(
  keepsCodes: boolean,
  isolated: MemberCall | null,
  call: MemberCall,
  fail: (why: string, kind: FailureKind) => Error,
): AndroidPlugin {
  return {
    ...(isolated
      ? { cache: (input) => isolated('cache', [{ ...input, env: moduleEnv(input.env) }], isJsonObject) }
      : {}),
    variantProblem: (variant) =>
      call(
        'variantProblem',
        [variant],
        (value) => value === null || isProblem(value),
        () => null,
      ),
    build: async (input) => {
      const built = await call(
        'build',
        [{ ...input, env: moduleEnv(input.env) }],
        (value): value is Awaited<ReturnType<AndroidPlugin['build']>> =>
          isJsonObject(value) &&
          Array.isArray(value.argv) &&
          value.argv.length > 0 &&
          value.argv.every(isString) &&
          isEnv(value.env),
      );
      if (!isAbsolute(built.argv[0]))
        throw fail(`its android.build() returned the program ${JSON.stringify(built.argv[0])}, not an absolute path`, {
          member: 'build',
        });
      return built;
    },
    result: (run) =>
      call(
        'result',
        [run],
        (value): value is Awaited<ReturnType<AndroidPlugin['result']>> =>
          isJsonObject(value) &&
          (value.apk === null || isString(value.apk)) &&
          Array.isArray(value.diagnostics) &&
          value.diagnostics.every(isString),
      ),
    doctor: () => doctorFindings(call, 'doctor', keepsCodes),
  };
}

function localOnly(unsupported: string): IosPluginOffload {
  return {
    plan: () => ({ unsupported }),
    pins: () => null,
    payload: () => null,
    malformed: {
      offer: 'This Stim offloads no plugin build.',
      start: 'This Stim offloads no plugin build.',
    },
    tools: () => [],
    source: () => null,
    dependencies: () => null,
    project: () => null,
    env: ({ env }) => env,
  };
}

const isPlan = (value: unknown): value is Awaited<ReturnType<IosPluginOffload['plan']>> =>
  isJsonObject(value) &&
  (isString(value.unsupported) ||
    (isJsonObject(value.pins) &&
      isJsonObject(value.payload) &&
      isJsonObject(value.checkout) &&
      isString(value.checkout.name) &&
      (value.checkout.sibling === null || isString(value.checkout.sibling))));
const isToolProblems = (value: unknown): value is { reason: string; commands: string[] }[] =>
  Array.isArray(value) &&
  value.every(
    (each) =>
      isJsonObject(each) && isString(each.reason) && Array.isArray(each.commands) && each.commands.every(isString),
  );
const COMMIT = /^[0-9a-f]{40}$/;

/** The `offload` member of a module, as the host calls it with the operation's environment and checks its answers. */
function moduleOffload(name: string, call: MemberCall): IosPluginOffload {
  return {
    plan: (root, env) => call('offload.plan', [root, moduleEnv(env)], isPlan),
    pins: (value) => (isJsonObject(value) ? value : null),
    payload: (value) => (isJsonObject(value) ? value : null),
    malformed: {
      offer: `A ${name} offer needs the pins its plugin plans.`,
      start: `A ${name} build needs an iOS request with the pins, payload and checkout its plugin plans.`,
    },
    check: (pins, payload) =>
      call('offload.check', [pins, payload], (value): value is string | null => value === null || isString(value)),
    tools: (pins, env) => call('offload.tools', [pins, moduleEnv(env)], isToolProblems, () => []),
    source: (pins) =>
      call(
        'offload.source',
        [pins],
        (value): value is { dir: string; commit: string } =>
          isJsonObject(value) &&
          isString(value.dir) &&
          isAbsolute(value.dir) &&
          isString(value.commit) &&
          COMMIT.test(value.commit),
        () => null,
      ),
    dependencies: (pins) =>
      call(
        'offload.dependencies',
        [pins],
        (value): value is { bun?: string } | null =>
          value === null ||
          (isJsonObject(value) && (value.bun === undefined || (isString(value.bun) && isAbsolute(value.bun)))),
        () => null,
      ),
    project: (root, payload) =>
      call(
        'offload.project',
        [root, payload],
        (value): value is { code: string; message: string } | null =>
          value === null ||
          (isJsonObject(value) &&
            (value.code === 'bad-project' || value.code === 'bad-request') &&
            isString(value.message)),
        () => null,
      ),
    env: (input) => call('offload.env', [{ ...input, env: moduleEnv(input.env) }], isEnv, () => input.env),
  };
}

/** A module's iOS source, with its top-level `doctor` called in the same worker, and whether that worker has ended. */
type ModuleIosSource = IosPluginSource & { topLevelDoctor(): Promise<Finding[]>; ended(): boolean };

/** A module's Android source, with its top-level `doctor` called in the same worker, and whether that worker has ended. */
type ModuleAndroidSource = AndroidPluginSource & { topLevelDoctor(): Promise<Finding[]>; ended(): boolean };

interface Opened {
  dir: string;
  module: string;
  version: string;
  name: string;
  integrity: string | null;
}

/** Starts the module of `plugin` for `target` in a worker that `scope` ends, with its members checked by `call`. */
async function openProjectWorker(
  plugin: PluginMatch,
  root: string,
  scope: IosOperationScope,
  fail: (why: string, kind?: FailureKind) => Error,
  select: () => Opened,
  deadline: number,
  target: ModuleTarget,
): Promise<Opened & { worker: KitWorker; call: MemberCall }> {
  const { context } = scope;
  const runSignal = runCancellationSignal(context);
  const signal = runSignal ? AbortSignal.any([context.signal, runSignal]) : context.signal;
  const { exec, invoke, dispose, checkCleanup } = execHost(root, context, signal, true);
  let started: ReturnType<typeof startKitWorker> | undefined;
  const opening = invoke(async () => {
    const opened = select();
    const found = containedModule(opened.dir, opened.module);
    if ('error' in found) throw fail(found.error);

    started = startKitWorker({
      href: pathToFileURL(found.file).href,
      factory: 'createProjectPlugin',
      env: moduleEnv(context.env),
      project: {
        id: plugin.project.id,
        root,
        signal,
        memberTimeoutMs: () => until(deadline, LOAD_TIMEOUT_MS),
        ...(target === 'android' ? { target } : {}),
      },
      host: { exec },
      disposeHost: dispose,
      timeoutMs: until(deadline, LOAD_TIMEOUT_MS),
    });
    return { ...opened, worker: await started };
  });
  scope.own(async () => {
    const worker = await started;
    if (worker && !('unavailable' in worker)) await worker.terminate();
    checkCleanup();
  });
  const { worker, ...opened } = await opening;
  if ('unavailable' in worker) throw fail(worker.unavailable, 'module');
  if (!worker.project)
    throw fail(`the worker returned no ${target === 'ios' ? 'iOS' : 'Android'} project metadata`, 'module');
  return { ...opened, worker, call: memberCall(worker, fail, invoke, target) };
}

/** `call` for a soft member, in a new worker that ends with the call, so a call that never returns holds no other. */
function isolatedCall(open: () => ReturnType<typeof openProjectWorker>): MemberCall {
  return async (member, args, valid) => {
    const { worker, call } = await open();
    try {
      return await call(member, args, valid);
    } finally {
      await worker.terminate();
    }
  };
}

async function openPluginIos(
  plugin: PluginMatch,
  root: string,
  scope: IosOperationScope,
  fail: (why: string, kind?: FailureKind) => Error,
  select: () => Opened,
  deadline = Infinity,
): Promise<ModuleIosSource> {
  const open = () => openProjectWorker(plugin, root, scope, fail, select, deadline, 'ios');
  const { worker, call, module, version, name, integrity } = await open();
  const keepsCodes = isStimInstalled(plugin);
  return {
    id: plugin.project.id,
    name,
    package: plugin.package,
    version,
    ...(integrity === null ? {} : { integrity }),
    buildTool: worker.project?.buildTool ?? module,
    ...(worker.project?.compilerCache ? { compilerCache: worker.project.compilerCache } : {}),
    ios: checkedIos(
      keepsCodes,
      worker.project?.cacheIneligible ??
        `the plugin ${plugin.package} builds this ${name} project with its own module, on this machine and with no cache`,
      worker.members.includes('cache') ? isolatedCall(open) : null,
      call,
      fail,
    ),
    // @ref LLP 0009#plugin-builds -- a build machine builds its owner's install of the client's version, never a directory
    ...(!worker.members.includes('offload.plan')
      ? { offload: localOnly('a plugin build does not run on a build machine') }
      : !isStimInstalled(plugin)
        ? { offload: localOnly('a build machine never builds a plugin loaded from a directory') }
        : { offload: moduleOffload(name, call), offloads: true as const }),
    topLevelDoctor: () => doctorFindings(call, TOP_LEVEL_DOCTOR, keepsCodes),
    ended: () => worker.ended,
  };
}

/** Whether `current`, a fresh read, is the plugin `plugin` with the same module. */
function samePlugin(current: PluginMatch, plugin: PluginMatch): boolean {
  return (
    current.reference === plugin.reference &&
    current.dir === plugin.dir &&
    current.package === plugin.package &&
    current.project.id === plugin.project.id &&
    current.project.module === plugin.project.module
  );
}

/**
 * Whether a fresh read of the plugins and the markers at `root` still selects `plugin`, with its module, for one of
 * `operations`.
 */
function selectedForTopLevel(plugin: PluginMatch, root: string, operations: readonly ('android' | 'macos')[]): boolean {
  const current = pluginProjectAt(root, bundledProjectIds(), { fresh: true });
  return (
    current !== null &&
    samePlugin(current, plugin) &&
    operations.some((operation) => current.project.targets?.[operation] !== undefined)
  );
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds
export async function loadPluginIos(
  plugin: PluginMatch,
  root: string,
  scope?: IosOperationScope,
  lexicalStart: string = root,
  deadline: number = Infinity,
): Promise<ModuleIosSource> {
  const fail = (why: string, kind?: FailureKind) => failure(plugin, root, why, kind);
  if (!scope) throw fail('an iOS operation is required to run its module');

  return openPluginIos(
    plugin,
    root,
    scope,
    fail,
    () => {
      const problem = moduleIosProblem(root, plugin.package, lexicalStart);
      if (problem)
        throw Object.assign(new Error(problem.message), {
          code: 'STIM_NO_PROJECT',
          projectPluginFailure: true,
          remedy: problem.remedy,
        });

      const current = pluginProjectAt(root, bundledProjectIds(), { fresh: true, target: 'ios' });
      const module = current?.project.module;
      if (!current || module === undefined || !samePlugin(current, plugin))
        throw fail('the iOS project selection changed; select the project again');
      return {
        dir: current.dir,
        module,
        version: current.version,
        name: current.project.name,
        integrity: current.install?.record.integrity ?? null,
      };
    },
    deadline,
  );
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a module-built Android target loads like iOS, outside built-in project folders
export async function loadPluginAndroid(
  plugin: PluginMatch,
  root: string,
  scope?: IosOperationScope,
  lexicalStart: string = root,
  deadline: number = Infinity,
): Promise<ModuleAndroidSource> {
  const fail = (why: string, kind?: FailureKind) => failure(plugin, root, why, kind, 'android');
  if (!scope) throw fail('an Android operation is required to run its module');
  const select = () => {
    const problem = moduleIosProblem(root, plugin.package, lexicalStart, 'Android');
    if (problem)
      throw Object.assign(new Error(problem.message), {
        code: 'STIM_NO_PROJECT',
        projectPluginFailure: true,
        remedy: problem.remedy,
      });
    const current = pluginProjectAt(root, bundledProjectIds(), { fresh: true, target: 'android' });
    const path = current?.project.module;
    if (!current || path === undefined || current.project.targets?.android?.build || !samePlugin(current, plugin))
      throw fail('the Android project selection changed; select the project again');
    return {
      dir: current.dir,
      module: path,
      version: current.version,
      name: current.project.name,
      integrity: current.install?.record.integrity ?? null,
    };
  };
  const open = () => openProjectWorker(plugin, root, scope, fail, select, deadline, 'android');
  const { worker, call, module, version, name, integrity } = await open();
  const keepsCodes = isStimInstalled(plugin);
  return {
    id: plugin.project.id,
    name,
    package: plugin.package,
    version,
    ...(integrity === null ? {} : { integrity }),
    buildTool: worker.project?.buildTool ?? module,
    android: checkedAndroid(keepsCodes, worker.members.includes('cache') ? isolatedCall(open) : null, call, fail),
    topLevelDoctor: () => doctorFindings(call, TOP_LEVEL_DOCTOR, keepsCodes),
    ended: () => worker.ended,
  };
}

type JobPlugin = PluginMatch & { version: string };

type Unsupported = { code: 'unsupported-provider'; message: string };

/** How a request names its plugin, as the wire carries it before any check. */
type NamedPlugin = { id?: unknown; package?: unknown; version?: unknown; integrity?: unknown };

/** What a build machine lacks of a plugin a request names, as an offer reports it. */
export type PluginLack = { reason: string; commands: string[]; fix: string };

/** What a build machine has of the plugin a request names: the plugin, or what it lacks with the commands that add it. */
export type JobPluginLookup = { plugin: JobPlugin } | { missing: PluginLack } | Unsupported;

/** A lack as one sentence about this machine, for a refusal its owner acts on. */
export const pluginLackText = (lack: PluginLack): string =>
  `This machine ${lack.reason}; its owner should ${lack.fix}: ${lack.commands.join(' && ')}.`;

const unsupported = (message: string): Unsupported => ({ code: 'unsupported-provider', message });

/** A plugin `entry` that builds the iOS project type `id`, with its module, as a job loads it. */
function jobIosPlugin(entry: ProjectPluginEntry, id: unknown): JobPlugin | null {
  const { project, ...rest } = entry;
  return project && project.id === id && !entry.problem && project.targets?.ios && project.module
    ? { ...rest, project }
    : null;
}

/** The package and version a request names for an install, when they read as `stim plugin add` writes them. */
function namedInstall(named: NamedPlugin): { package: string; version: string; integrity: string } | null {
  const { package: pkg, version, integrity } = named;
  if (typeof pkg !== 'string' || typeof version !== 'string' || typeof integrity !== 'string') return null;
  const parsed = parsePluginPackageEntry(`${pkg}@${version}`);
  return parsed?.package === pkg && parsed.version === version ? { package: pkg, version, integrity } : null;
}

// @ref LLP 0009#plugin-builds -- the job finds the owner's install by package, version and integrity among its own plugins
/**
 * What the build machine has of the plugin a request names: the install of the same package, version and integrity
 * that its own `plugins` setting turns on. A machine without it lacks the plugin, and the command that adds it is its
 * owner's to run.
 */
export function jobPlugin(named: NamedPlugin): JobPluginLookup {
  const wanted = namedInstall(named);
  if (!wanted) return unsupported('A plugin build names an install by its npm package, exact version and integrity.');
  const { package: pkg, version, integrity } = wanted;
  const add = [`stim plugin add ${pkg}@${version}`];
  const all = freshProjectPlugins(bundledProjectIds());
  const same = all.find(
    (entry) => entry.source === 'npm' && entry.package === pkg && entry.install?.version === version,
  );
  if (same && !same.problem && same.install?.record.integrity === integrity) {
    const plugin = jobIosPlugin(same, named.id);
    return plugin
      ? { plugin }
      : unsupported(`The plugin ${pkg}@${version} installed here builds no iOS project ${String(named.id)}.`);
  }
  // @ref LLP 0009#plugin-builds -- another integrity keeps the install and points at the npm registry
  const stored = pluginInstalls().find((install) => install.package === pkg && install.version === version);
  if (stored && !pluginInstallProblem(stored) && stored.record.integrity !== integrity)
    return {
      missing: {
        reason: `has ${pkg} ${version} with another lockfile integrity than the client's`,
        fix: `check that the npm registry it installs from is the client's, which serves ${pkg} ${version} with ${integrity}`,
        commands: [`npm view ${pkg}@${version} dist.integrity`],
      },
    };
  // @ref LLP 0009#plugin-builds -- an entry serving the project id blocks the add, so it goes first
  const claimant = all.find(
    (entry) =>
      entry.project?.id === named.id && !entry.problem && !(entry.source !== 'directory' && entry.package === pkg),
  );
  if (claimant)
    return {
      missing:
        claimant.source === 'directory'
          ? {
              reason: `has a plugin directory in plugins that serves the ${String(named.id)} project`,
              fix: `take the directory serving the ${String(named.id)} project out of plugins (stim plugin list names it), then add ${pkg} ${version}`,
              commands: add,
            }
          : {
              reason: `has ${claimant.reference} in plugins, which serves the ${String(named.id)} project`,
              fix: `remove ${claimant.reference}, then add ${pkg} ${version}`,
              commands: [`stim plugin remove ${claimant.reference}`, ...add],
            },
    };
  const other = same ? null : all.find((entry) => entry.source === 'npm' && entry.package === pkg && entry.install);
  return {
    missing: {
      reason: same
        ? `has no usable install of ${pkg} ${version}`
        : other?.install
          ? `has ${pkg} ${other.install.version}, not ${version}`
          : `has no plugin ${pkg} ${version}`,
      fix: `add ${pkg} ${version}`,
      commands: add,
    },
  };
}

/**
 * The plugin a build child loads: the install in `dir`, the folder the job host found among its machine's installs.
 * The child's own Stim home holds no installs, so it never looks one up.
 */
export function workerJobPlugin(named: NamedPlugin, dir: string | undefined): { plugin: JobPlugin } | Unsupported {
  const wanted = namedInstall(named);
  const record = dir === undefined ? null : readPluginInstallRecord(dir);
  const install = record && dir ? { package: record.package, version: record.version, dir, record } : null;
  if (
    !wanted ||
    !install ||
    install.package !== wanted.package ||
    install.version !== wanted.version ||
    install.record.integrity !== wanted.integrity ||
    pluginInstallProblem(install)
  )
    return unsupported(
      wanted
        ? pluginLackText({
            reason: `has no usable install of ${wanted.package} ${wanted.version} for this build`,
            fix: `add ${wanted.package} ${wanted.version}`,
            commands: [`stim plugin add ${wanted.package}@${wanted.version}`],
          })
        : 'A plugin build names an install by its npm package, exact version and integrity.',
    );
  const read = readProjectPlugin(pluginPackageDir(install.dir, install.package), bundledProjectIds());
  const plugin = jobIosPlugin(
    {
      reference: `${install.package}@${install.version}`,
      dir: pluginPackageDir(install.dir, install.package),
      package: read.package,
      version: read.version,
      kinds: read.kinds,
      project: read.project,
      problem: read.checks.find((check) => check.error !== null)?.error ?? null,
      source: 'npm',
      install,
    },
    named.id,
  );
  return plugin
    ? { plugin }
    : unsupported(
        `The plugin ${install.package}@${install.version} installed here builds no iOS project ${String(named.id)}.`,
      );
}

/**
 * Loads, in a build machine's job, the module of `plugin`, the plugin a request names. `project` is the synced
 * project the build runs in, which must hold the plugin's markers outside any built-in project folder; without it the
 * module runs in `root`, an empty folder of the machine's, to check a request and the toolchain.
 */
export async function loadJobPluginIos(
  plugin: JobPlugin,
  root: string,
  scope: IosOperationScope,
  { project }: { project: boolean },
): Promise<IosPluginSource | { code: 'provider-mismatch'; message: string }> {
  if (project) {
    const problem = holdsMarkers(root, plugin.project)
      ? moduleIosProblem(root, plugin.package)
      : { message: `The transferred project does not hold every marker of the ${plugin.project.name} plugin.` };
    if (problem) return { code: 'provider-mismatch', message: problem.message };
  }
  const fail = (why: string, kind?: FailureKind) => failure(plugin, root, why, kind);
  const { dir, version } = plugin;
  const module = plugin.project.module ?? '';
  const integrity = plugin.install?.record.integrity ?? null;
  return openPluginIos(plugin, root, scope, fail, () => ({
    dir,
    module,
    version,
    name: plugin.project.name,
    integrity,
  }));
}

function failureFinding(title: string, error: unknown): Finding {
  const remedy = error instanceof Error && 'remedy' in error && isString(error.remedy) ? error.remedy : null;
  return { level: 'cost', title, detail: reason(error), fix: remedy };
}

function pluginIosDoctorFor(
  plugin: PluginMatch,
  root: string,
  lexicalStart: string,
): Pick<ProjectDoctor, 'offloadTargets'> & {
  inspect(context: Parameters<ProjectDoctor['inspect']>[0], deadline: number): Promise<Finding[]>;
  ranTopLevel(): boolean;
} {
  let planned: { source: IosPluginSource; plan: Parameters<typeof pluginOffloadTarget>[2] } | null = null;
  let topLevelRan = false;
  return {
    ranTopLevel: () => topLevelRan,
    async inspect(context, deadline) {
      topLevelRan = false;
      if (context.options.platform === 'android') return [];
      return withIosOperationScope(context.options.operation ?? processContext(root), async (scope) => {
        const findings: Finding[] = [];
        const late = () => performance.now() >= deadline && findings.push(outOfTime(plugin)) > 0;
        try {
          if (late()) return findings;
          let source = await loadPluginIos(plugin, root, scope, lexicalStart, deadline);
          topLevelRan = true;
          findings.push(...(await source.topLevelDoctor()));
          if (late()) return findings;
          // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a top-level doctor that ends the worker leaves the iOS checks to a new one
          if (source.ended()) source = await loadPluginIos(plugin, root, scope, lexicalStart, deadline);
          findings.push(...(await source.ios.doctor()));
          const { operation, remoteEnv } = context.options;
          if (
            source.compilerCache === 'sccache' &&
            !nearestCargoDir(operation?.cwd ?? root) &&
            !nearestCargoDir(root)
          ) {
            const missing = missingSccacheFinding(root, operation?.env ?? remoteEnv ?? scope.context.env);
            if (missing) findings.push(missing);
          }
          if (late()) return findings;
          try {
            const plan = await pluginOffloadPlan(source, root, operation?.env ?? remoteEnv ?? {});
            if (!('unsupported' in plan)) planned = { source, plan };
          } catch (error) {
            findings.push(failureFinding(`The plugin ${plugin.package} cannot plan a build machine build`, error));
          }
        } catch (error) {
          findings.push(failureFinding(`The plugin ${plugin.package} cannot load`, error));
        }
        return findings;
      });
    },
    // @ref LLP 0009#plugin-builds -- doctor asks build machines with the plan its inspection made
    offloadTargets: ({ options: { platform } }) => {
      const found = planned;
      return found && (!platform || platform === 'ios')
        ? async () => [await pluginOffloadTarget(root, found.source, found.plan)]
        : null;
    },
  };
}

/**
 * The Android doctor of `plugin`, whose module builds Android: `android.doctor` in its Android worker, after the
 * top-level `doctor` when `withTopLevel`, with a new worker for `android.doctor` when the top-level call ended the first.
 */
async function pluginAndroidDoctor(
  plugin: PluginMatch,
  root: string,
  lexicalStart: string,
  context: Parameters<ProjectDoctor['inspect']>[0],
  deadline: number,
  withTopLevel: boolean,
): Promise<Finding[]> {
  return withIosOperationScope(context.options.operation ?? processContext(root), async (scope) => {
    const findings: Finding[] = [];
    const late = () => performance.now() >= deadline && findings.push(outOfTime(plugin)) > 0;
    try {
      if (late()) return findings;
      let source = await loadPluginAndroid(plugin, root, scope, lexicalStart, deadline);
      if (withTopLevel) {
        findings.push(...(await source.topLevelDoctor()));
        if (late()) return findings;
        if (source.ended()) source = await loadPluginAndroid(plugin, root, scope, lexicalStart, deadline);
      }
      findings.push(...(await source.android.doctor()));
    } catch (error) {
      findings.push(failureFinding(`The plugin ${plugin.package} cannot load`, error));
    }
    return findings;
  });
}

/** The findings of `plugin`'s top-level `doctor`, in a fresh worker; none in a built-in project folder or without the member. */
async function topLevelFindings(
  plugin: PluginMatch,
  operations: readonly ('android' | 'macos')[],
  root: string,
  lexicalStart: string,
  operation: StimContext | undefined,
  deadline: number,
): Promise<Finding[]> {
  // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- doctor rereads the selection right before it loads a module
  if (!selectedForTopLevel(plugin, root, operations))
    return [
      failureFinding(
        `The plugin ${plugin.package} cannot load`,
        failure(plugin, root, 'the project selection changed; select the project again'),
      ),
    ];
  if (performance.now() >= deadline) return [outOfTime(plugin)];
  const answer = await callModuleMember(plugin, root, 'doctor', [], isFindings, {
    signal: operation?.signal,
    callMs: LOAD_TIMEOUT_MS,
    from: lexicalStart,
    operation,
    deadline,
  });
  if ('value' in answer) return pluginFindings(answer.value, isStimInstalled(plugin));
  if ('missing' in answer) return [];
  if ('failed' in answer) return [doctorFailure(answer.failed)];
  if (answer.builtIn) return [];
  return [
    {
      level: 'cost',
      title: `The plugin ${plugin.package} cannot load`,
      detail: answer.unloaded,
      fix: isStimInstalled(plugin)
        ? installedRemedy(plugin)
        : `Fix ${plugin.project.module ?? 'the module'} in the plugin at ${plugin.dir}, then run stim doctor in ${root} to check that it loads.`,
    },
  ];
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- doctor loads a module only for the plugins serving the operations it checks
/**
 * The doctor of a plugin project at `root`: `ios`, the plugin serving iOS when the doctor checks iOS, runs its top-level
 * `doctor` and `ios.doctor` in its iOS worker; `android`, the plugin whose module builds Android when the doctor checks
 * Android, runs `android.doctor` in its Android worker, after the top-level `doctor` when the iOS worker did not load
 * and run it;
 * `topLevel`, another plugin selected for the doctor's Android or macOS `operations`, runs its top-level `doctor` in a
 * worker of its own.
 */
export function pluginDoctorFor(
  ios: PluginMatch | null,
  topLevel: { plugin: PluginMatch; operations: readonly ('android' | 'macos')[] } | null,
  root: string,
  lexicalStart: string,
  android: PluginMatch | null = null,
): ProjectDoctor {
  const iosDoctor = ios && pluginIosDoctorFor(ios, root, lexicalStart);
  return {
    async inspect(context) {
      const { operation } = context.options;
      const remaining = reportTimeRemainingMs(operation);
      // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a plugin's doctor calls share a deadline that leaves the report time to finish
      const deadline = remaining === undefined ? Infinity : performance.now() + remaining - REPORT_RESERVE_MS;
      return [
        ...(topLevel
          ? await topLevelFindings(topLevel.plugin, topLevel.operations, root, lexicalStart, operation, deadline)
          : []),
        ...(iosDoctor ? await iosDoctor.inspect(context, deadline) : []),
        ...(android && context.options.platform !== 'ios'
          ? await pluginAndroidDoctor(android, root, lexicalStart, context, deadline, !iosDoctor?.ranTopLevel())
          : []),
      ];
    },
    ...(iosDoctor?.offloadTargets ? { offloadTargets: iosDoctor.offloadTargets } : {}),
  };
}

type MemberAnswer<T> = { value: T } | { missing: true } | { unloaded: string; builtIn?: true } | { failed: string };

// @ref LLP 0023#project-plugin-output-members -- a fresh worker per call, never in a built-in project folder
/**
 * Calls the top-level member `member` of `plugin`'s module in a fresh worker whose host is bound to `root`, the project
 * root or the folder holding the output folder, with `callMs` for the call, and ends the worker after. The host runs
 * under `operation`'s environment, or this process's. `unloaded` when the module did not start: `root` is a built-in
 * project folder (`builtIn`), reached from `from`, or cannot be read to tell, or the module did not load; `missing` when
 * it has no such member; `failed` when the call threw, timed out or returned the wrong shape. A host child whose cleanup
 * is unresolved, and an abort of `signal`, throw.
 */
async function callModuleMember<T>(
  plugin: PluginMatch,
  root: string,
  member: 'doctor' | 'outputUse' | 'cleanOutput' | 'linkedOutputs',
  args: unknown[],
  valid: (value: unknown) => value is T,
  {
    signal,
    callMs,
    from = root,
    operation,
    deadline = Infinity,
  }: { signal: AbortSignal | undefined; callMs: number; from?: string; operation?: StimContext; deadline?: number },
): Promise<MemberAnswer<T>> {
  try {
    const project = builtInProjectFolder(root, from);
    if (project)
      return { unloaded: `Stim recognises ${root} as ${project.type}, where it loads no plugin code`, builtIn: true };
  } catch (error) {
    return { unloaded: `Stim cannot tell the project type at ${root}: ${reason(error)}` };
  }
  const found = containedModule(plugin.dir, plugin.project.module ?? '');
  if ('error' in found) return { unloaded: found.error };
  const hostSignal = signal ?? new AbortController().signal;
  const context = operation ?? processContext(root, hostSignal);
  const { exec, invoke, dispose, checkCleanup } = execHost(root, context, hostSignal, false);
  let worker: KitWorker | { unavailable: string } | undefined;
  try {
    worker = await invoke(() =>
      startKitWorker({
        href: pathToFileURL(found.file).href,
        factory: 'createProjectPlugin',
        env: moduleEnv(context.env),
        project: {
          id: plugin.project.id,
          root,
          signal: hostSignal,
          memberTimeoutMs: () => until(deadline, callMs),
          topLevel: true,
        },
        host: { exec },
        disposeHost: dispose,
        timeoutMs: until(deadline, LOAD_TIMEOUT_MS),
      }),
    );
    if ('unavailable' in worker) {
      signal?.throwIfAborted();
      return { unloaded: `its module did not load: ${worker.unavailable}` };
    }
    if (!worker.members.includes(member)) return { missing: true };
    const opened = worker;
    let value: unknown;
    try {
      value = await invoke(() => opened.call(member, ...args));
    } catch (error) {
      if (unresolvedCleanup(error)) throw error;
      signal?.throwIfAborted();
      return { failed: `its ${member}() failed: ${reason(error)}` };
    }
    return valid(value)
      ? { value }
      : { failed: `its ${member}() returned ${describe(value)}, which is not what it declares` };
  } finally {
    if (worker && !('unavailable' in worker)) await worker.terminate();
    checkCleanup();
  }
}

type ModuleUse = { lastUse: Record<string, number>; recent?: string } | { unknown: string };

/** An object literal or one made with `Object.create(null)`; a `Map`, `Set` or `Date` lists no entries as its own. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
type ModuleClean = Exclude<OutputClean, { unsupported: string } | { unknown: string }>;

const isModuleUse = (value: unknown): value is ModuleUse =>
  isJsonObject(value) &&
  (isString(value.unknown) ||
    (isPlainObject(value.lastUse) &&
      Object.values(value.lastUse).every((at) => typeof at === 'number' && Number.isFinite(at)) &&
      (value.recent === undefined || isString(value.recent))));

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

const isModuleLink = (value: unknown): value is ProjectPluginLinkedOutputs =>
  isJsonObject(value) &&
  (isString(value.unknown) ||
    (isString(value.checkout) &&
      isAbsolute(value.checkout) &&
      isStrings(value.dirs) &&
      value.dirs.every(isRepositoryFolder)));

const CLEAN_STATUSES: readonly unknown[] = ['ok', 'busy', 'refused', 'failed'];

const isModuleClean = (value: unknown): value is ModuleClean | { unsupported: string } | { unknown: string } =>
  isJsonObject(value) &&
  (isString(value.unsupported) ||
    isString(value.unknown) ||
    (CLEAN_STATUSES.includes(value.status) &&
      isStrings(value.remove) &&
      isStrings(value.held) &&
      Array.isArray(value.kept) &&
      value.kept.every((entry) => isJsonObject(entry) && isString(entry.path) && isString(entry.why)) &&
      (value.error === undefined || isString(value.error))));

/**
 * The output members of the plugin `plugin`, which `plugins` names, for the outputs its manifest declares (`outputs`).
 * `outputUse` loads the module only for a folder holding one of those outputs' `useRecord`; `cleanOutput`, which the
 * whole delete calls only for the plugin's declared output beside its project, loads it on each call. Anything that
 * keeps the module from answering keeps the folder. `linkedOutputs` loads it on each call.
 */
export function pluginOutputMembers(plugin: PluginMatch, outputs: ProjectOutputs): ProjectOutputMembers {
  const records = outputs.outputs.flatMap(({ useRecord }) => (useRecord === null ? [] : [useRecord]));
  const recent = `the plugin ${plugin.package} records a use in that time`;
  return {
    async outputUse(dir, { signal } = {}): Promise<OutputUse> {
      const record = records.find((name) => lstatSync(join(dir, name), { throwIfNoEntry: false }));
      if (record === undefined) return { lastUse: new Map(), recent };
      const kept = (why: string): OutputUse => ({
        unknown: `${outputs.name}'s ${record} dates its use, and the plugin ${plugin.package} cannot read it: ${why}`,
      });
      const answer = await callModuleMember(plugin, dirname(dir), 'outputUse', [dir], isModuleUse, {
        signal,
        callMs: LOAD_TIMEOUT_MS,
      });
      if ('missing' in answer) return kept('its module has no outputUse()');
      if ('unloaded' in answer) return kept(answer.unloaded);
      if ('failed' in answer) return kept(answer.failed);
      const { value } = answer;
      return 'unknown' in value
        ? kept(value.unknown)
        : { lastUse: new Map(Object.entries(value.lastUse)), recent: value.recent || recent };
    },
    async cleanOutput(dir, { dryRun = false, signal }): Promise<OutputClean> {
      const answer = await callModuleMember(plugin, dirname(dir), 'cleanOutput', [dir, { dryRun }], isModuleClean, {
        signal,
        callMs: OUTPUT_CLEAN_CALL_TIMEOUT_MS,
      });
      if ('missing' in answer) return { unsupported: `the plugin ${plugin.package}'s module has no cleanOutput()` };
      if ('unloaded' in answer) return { unsupported: answer.unloaded };
      if ('failed' in answer) return dryRun ? { unsupported: answer.failed } : { unknown: answer.failed };
      const { value } = answer;
      if ('unsupported' in value) return { unsupported: value.unsupported };
      if ('unknown' in value) return { unknown: value.unknown };
      const { status, remove, kept, held, error } = value;
      return {
        status,
        remove,
        kept: kept.map(({ path, why }) => ({ path, why })),
        held,
        ...(error === undefined ? {} : { error }),
      };
    },
    async linkedOutputs(root, { signal } = {}) {
      const answer = await callModuleMember(plugin, root, 'linkedOutputs', [], isModuleLink, {
        signal,
        callMs: LOAD_TIMEOUT_MS,
      });
      if ('missing' in answer) return null;
      if ('unloaded' in answer) return { unknown: answer.unloaded };
      return 'failed' in answer ? { unknown: answer.failed } : answer.value;
    },
  };
}
