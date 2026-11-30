import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isJsonObject, SHIPPED_PLUGIN_PACKAGE_PREFIX, shippedPluginName } from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
import type { Finding } from '../diagnostics/doctor.ts';
import { unresolvedCleanup } from '../engine/acquire-artifact.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { operationState } from '../engine/operation-state.ts';
import { fenceDeclaredSpawns } from '../engine/spawn-claims.ts';
import { getExecutor } from '../exec.ts';
import { startKitWorker, type KitWorker } from '../kit-host.ts';
import { withIosOperationScope, type IosOperationScope } from './ios-operation-scope.ts';
import { pluginIosDoctor } from './plugin-ios.ts';
import { moduleIosProblem } from './project-registry.ts';
import { containedModule, type ProjectPluginHost, type ProjectPluginManifest } from '../project-plugin.ts';
import { pluginProjectAt, type ProjectPluginEntry } from './plugin-projects.ts';
import { bundledProjectIds } from './projects.ts';
import type { IosPlugin, IosPluginOffload, IosPluginSource } from './plugin-ios.ts';
import type { ProjectDoctor } from './project-doctor.ts';

const LOAD_TIMEOUT_MS = 30_000;
// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the module and its host children never see the setup ticket
const MODULE_OMITTED_ENV = ['STIM_ACCESS_TICKET'];

function moduleEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of MODULE_OMITTED_ENV) delete copy[name];
  return copy;
}

type PluginMatch = Pick<ProjectPluginEntry, 'reference' | 'dir' | 'package'> & { project: ProjectPluginManifest };

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]?.trim() || 'unknown error';
}

type FailureKind = 'manifest' | 'module' | { member: string };

function failure(plugin: PluginMatch, root: string, why: string, kind: FailureKind = 'manifest'): Error {
  const shipped = shippedPluginName(plugin.reference) !== null;
  return Object.assign(
    new Error(`The plugin ${plugin.package} cannot serve the ${plugin.project.name} project at ${root}: ${why}.`),
    {
      code: 'STIM_NO_PROJECT',
      projectPluginFailure: true,
      remedy: shipped
        ? 'Update Stim with stim engine update, or remove the plugin from the machine setting plugins.'
        : typeof kind === 'object'
          ? `Fix ios.${kind.member}() in the plugin at ${plugin.dir}, then retry.`
          : kind === 'module'
            ? `Fix ${plugin.project.module ?? 'the module'} in the plugin at ${plugin.dir}, then run stim doctor --platform ios in ${root} to check that it loads.`
            : `Fix the plugin at ${plugin.dir} (stim plugin test ${plugin.dir} checks its package.json), then retry.`,
    },
  );
}

function execHost(root: string, { context }: IosOperationScope, signal: AbortSignal) {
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
            if (operationState(context).declaring.size) fence ??= fenceDeclaredSpawns(context);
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
        context,
        declareFor: context,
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

function checkedIos(
  worker: KitWorker,
  cacheIneligible: string,
  fail: (why: string, kind: FailureKind) => Error,
  invoke: ReturnType<typeof execHost>['invoke'],
): IosPlugin {
  const call = async <T>(
    member: keyof Omit<IosPlugin, 'cacheIneligible'>,
    args: unknown[],
    valid: (value: unknown) => value is T,
    fallback?: () => T,
  ): Promise<T> => {
    if (fallback && !worker.members.includes(member)) return fallback();
    const value = await invoke(async () => {
      try {
        return await worker.call(member, ...args);
      } catch (error) {
        throw fail(`its ios.${member}() failed: ${reason(error)}`, { member });
      }
    });
    if (!valid(value))
      throw fail(`its ios.${member}() returned ${describe(value)}, which is not what it declares`, { member });
    return value;
  };
  return {
    cacheIneligible,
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
    doctor: async () => {
      try {
        return (
          await call(
            'doctor',
            [],
            (value): value is Finding[] =>
              Array.isArray(value) &&
              value.every(
                (finding) =>
                  isJsonObject(finding) &&
                  (finding.level === 'note' || finding.level === 'cost') &&
                  isString(finding.title) &&
                  isString(finding.detail) &&
                  (finding.fix === null || isString(finding.fix)),
              ),
            () => [],
          )
        ).map(({ level, title, detail, fix }) => ({
          level,
          title,
          detail,
          fix,
        }));
      } catch (error) {
        return [
          {
            level: 'cost',
            title: 'A project plugin failed its doctor check',
            detail: reason(error),
            fix: null,
          },
        ];
      }
    },
  };
}

const LOCAL_ONLY: IosPluginOffload = {
  plan: () => ({
    unsupported: 'a plugin build does not run on a build machine',
  }),
  pins: () => null,
  payload: () => null,
  malformed: {
    offer: 'This Stim offloads no plugin build.',
    start: 'This Stim offloads no plugin build.',
  },
  tools: () => [],
  source: () => {
    throw new Error('This Stim offloads no plugin build.');
  },
  project: () => null,
  env: ({ env }) => env,
};

// @ref LLP 0023#frozen-and-experimental-plugin-kinds
export async function loadPluginIos(
  plugin: PluginMatch,
  root: string,
  scope?: IosOperationScope,
  lexicalStart: string = root,
): Promise<IosPluginSource> {
  const fail = (why: string, kind?: FailureKind) => failure(plugin, root, why, kind);
  if (!scope) throw fail('an iOS operation is required to run its module');

  const shipped = shippedPluginName(plugin.reference);
  if (shipped !== null) {
    const expected = `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`;
    if (plugin.package !== expected) throw fail(`its package.json is named ${plugin.package}, not ${expected}`);
  }

  const { context } = scope;
  const runSignal = runCancellationSignal(context);
  const signal = runSignal ? AbortSignal.any([context.signal, runSignal]) : context.signal;
  const { exec, invoke, dispose, checkCleanup } = execHost(root, scope, signal);
  let started: ReturnType<typeof startKitWorker> | undefined;
  const opening = invoke(async () => {
    const problem = moduleIosProblem(root, plugin.package, lexicalStart);
    if (problem)
      throw Object.assign(new Error(problem.message), {
        code: 'STIM_NO_PROJECT',
        projectPluginFailure: true,
        remedy: problem.remedy,
      });

    const current = pluginProjectAt(root, bundledProjectIds(), { fresh: true, target: 'ios' });
    const module = current?.project.module;
    if (
      !current ||
      current.reference !== plugin.reference ||
      current.dir !== plugin.dir ||
      current.package !== plugin.package ||
      current.project.id !== plugin.project.id ||
      module === undefined ||
      module !== plugin.project.module
    )
      throw fail('the iOS project selection changed; select the project again');

    const found = containedModule(current.dir, module);
    if ('error' in found) throw fail(found.error);

    started = startKitWorker({
      href: pathToFileURL(found.file).href,
      factory: 'createProjectPlugin',
      env: moduleEnv(context.env),
      project: { id: current.project.id, root, signal, memberTimeoutMs: LOAD_TIMEOUT_MS },
      host: { exec },
      disposeHost: dispose,
      timeoutMs: LOAD_TIMEOUT_MS,
    });
    return { worker: await started, module, version: current.version, name: current.project.name };
  });
  scope.own(async () => {
    const worker = await started;
    if (worker && !('unavailable' in worker)) await worker.terminate();
    checkCleanup();
  });
  const { worker, module, version, name } = await opening;
  if ('unavailable' in worker) throw fail(worker.unavailable, 'module');
  if (!worker.project) throw fail('the worker returned no iOS project metadata', 'module');
  return {
    id: plugin.project.id,
    name,
    version,
    buildTool: module,
    ios: checkedIos(
      worker,
      worker.project.cacheIneligible ??
        `the plugin ${plugin.package} builds this ${name} project with its own module, on this machine and with no cache`,
      fail,
      invoke,
    ),
    offload: LOCAL_ONLY,
  };
}

export function pluginIosDoctorFor(plugin: PluginMatch, root: string, lexicalStart: string): ProjectDoctor {
  return {
    inspect(context) {
      if (context.options.platform === 'android') return [];
      return withIosOperationScope(context.options.operation ?? processContext(root), async (scope) => {
        try {
          const source = await loadPluginIos(plugin, root, scope, lexicalStart);
          return await pluginIosDoctor(source, () => []).inspect(context);
        } catch (error) {
          const remedy = error instanceof Error && 'remedy' in error && isString(error.remedy) ? error.remedy : null;
          return [
            { level: 'cost', title: `The plugin ${plugin.package} cannot load`, detail: reason(error), fix: remedy },
          ];
        }
      });
    },
  };
}
