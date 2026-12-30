import nodeModule, { register } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { BUILTIN_PREFIX, TOP_LEVEL_DOCTOR } from './plugin-builtins.ts';
import type {
  ProjectPluginAndroid,
  ProjectPluginIos,
  ProjectPluginIosOffload,
  ProjectPluginTargets,
} from './project-plugin.ts';

const BUILTIN_MODULES: Readonly<Record<string, () => Promise<unknown>>> = {
  local: () => import('@stim-cli/transport-local'),
  'agent-device': () => import('@stim-cli/agent-driver-agent-device'),
  argent: () => import('@stim-cli/agent-driver-argent'),
};

const PROJECT_MEMBERS = [
  'configurationProblem',
  'bundleId',
  'simulator',
  'incremental',
  'build',
  'result',
  'doctor',
  'cache',
] as const satisfies readonly (keyof ProjectPluginIos)[];
const REQUIRED_PROJECT_MEMBERS: readonly string[] = ['build', 'result'] satisfies readonly (keyof ProjectPluginIos)[];
const ANDROID_MEMBERS = [
  'variantProblem',
  'build',
  'result',
  'doctor',
  'cache',
] as const satisfies readonly (keyof ProjectPluginAndroid)[];
const OFFLOAD_MEMBERS = [
  'plan',
  'check',
  'tools',
  'source',
  'dependencies',
  'project',
  'env',
] as const satisfies readonly (keyof ProjectPluginIosOffload)[];
const REQUIRED_OFFLOAD_MEMBERS: readonly string[] = [
  'plan',
  'check',
] satisfies readonly (keyof ProjectPluginIosOffload)[];

const TOP_LEVEL_MEMBERS = [
  'doctor',
  'outputUse',
  'cleanOutput',
  'linkedOutputs',
] as const satisfies readonly (keyof ProjectPluginTargets)[];

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a malformed top-level doctor fails only a doctor call
const notAFunction = (name: string) => () => {
  throw new Error(`${name} is not a function`);
};

const stimImport = (specifier: string) =>
  `a plugin imports '${specifier}' at runtime; import types from 'stim/plugin' only`;

/** Node before 22.15 has no `module.registerHooks`; its asynchronous hooks see `import` and not `require`. */
const NO_STIM_IMPORT = `export async function resolve(specifier, context, next) {
  if (specifier === 'stim' || specifier.startsWith('stim/'))
    throw new Error("a plugin imports '" + specifier + "' at runtime; import types from 'stim/plugin' only");
  return next(specifier, context);
}`;

export type KitRequest =
  | { type: 'call'; seq: number; member: string; args: unknown[]; module?: boolean }
  | { type: 'subscribe'; seq: number; member: string }
  | { type: 'unsubscribe'; seq: number; target: number }
  | { type: 'host-result'; seq: number; value: unknown }
  | { type: 'host-error'; seq: number; message: string; code?: string };

export type KitReply =
  | {
      type: 'ready';
      id: string;
      moduleId: string | null;
      members: string[];
      moduleMembers: string[];
      project?: { cacheIneligible?: string; buildTool?: string; compilerCache?: 'sccache' };
    }
  | { type: 'failed'; message: string }
  | { type: 'result'; seq: number; value: unknown }
  | { type: 'error'; seq: number; message: string; code?: string }
  | { type: 'event'; seq: number; value: unknown }
  | { type: 'host'; seq: number; member: string; args: unknown[] };

type Member = (...args: unknown[]) => unknown;

function isMember(value: unknown): value is Member {
  return typeof value === 'function';
}

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]?.trim() || 'unknown error';
}

function buildToolMetadata(target: 'ios' | 'android', buildTool: unknown): { buildTool?: string } {
  if (buildTool === undefined) return {};
  if (
    typeof buildTool !== 'string' ||
    !buildTool ||
    buildTool.length > 40 ||
    buildTool !== buildTool.trim() ||
    /\p{C}/u.test(buildTool)
  )
    throw new Error(`${target}.buildTool is not one line of 1 to 40 characters with no surrounding space`);
  return { buildTool };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fullMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): { code: string } | Record<string, never> {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' ? { code } : {};
}

/** The object that owns `path`, such as `client` for `client.access`, and the value at it, by own properties only. */
function lookup(root: Record<string, unknown>, path: string): { owner: unknown; value: unknown } {
  let owner: unknown = root;
  let value: unknown = root;
  for (const key of path.split('.')) {
    owner = value;
    value = isRecord(owner) && Object.hasOwn(owner, key) ? owner[key] : undefined;
  }
  return { owner, value };
}

/** The host members as functions whose calls cross the port; each `member` is a dotted path such as `claims.take`. */
function hostProxy(port: NonNullable<typeof parentPort>, members: string[]): Record<string, unknown> {
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let seq = 0;
  let closed = false;
  port.on('close', () => {
    closed = true;
    for (const waiting of pending.values()) waiting.reject(new Error('the plugin host closed'));
    pending.clear();
  });
  port.on('message', (reply: KitRequest) => {
    if (reply.type !== 'host-result' && reply.type !== 'host-error') return;
    const waiting = pending.get(reply.seq);
    pending.delete(reply.seq);
    if (reply.type === 'host-result') waiting?.resolve(reply.value);
    else waiting?.reject(Object.assign(new Error(reply.message), reply.code === undefined ? {} : { code: reply.code }));
  });
  const host: Record<string, unknown> = {};
  for (const member of members) {
    const path = member.split('.');
    const last = path.pop();
    if (last === undefined) continue;
    let node = host;
    for (const key of path) {
      const next = node[key];
      if (isRecord(next)) node = next;
      else {
        const made: Record<string, unknown> = {};
        node[key] = made;
        node = made;
      }
    }
    node[last] = (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        if (closed) return reject(new Error('the plugin host closed'));
        const next = ++seq;
        pending.set(next, { resolve, reject });
        try {
          port.postMessage({ type: 'host', seq: next, member, args } satisfies KitReply);
        } catch (error) {
          pending.delete(next);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
  }
  return host;
}

async function run(port: NonNullable<typeof parentPort>): Promise<void> {
  const { href, factory, input, capabilities, moduleCapabilities, idMember, hostMembers, project } = workerData as {
    href: string;
    factory: string;
    input: unknown;
    capabilities: string[];
    moduleCapabilities: string[];
    idMember: string;
    hostMembers: string[];
    project?: { id: string; root: string; signal: AbortSignal; topLevel?: true; target?: 'android' };
  };
  const post = (reply: KitReply) => port.postMessage(reply);
  const host = hostMembers.length > 0 ? hostProxy(port, hostMembers) : null;
  let module: Record<string, unknown>;
  try {
    if (typeof nodeModule.registerHooks === 'function')
      nodeModule.registerHooks({
        resolve(specifier, context, next) {
          if (specifier === 'stim' || specifier.startsWith('stim/')) throw new Error(stimImport(specifier));
          return next(specifier, context);
        },
      });
    else register(`data:text/javascript,${encodeURIComponent(NO_STIM_IMPORT)}`);
    const name = href.startsWith(BUILTIN_PREFIX) ? href.slice(BUILTIN_PREFIX.length) : null;
    const builtin = name !== null && Object.hasOwn(BUILTIN_MODULES, name) ? BUILTIN_MODULES[name] : undefined;
    if (name !== null && !builtin) return post({ type: 'failed', message: `no ${href} runs in the kit` });
    const namespace: unknown = builtin ? await builtin() : await import(href);
    const found =
      isRecord(namespace) && !(factory in namespace) && 'default' in namespace ? namespace.default : namespace;
    if (!isRecord(found) || typeof found[factory] !== 'function')
      return post({ type: 'failed', message: `the module does not export ${factory}()` });
    module = found;
  } catch (error) {
    return post({ type: 'failed', message: `the module did not load: ${reason(error)}` });
  }
  let instance: Record<string, unknown>;
  let projectMetadata: { cacheIneligible?: string; buildTool?: string; compilerCache?: 'sccache' } | undefined;
  const projectMethods = new Map<string, Member>();
  try {
    const factoryInput = project
      ? { ...host, root: project.root, signal: project.signal }
      : host && isRecord(input)
        ? { ...input, host }
        : input;
    const made: unknown = await (module[factory] as Member)(factoryInput);
    if (project?.topLevel) {
      if (!isRecord(made)) throw new Error('returned no object');
      for (const name of TOP_LEVEL_MEMBERS) {
        const method = made[name];
        if (isMember(method)) projectMethods.set(name, method.bind(made));
        else if (method !== undefined && name === 'doctor') projectMethods.set(name, notAFunction(name));
        else if (method !== undefined) throw new Error(`${name} is not a function`);
      }
      projectMetadata = {};
      instance = made;
    } else if (project?.target === 'android') {
      const android = isRecord(made) ? made.android : undefined;
      if (!isRecord(android)) throw new Error('returned no android object');
      for (const name of ANDROID_MEMBERS) {
        const method = android[name];
        if (isMember(method)) projectMethods.set(name, method);
        else if (REQUIRED_PROJECT_MEMBERS.includes(name)) throw new Error(`android has no ${name}() function`);
        else if (method !== undefined && name === 'cache') projectMethods.set(name, notAFunction(`android.cache`));
        else if (method !== undefined) throw new Error(`android.${name} is not a function`);
      }
      const doctor = isRecord(made) ? made.doctor : undefined;
      if (isMember(doctor)) projectMethods.set(TOP_LEVEL_DOCTOR, doctor.bind(made));
      else if (doctor !== undefined) projectMethods.set(TOP_LEVEL_DOCTOR, notAFunction('doctor'));
      projectMetadata = buildToolMetadata('android', android.buildTool);
      instance = android;
    } else if (project) {
      const ios = isRecord(made) ? made.ios : undefined;
      if (!isRecord(ios)) throw new Error('returned no ios object');
      for (const name of PROJECT_MEMBERS) {
        const method = ios[name];
        if (isMember(method)) projectMethods.set(name, method);
        else if (REQUIRED_PROJECT_MEMBERS.includes(name)) throw new Error(`ios has no ${name}() function`);
        else if (method !== undefined && name === 'cache') projectMethods.set(name, notAFunction(`ios.cache`));
        else if (method !== undefined) throw new Error(`ios.${name} is not a function`);
      }
      const doctor = isRecord(made) ? made.doctor : undefined;
      if (isMember(doctor)) projectMethods.set(TOP_LEVEL_DOCTOR, doctor.bind(made));
      else if (doctor !== undefined) projectMethods.set(TOP_LEVEL_DOCTOR, notAFunction('doctor'));
      const { offload } = ios;
      if (offload !== undefined && !isRecord(offload)) throw new Error('ios.offload is not an object');
      for (const name of offload ? OFFLOAD_MEMBERS : []) {
        const method = offload?.[name];
        if (isMember(method)) projectMethods.set(`offload.${name}`, method.bind(offload));
        else if (REQUIRED_OFFLOAD_MEMBERS.includes(name)) throw new Error(`ios.offload has no ${name}() function`);
        else if (method !== undefined) throw new Error(`ios.offload.${name} is not a function`);
      }
      const { cacheIneligible, compilerCache } = ios;
      if (cacheIneligible !== undefined && typeof cacheIneligible !== 'string')
        throw new Error('ios.cacheIneligible is not a string');
      projectMetadata = {
        ...(cacheIneligible === undefined ? {} : { cacheIneligible }),
        ...buildToolMetadata('ios', ios.buildTool),
        ...(compilerCache === 'sccache' ? { compilerCache } : {}),
      };
      instance = ios;
    } else if (factory === 'available') {
      if (typeof module.id !== 'string' || !Array.isArray(module.platforms) || module.platforms.length === 0)
        return post({
          type: 'failed',
          message: 'the agent-driver module must export id and a non-empty platforms array',
        });
      instance = module;
    } else {
      if (!isRecord(made) || typeof made[idMember] !== 'string')
        return post({ type: 'failed', message: `${factory}() did not return an object with a string ${idMember}` });
      instance = made;
      const malformed = capabilities.find(
        (name) => instance[name] !== undefined && typeof instance[name] !== 'function',
      );
      if (malformed)
        return post({ type: 'failed', message: `${factory}() returned a ${malformed} that is not a function` });
    }
    post({
      type: 'ready',
      id: project ? project.id : (instance[idMember] as string),
      moduleId: typeof module.id === 'string' ? module.id : null,
      members: project
        ? [...projectMethods.keys()]
        : capabilities.filter((name) => typeof instance[name] === 'function'),
      moduleMembers: moduleCapabilities.filter((name) => typeof lookup(module, name).value === 'function'),
      ...(projectMetadata === undefined ? {} : { project: projectMetadata }),
    });
  } catch (error) {
    return post({ type: 'failed', message: `${factory}() failed: ${reason(error)}` });
  }

  const stops = new Map<number, () => void>();
  port.on('message', async (request: KitRequest) => {
    if (request.type === 'host-result' || request.type === 'host-error') return;
    const { seq } = request;
    try {
      if (request.type === 'unsubscribe') {
        stops.get(request.target)?.();
        stops.delete(request.target);
        return post({ type: 'result', seq, value: null });
      }
      const onModule = request.type === 'call' && request.module === true;
      if (onModule && !moduleCapabilities.includes(request.member))
        throw new Error(`${request.member} is not a module capability of this kind`);
      const { owner, value: member } = onModule
        ? lookup(module, request.member)
        : { owner: instance, value: project ? projectMethods.get(request.member) : instance[request.member] };
      if (typeof member !== 'function') throw new Error(`the plugin has no ${request.member}()`);
      if (request.type === 'subscribe') {
        const stop: unknown = member.call(instance, (value: unknown) => {
          try {
            post({ type: 'event', seq, value });
          } catch (error) {
            post({ type: 'error', seq, message: reason(error) });
          }
        });
        if (typeof stop !== 'function') throw new Error(`${request.member}() did not return a function that stops it`);
        stops.set(seq, stop as () => void);
        return post({ type: 'result', seq, value: null });
      }
      const value: unknown = await member.apply(owner, request.args);
      post({ type: 'result', seq, value: !project && value === undefined ? null : value });
    } catch (error) {
      post({ type: 'error', seq, message: fullMessage(error), ...errorCode(error) });
    }
  });
}

if (parentPort && workerData?.stimKit === true) void run(parentPort);
