import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadKind } from '@stim-cli/core/plugin-loader';
import { isJsonObject, SHIPPED_PLUGIN_PACKAGE_PREFIX, shippedPluginName } from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
import type { Finding } from '../diagnostics/doctor.ts';
import { getExecutor } from '../exec.ts';
import {
  containedModule,
  PROJECT_API_VERSION,
  type ProjectPluginHost,
  type ProjectPluginManifest,
} from '../project-plugin.ts';
import type { IosPlugin, IosPluginOffload, IosPluginSource } from './plugin-ios.ts';
import type { ProjectPluginEntry } from './plugin-projects.ts';
import type { ProjectDoctor } from './project-doctor.ts';

const LOAD_TIMEOUT_MS = 30_000;
const loaded = new Map<string, string>();
const IMPORTED = Symbol.for('stim.pluginModuleImported');

type PluginMatch = ProjectPluginEntry & { project: ProjectPluginManifest };

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]?.trim() || 'unknown error';
}

function failure(plugin: PluginMatch, root: string, why: string, remedy?: string): Error {
  const shipped = shippedPluginName(plugin.reference) !== null;
  return Object.assign(
    new Error(`The plugin ${plugin.package} cannot serve the ${plugin.project.name} project at ${root}: ${why}.`),
    {
      code: 'STIM_NO_PROJECT',
      remedy:
        remedy ??
        (shipped
          ? 'Update Stim with stim engine update, or remove the plugin from the machine setting plugins.'
          : `Fix the plugin at ${plugin.dir} (stim plugin test ${plugin.dir} checks its package.json), then retry.`),
    },
  );
}

/** The plugin directory's files outside node_modules and dot-entries, by path, size and modification time. */
function treeStamp(dir: string): string {
  const hash = createHash('sha256');
  const walk = (at: string, prefix: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else {
        const stat = statSync(path, { throwIfNoEntry: false });
        hash.update(`${prefix}${entry.name}\0${stat?.size ?? -1}\0${stat?.mtimeMs ?? -1}\n`);
      }
    }
  };
  walk(dir, '');
  return hash.digest('hex');
}

function host(root: string, load: AbortSignal): ProjectPluginHost {
  const context = processContext(root);
  const signal = AbortSignal.any([context.signal, load]);
  return {
    root,
    signal,
    async exec(file, args, { timeoutMs, env = {} }) {
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
        throw new TypeError(`host.exec needs timeoutMs, a positive number of milliseconds, not ${describe(timeoutMs)}`);
      let stderr = '';
      const childEnv = Object.fromEntries(
        Object.entries({ ...context.env, ...env }).filter((pair): pair is [string, string] => pair[1] !== undefined),
      );
      try {
        const stdout = await getExecutor().runFileAsync(file, [...args], {
          timeoutMs,
          signal,
          context,
          cwd: root,
          env: childEnv,
          untrimmed: true,
          onSpawn: (child) => child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8'))),
        });
        return { code: 0, stdout, stderr };
      } catch (error) {
        const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : undefined;
        if (
          signal.aborted ||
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
    },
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

/** Whether `value` is a promise or thenable; its rejection is consumed so a refused value cannot end the process. */
function thenable(value: unknown): boolean {
  try {
    const then: unknown =
      (typeof value === 'object' || typeof value === 'function') && value !== null
        ? Reflect.get(value, 'then')
        : undefined;
    if (typeof then !== 'function') return false;
    Promise.resolve(value).catch(() => undefined);
    return true;
  } catch {
    return true;
  }
}

const MEMBERS = ['configurationProblem', 'bundleId', 'simulator', 'incremental', 'build', 'result', 'doctor'] as const;

/** The module's `ios` with every result checked, so a value of the wrong shape refuses the operation instead of breaking it. */
function checkedIos(ios: Record<string, unknown>, cacheIneligible: string, fail: (why: string) => Error): IosPlugin {
  const call = <T>(member: (typeof MEMBERS)[number], args: unknown[], valid: (value: unknown) => value is T): T => {
    let value: unknown;
    try {
      const method = ios[member];
      value = typeof method === 'function' ? Reflect.apply(method, ios, args) : undefined;
    } catch (error) {
      throw fail(`its ios.${member}() threw: ${reason(error)}`);
    }
    if (thenable(value)) throw fail(`its ios.${member}() returned a promise; ios members return plain values`);
    let copy: unknown;
    try {
      copy = structuredClone(value);
    } catch (error) {
      throw fail(`its ios.${member}() returned a value Stim cannot read: ${reason(error)}`);
    }
    if (!valid(copy)) throw fail(`its ios.${member}() returned ${describe(copy)}, which is not what it declares`);
    return copy;
  };
  return {
    cacheIneligible,
    configurationProblem: (scheme, configuration) =>
      call('configurationProblem', [scheme, configuration], (value) => value === null || isProblem(value)),
    bundleId: (root) => call('bundleId', [root], (value) => value === null || isString(value)),
    simulator: (root) =>
      call(
        'simulator',
        [root],
        (value): value is ReturnType<IosPlugin['simulator']> =>
          value === null || (isJsonObject(value) && isString(value.reason) && isProblem(value.buildOnly)),
      ),
    incremental: (root, configuration, env) =>
      call('incremental', [root, configuration, env], (value) => value === undefined || typeof value === 'boolean'),
    build: (input) => {
      const built = call(
        'build',
        [input],
        (value): value is ReturnType<IosPlugin['build']> =>
          isJsonObject(value) &&
          Array.isArray(value.argv) &&
          value.argv.length > 0 &&
          value.argv.every(isString) &&
          isEnv(value.env),
      );
      if (!isAbsolute(built.argv[0]))
        throw fail(`its ios.build() returned the program ${JSON.stringify(built.argv[0])}, not an absolute path`);
      return built;
    },
    result: (run) =>
      call(
        'result',
        [run],
        (value): value is ReturnType<IosPlugin['result']> =>
          isJsonObject(value) &&
          (value.app === null || isString(value.app)) &&
          Array.isArray(value.diagnostics) &&
          value.diagnostics.every(isString),
      ),
    doctor: () => {
      try {
        return call(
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

/** The `ios` object a factory returned and its cache reason, or why it cannot be used; a getter that throws is a reason. */
function readIos(targets: unknown): { ios: Record<string, unknown>; cacheIneligible: string } | string {
  try {
    const ios = isJsonObject(targets) ? targets.ios : undefined;
    if (!isJsonObject(ios)) return 'createProjectPlugin() returned no ios object';
    const missing = MEMBERS.find((member) => typeof ios[member] !== 'function');
    if (missing !== undefined) return `its ios object has no ${missing}() function`;
    const { cacheIneligible } = ios;
    return isString(cacheIneligible) ? { ios, cacheIneligible } : 'its ios.cacheIneligible is not a string';
  } catch (error) {
    return `its ios object cannot be read: ${reason(error)}`;
  }
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the one place Stim imports a project plugin's module
/** Imports the module of the plugin the registry selected for `root` and returns the iOS build it serves. */
export async function loadPluginIos(plugin: PluginMatch, root: string): Promise<IosPluginSource> {
  const fail = (why: string, remedy?: string) => failure(plugin, root, why, remedy);
  const shipped = shippedPluginName(plugin.reference);
  if (shipped !== null && plugin.package !== `${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`)
    throw fail(`its package.json is named ${plugin.package}, not ${SHIPPED_PLUGIN_PACKAGE_PREFIX}${shipped}`);
  const { module } = plugin.project;
  if (module === undefined) throw fail('its package.json names no module');
  const found = containedModule(plugin.dir, module);
  if ('error' in found) throw fail(found.error);
  // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a process never runs a module older than the plugin's files
  let dir: string;
  let stamp: string;
  try {
    dir = realpathSync(plugin.dir);
    stamp = treeStamp(dir);
  } catch (error) {
    throw fail(`its directory cannot be read: ${reason(error)}`);
  }
  const earlier = loaded.get(dir);
  if (earlier !== undefined && earlier !== stamp)
    throw fail(
      'its files changed after this process imported its module, and Node cannot import a module again',
      'Run the command from a terminal, which imports the plugin in a process of its own; a stimd that imported it keeps the old code until it restarts.',
    );
  loaded.set(dir, stamp);
  Reflect.set(globalThis, IMPORTED, true);
  let version = '';
  const load = new AbortController();
  const refuse = (why: string): Error => {
    load.abort();
    return fail(why);
  };
  const result = await loadKind<unknown>({
    reference: plugin.dir,
    kind: 'project',
    version: PROJECT_API_VERSION,
    source: {
      manifest() {
        const manifest: unknown = JSON.parse(readFileSync(join(plugin.dir, 'package.json'), 'utf8'));
        if (isJsonObject(manifest) && isString(manifest.version)) version = manifest.version;
        return manifest;
      },
      load: () => import(pathToFileURL(found.file).href),
    },
    factory: 'createProjectPlugin',
    input: host(root, load.signal),
    accept: (value) => value,
    timeoutMs: LOAD_TIMEOUT_MS,
  });
  if ('unavailable' in result) throw refuse(result.unavailable);
  const read = readIos(result.value);
  if (typeof read === 'string') throw refuse(read);
  return {
    id: plugin.project.id,
    name: plugin.project.name,
    version,
    ios: checkedIos(read.ios, read.cacheIneligible, fail),
    offload: LOCAL_ONLY,
  };
}

/** The doctor of a plugin's iOS target; a module that fails to load is one finding, not a failed doctor. */
export async function pluginIosDoctorFor(plugin: PluginMatch, root: string): Promise<ProjectDoctor> {
  const { pluginIosDoctor } = await import('./plugin-ios.ts');
  try {
    return pluginIosDoctor(await loadPluginIos(plugin, root), () => []);
  } catch (error) {
    const remedy = error instanceof Error && 'remedy' in error && isString(error.remedy) ? error.remedy : null;
    return {
      inspect: () => [
        {
          level: 'cost',
          title: `The plugin ${plugin.package} cannot load`,
          detail: reason(error),
          fix: remedy,
        },
      ],
    };
  }
}
