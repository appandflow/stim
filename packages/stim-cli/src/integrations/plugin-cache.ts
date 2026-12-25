import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isJsonObject, trace, workspaceInputMemoFile, workspaceMetadataFile } from '@stim-cli/core/state';
import { existsSync } from 'node:fs';
import { phaseLine } from '../command-output.ts';
import { unresolvedCleanup } from '../engine/acquire-artifact.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import { fingerprintNativeInputs, NativeInputError, type NativeInputSnapshot } from './native-inputs.ts';
import { gitVisibility } from './native-xcode-inputs.ts';

/** The plugin whose module answered a cache plan, as its source names it. */
export interface PluginCacheSource {
  id: string;
  package: string;
  version: string;
  /** Absent for a plugin loaded from a directory. */
  integrity?: string;
}

type PluginCacheSourceRow = { type: 'contents'; id: string; contents: string; hash: string; reasons: string[] };

export type PluginCacheIdentity = { snapshot: NativeInputSnapshot; sources: PluginCacheSourceRow[] };

const SEGMENT = /^[A-Za-z0-9._+@-]+$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_INPUTS = 256;
const MAX_EXCLUDED = 16;
const MAX_ENVIRONMENT = 32;
const MAX_PARAMETER_BYTES = 16 * 1024;

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether JSON text carries all of `value`: a worker's reply can hold a Map or a Date, which JSON reduces to less. */
function isJson(value: unknown): boolean {
  if (value === null || isString(value) || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (!isJsonObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  return Object.values(value).every((each) => each === undefined || isJson(each));
}

interface CheckedPlan {
  inputs: { name: string; path: string; optional: boolean; gitVisible: boolean }[];
  excluded: string[];
  parameters: Record<string, unknown> | null;
  environment: string[];
  relocatable: boolean;
}

function nameProblem(name: string): string | null {
  const segments = name.split('/');
  if (segments.length > 16) return `the input name ${JSON.stringify(name)} has too many segments`;
  for (const segment of segments)
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..' || segment === '@target')
      return `the input name ${JSON.stringify(name)} is not plain segments joined by /`;
  return null;
}

function checkedPlan(value: Record<string, unknown>): CheckedPlan | string {
  const { inputs, excluded = [], parameters, environment = [], relocatable = false } = value;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_INPUTS)
    return `inputs is not a list of 1 to ${MAX_INPUTS} inputs`;
  const checked: CheckedPlan['inputs'] = [];
  for (const input of inputs) {
    if (!isJsonObject(input)) return 'an input is not an object';
    const { name } = input;
    if (!isString(name)) return `an input name is ${typeof name}, not a string`;
    const problem = nameProblem(name);
    if (problem) return problem;
    if (!isString(input.path) || !input.path) return `the input ${name} has no path`;
    if (input.optional !== undefined && typeof input.optional !== 'boolean')
      return `the input ${name} has an optional that is not a boolean`;
    if (input.gitVisible !== undefined && typeof input.gitVisible !== 'boolean')
      return `the input ${name} has a gitVisible that is not a boolean`;
    for (const other of checked) {
      if (other.name === name) return `two inputs are named ${name}`;
      if (name.startsWith(`${other.name}/`) || other.name.startsWith(`${name}/`))
        return `the input names ${other.name} and ${name} overlap`;
    }
    checked.push({ name, path: input.path, optional: input.optional === true, gitVisible: input.gitVisible === true });
  }
  if (!isStringList(excluded) || excluded.length > MAX_EXCLUDED || excluded.includes(''))
    return `excluded is not a list of up to ${MAX_EXCLUDED} paths`;
  if (parameters !== undefined && !isJsonObject(parameters)) return 'parameters is not an object';
  if (parameters !== undefined) {
    let text: string;
    try {
      text = JSON.stringify(parameters);
    } catch {
      return 'parameters is not JSON';
    }
    if (!isJson(parameters)) return 'parameters holds a value JSON does not keep';
    if (Buffer.byteLength(text) > MAX_PARAMETER_BYTES) return 'parameters is larger than 16 KB';
  }
  if (
    !isStringList(environment) ||
    environment.length > MAX_ENVIRONMENT ||
    !environment.every((each) => ENVIRONMENT_NAME.test(each))
  )
    return `environment is not a list of up to ${MAX_ENVIRONMENT} variable names`;
  if (typeof relocatable !== 'boolean') return 'relocatable is not a boolean';
  return {
    inputs: checked,
    excluded,
    parameters: parameters ?? null,
    environment: [...new Set(environment)].toSorted(),
    relocatable,
  };
}

/** `value` with each whole path of the root, set off by a list separator or the ends, as a marker no value holds. */
function rootRelative(value: string, roots: readonly string[]): string {
  return roots.reduce(
    (out, root) =>
      out.replace(
        new RegExp(`(?<=^|[:;,\\s"'=])${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\\\/:;,\\s"'=])`, 'g'),
        '\0root',
      ),
    value,
  );
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const row = (id: string, hash: string): PluginCacheSourceRow => ({
  type: 'contents',
  id,
  contents: '',
  hash,
  reasons: ['plugin'],
});

const ineligible = (why: string) => ({ cacheIneligible: why });

function sourceRows(snapshot: NativeInputSnapshot, stim: Record<string, unknown>): PluginCacheSourceRow[] {
  const declared = isJsonObject(stim.parameters) ? stim.parameters : {};
  return [
    ...snapshot.entries.map((entry) =>
      row(entry.path, createHash('sha256').update(`${entry.kind}\0${entry.sha256}`).digest('hex')),
    ),
    ...Object.entries(stim)
      .filter(([key]) => key !== 'parameters')
      .map(([key, value]) => row(`stim:${key}`, digest(value))),
    ...Object.entries(declared).map(([key, value]) => row(`parameter:${key}`, digest(value))),
  ];
}

/**
 * The identity of a plugin build from its module's cache plan, or why it builds uncached. `plan` calls the module;
 * a throw from it is a reason, except a cancellation.
 */
export async function pluginCacheIdentity({
  source,
  member,
  root,
  build,
  plan,
  toolchain,
  env,
  signal,
}: {
  source: PluginCacheSource;
  member: string;
  root: string;
  /** The build's own settings that the key's suffix may fold together, such as a configuration the plugin defaults. */
  build: Record<string, unknown>;
  plan: () => Promise<unknown>;
  toolchain: () => Promise<unknown>;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<PluginCacheIdentity | { cacheIneligible: string }> {
  // @ref LLP 0023#project-plugin-build-cache -- a plugin loaded from a directory has no version or integrity to key its code by
  if (source.integrity === undefined)
    return ineligible(`the plugin ${source.package} is loaded from a directory, so Stim does not cache its builds`);
  let answer: unknown;
  try {
    answer = await trace.spanAsync('plugin cache plan', plan);
  } catch (error) {
    signal?.throwIfAborted();
    if (unresolvedCleanup(error)) throw error;
    return ineligible(`the plugin ${source.package} gave no cache plan: ${message(error)}`);
  }
  if (!isJsonObject(answer))
    return ineligible(`the plugin ${source.package} gave no cache plan: its ${member}() returned no object`);
  if ('ineligible' in answer) {
    return isString(answer.ineligible)
      ? ineligible(`the plugin ${source.package} does not cache this build: ${answer.ineligible}`)
      : ineligible(`the plugin ${source.package} gave no cache plan: its ${member}() returned a non-string ineligible`);
  }
  const checked = checkedPlan(answer);
  if (isString(checked))
    return ineligible(`the plugin ${source.package} gave a cache plan Stim cannot use: ${checked}`);

  let tools: unknown;
  try {
    tools = await trace.spanAsync('plugin cache toolchain', toolchain);
  } catch (error) {
    signal?.throwIfAborted();
    return ineligible(`the toolchain identity is unavailable: ${message(error)}`);
  }
  const realRoot = await realpath(root);
  let visibility: { top: string; admit(path: string): boolean } | null | undefined;
  const visible = async () => {
    if (visibility !== undefined) return visibility;
    const top = await repoRootAsync(root, { env, signal });
    const listed = top
      ? await trace.spanAsync('plugin cache git listing', () => gitVisibility(top, env, signal))
      : null;
    visibility = top && listed ? { top: await realpath(top), admit: listed.admit } : null;
    return visibility;
  };
  const inputs: { name: string; path: string; optional: boolean; admit?: (path: string) => boolean }[] = [];
  for (const input of checked.inputs) {
    const path = resolve(root, input.path);
    const exists = await lstat(path).then(
      () => true,
      () => false,
    );
    if (!exists && !input.optional)
      return ineligible(`the plugin ${source.package} names the input ${input.name}, which is missing`);
    if (!input.gitVisible || !exists) {
      inputs.push({ name: input.name, path, optional: input.optional });
      continue;
    }
    const repo = await visible();
    if (!repo)
      return ineligible(
        `the plugin ${source.package} asks for the git-visible files of ${input.name}, and the project is not in a git repository`,
      );
    let real: string;
    try {
      real = await realpath(path);
    } catch (error) {
      return ineligible(
        `the plugin ${source.package} names the input ${input.name}, which Stim cannot resolve: ${message(error)}`,
      );
    }
    const inside = relative(repo.top, real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      return ineligible(`the plugin ${source.package} asks for the git-visible files of ${input.name}, outside git`);
    const prefix = inside.split(sep).join('/');
    if (prefix && !repo.admit(prefix))
      return ineligible(
        `the plugin ${source.package} asks for the git-visible files of ${input.name}, and git lists none`,
      );
    inputs.push({
      name: input.name,
      path,
      optional: input.optional,
      admit: (child) => repo.admit(prefix ? `${prefix}/${child}` : child),
    });
  }

  const roots = [...new Set([realRoot, resolve(root)])].toSorted((a, b) => b.length - a.length);
  const stim: Record<string, unknown> = {
    schema: 'stim-plugin-cache-v1',
    plugin: { package: source.package, version: source.version, integrity: source.integrity },
    projectType: source.id,
    build,
    toolchain: tools,
    parameters: checked.parameters,
    environment: Object.fromEntries(
      checked.environment.map((name) => [name, env[name] === undefined ? null : rootRelative(env[name], roots)]),
    ),
    root: checked.relocatable ? null : createHash('sha256').update(realRoot).digest('hex'),
  };
  try {
    const endHash = trace.begin('plugin cache hash');
    const snapshot = await fingerprintNativeInputs(inputs, {
      excluded: checked.excluded.map((path) => resolve(root, path)),
      parameters: stim,
      signal,
      ...(existsSync(workspaceMetadataFile(root)) ? { memo: workspaceInputMemoFile(root, `plugin-${member}`) } : {}),
    });
    endHash({
      entries: snapshot.entries.length,
      byInput: Object.fromEntries(inputs.map((input) => [input.name, snapshot.entries.filter((entry) => entry.path === input.name || entry.path.startsWith(`${input.name}/`)).length])),
    });
    const listed = (name: string) =>
      snapshot.entries.some(
        (entry) =>
          !['directory', 'absent'].includes(entry.kind) && (entry.path === name || entry.path.startsWith(`${name}/`)),
      );
    const unlisted = inputs.find((input) => input.admit && !listed(input.name));
    if (unlisted)
      return ineligible(
        `the plugin ${source.package} asks for the git-visible files of ${unlisted.name}, and git lists none`,
      );
    return { snapshot, sources: sourceRows(snapshot, stim) };
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof NativeInputError)) throw error;
    return ineligible(`the plugin ${source.package} named inputs Stim cannot hash: ${error.message}`);
  }
}

/**
 * The key to store a plugin build under: the key read before the build when a second read of the plan gives the same
 * hash, else null, after `note` says what changed.
 */
export function keyAfterBuild<Key>(
  before: PluginCacheIdentity,
  after: PluginCacheIdentity | { cacheIneligible: string },
  key: Key,
  note: (line: string) => void,
): Key | null {
  if ('cacheIneligible' in after) {
    note(phaseLine('cache', `not stored: ${after.cacheIneligible}`));
    return null;
  }
  if (after.snapshot.hash === before.snapshot.hash) return key;
  const earlier = new Map(before.sources.map((each) => [each.id, each.hash]));
  const changed =
    after.sources.find((each) => earlier.get(each.id) !== each.hash)?.id ??
    before.sources.find((each) => !after.sources.some((other) => other.id === each.id))?.id;
  note(phaseLine('cache', `not stored: ${changed ?? 'an input'} changed during the build`));
  return null;
}
