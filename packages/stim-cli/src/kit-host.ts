import { kindError, projectPlugin } from '@stim-cli/core/plugin-loader';
import type { PluginKind } from '@stim-cli/core/state';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transferableAbortController } from 'node:util';
import { Worker } from 'node:worker_threads';
import type { KitReply, KitRequest } from './kit-worker.ts';
import { BUILTIN_PREFIX, builtinPlugin } from './plugin-builtins.ts';
import { spawnEntry } from './spawn-entry.ts';

const LOAD_TIMEOUT_MS = 10_000;
const PROJECT_TIMEOUT_MS = 30_000;

/** A plugin module's instance in a worker thread; every argument and result crosses a `MessagePort`. */
export interface KitWorker {
  id: string;
  /** The module's own `id` export, when it is a string. */
  moduleId: string | null;
  /** The capabilities the instance has, of those asked for. */
  members: string[];
  /** The module-level capabilities the module has, of those asked for, as dotted paths such as `client.access`. */
  moduleMembers: string[];
  project?: { cacheIneligible?: string; buildTool?: string };
  /** Calls an instance member. A rejection keeps the thrown error's message and its string `code`. */
  call(member: string, ...args: unknown[]): Promise<unknown>;
  /** Calls a module-level member by its dotted path. */
  callModule(member: string, ...args: unknown[]): Promise<unknown>;
  /** Calls the member with a listener whose values arrive as messages; the result stops it. */
  subscribe(member: string, listener: (value: unknown) => void): Promise<() => Promise<void>>;
  /** Why an event the module emitted could not cross the thread boundary. */
  failures: string[];
  /** Whether the worker has stopped: it was terminated, aborted or exited, or a project member call ran past its limit. */
  readonly ended: boolean;
  terminate(): Promise<void>;
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The dotted paths of the functions in `host`, by own properties. */
function hostMembers(host: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(host).flatMap(([key, value]) =>
    typeof value === 'function' ? [`${prefix}${key}`] : isRecord(value) ? hostMembers(value, `${prefix}${key}.`) : [],
  );
}

function callHost(host: Record<string, unknown> | undefined, member: string, args: unknown[]): unknown {
  let value: unknown = host;
  for (const key of member.split('.')) value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  if (typeof value !== 'function') throw new Error(`the host has no ${member}()`);
  return Reflect.apply(value, undefined, args);
}

/**
 * Where the kit worker loads `reference` from, once its manifest declares `version` of `kind`: a package name or path
 * resolved from `baseDir`, or `builtin:<name>` for a plugin this Stim bundles.
 */
export async function kitModuleHref(
  reference: string,
  baseDir: string,
  kind: PluginKind,
  version: number,
): Promise<{ href: string } | { unavailable: string }> {
  if (reference.startsWith(BUILTIN_PREFIX)) {
    const builtin = builtinPlugin(reference);
    if (!builtin || builtin.kind !== kind) return { unavailable: `this Stim bundles no ${kind} named ${reference}` };
    return builtin.untested ? { unavailable: `${reference} is not tested: ${builtin.untested}` } : { href: reference };
  }
  const mismatch = await kindError(projectPlugin(reference, baseDir), reference, kind, version);
  if (mismatch) return { unavailable: mismatch };
  return { href: pathToFileURL(createRequire(join(baseDir, 'package.json')).resolve(reference)).href };
}

/**
 * Loads `href` in a worker thread, where a runtime `import 'stim'` fails, and calls its `factory` with `input`.
 * Resolves to `{ unavailable }` with the reason when the module does not load or the factory fails.
 */
export async function startKitWorker({
  href,
  factory,
  input,
  env,
  capabilities = [],
  moduleCapabilities = [],
  idMember = 'id',
  host,
  disposeHost,
  project,
  timeoutMs = project ? PROJECT_TIMEOUT_MS : LOAD_TIMEOUT_MS,
}: {
  href: string;
  factory: string;
  input?: unknown;
  /** The worker's whole `process.env`; nothing of this process's environment reaches the module otherwise. */
  env: NodeJS.ProcessEnv;
  /** The optional members of the kind's contract; one that is present and not a function fails the load. */
  capabilities?: readonly string[];
  /** The module-level members the kit may call, as dotted paths. */
  moduleCapabilities?: readonly string[];
  /** The instance member that holds its string id. */
  idMember?: string;
  /** Engine members the module calls; the factory finds them as `input.host`, and each call crosses the port. */
  host?: Record<string, unknown>;
  /** Aborts and drains project host work on shutdown. For other kits, runs after the worker exits. */
  disposeHost?: () => Promise<string[] | void>;
  /**
   * With `topLevel`, the factory's object gives its top-level members (`doctor` and the output members) and needs no
   * `ios` or `android`. `memberTimeoutMs` as a function is read at each call.
   */
  project?: {
    id: string;
    root: string;
    signal?: AbortSignal;
    memberTimeoutMs?: number | (() => number);
    /** Members whose limit rejects only that call and leaves the worker running. */
    softMembers?: readonly string[];
    topLevel?: true;
    /** The target whose members the factory's object gives; default `ios`. */
    target?: 'ios' | 'android';
  };
  timeoutMs?: number;
}): Promise<KitWorker | { unavailable: string }> {
  const failures: string[] = [];
  let closingHost: Promise<void> | undefined;
  function closeHost(): Promise<void> {
    return (closingHost ??= Promise.resolve()
      .then(disposeHost)
      .then(
        (kept) => void failures.push(...(kept ?? [])),
        (error: unknown) => void failures.push(error instanceof Error ? error.message : String(error)),
      ));
  }
  const controller = project ? transferableAbortController() : undefined;
  if (project?.signal?.aborted) {
    await closeHost();
    return { unavailable: 'the project operation was aborted' };
  }
  let worker: Worker;
  try {
    worker = new Worker(spawnEntry('kit-worker'), {
      env: { ...env },
      stdout: true,
      stderr: true,
      transferList: controller ? [controller.signal] : [],
      workerData: {
        stimKit: true,
        href,
        factory,
        input,
        capabilities,
        moduleCapabilities,
        idMember,
        hostMembers: host ? hostMembers(host) : [],
        project: project && {
          id: project.id,
          root: project.root,
          signal: controller?.signal,
          ...(project.topLevel ? { topLevel: true } : {}),
          ...(project.target === 'android' ? { target: 'android' } : {}),
        },
      },
    });
  } catch (error) {
    if (project) await closeHost();
    return { unavailable: `the input could not be cloned: ${error instanceof Error ? error.message : String(error)}` };
  }
  worker.stdout.pipe(process.stderr, { end: false });
  worker.stderr.pipe(process.stderr, { end: false });
  const pending = new Map<number, Pending>();
  const listeners = new Map<number, (value: unknown) => void>();
  let seq = 0;
  let died: Error | null = null;
  let closing: Promise<void> | undefined;
  const abort = () => void stop(new Error('the project operation was aborted'));

  function stop(error: Error): Promise<void> {
    if (closing) return closing;
    died = error;
    project?.signal?.removeEventListener('abort', abort);
    const rejectPending = () => {
      for (const each of pending.values()) each.reject(error);
      pending.clear();
      listeners.clear();
    };
    if (!project) rejectPending();
    controller?.abort();
    const draining = project ? closeHost() : undefined;
    closing = (async () => {
      try {
        await worker.terminate();
      } catch (terminationError) {
        failures.push(terminationError instanceof Error ? terminationError.message : String(terminationError));
      } finally {
        await (draining ?? closeHost());
        rejectPending();
      }
    })();
    return closing;
  }

  const request = (build: (seq: number) => KitRequest) =>
    new Promise<unknown>((resolve, reject) => {
      if (died) {
        const error = died;
        if (project) void Promise.resolve(closing).then(() => reject(error));
        else reject(error);
        return;
      }
      const next = ++seq;
      let timer: NodeJS.Timeout | undefined;
      const message = build(next);
      pending.set(next, {
        resolve(value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        },
      });
      if (project && message.type === 'call') {
        const limit = project.memberTimeoutMs ?? PROJECT_TIMEOUT_MS;
        const ms = typeof limit === 'function' ? limit() : limit;
        const { member } = message;
        timer = setTimeout(() => {
          const late = new Error(`the call did not finish within ${ms}ms`);
          if (!project.softMembers?.includes(member)) return void stop(late);
          pending.delete(next);
          reject(late);
        }, ms);
      }
      try {
        worker.postMessage(message);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(next);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

  const ready = new Promise<Extract<KitReply, { type: 'ready' | 'failed' }>>((resolve) => {
    worker.on('message', (reply: KitReply) => {
      if (died) return;
      if (reply.type === 'ready' || reply.type === 'failed') return resolve(reply);
      if (reply.type === 'host') {
        void answerHost(reply);
      } else if (reply.type === 'event') {
        listeners.get(reply.seq)?.(reply.value);
      } else if (reply.type === 'result') {
        pending.get(reply.seq)?.resolve(reply.value);
        pending.delete(reply.seq);
      } else if (pending.has(reply.seq)) {
        pending
          .get(reply.seq)
          ?.reject(Object.assign(new Error(reply.message), reply.code === undefined ? {} : { code: reply.code }));
        pending.delete(reply.seq);
      } else {
        failures.push(reply.message);
      }
    });
    const exited = (error: Error) => {
      void stop(error);
      resolve({ type: 'failed', message: died?.message ?? error.message });
    };
    worker.on('error', exited);
    worker.on('exit', (code) => exited(new Error(`the worker exited with code ${code}`)));
  });
  project?.signal?.addEventListener('abort', abort, { once: true });

  async function answerHost({ seq: call, member, args }: Extract<KitReply, { type: 'host' }>): Promise<void> {
    let answer: KitRequest;
    try {
      const value: unknown = await callHost(host, member, args);
      answer = { type: 'host-result', seq: call, value: !project && value === undefined ? null : value };
    } catch (error) {
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
      answer = {
        type: 'host-error',
        seq: call,
        message: error instanceof Error ? error.message : String(error),
        ...(code === undefined ? {} : { code }),
      };
    }
    try {
      worker.postMessage(answer);
    } catch {}
  }
  let timer: NodeJS.Timeout | undefined;
  const first = await Promise.race([
    ready,
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (first === 'timeout' || first.type === 'failed' || died) {
    const error =
      died ??
      new Error(
        first === 'timeout'
          ? `the module did not load within ${timeoutMs}ms`
          : first.type === 'failed'
            ? first.message
            : 'the worker stopped during startup',
      );
    await stop(error);
    return { unavailable: error.message };
  }
  return {
    id: first.id,
    moduleId: first.moduleId,
    members: first.members,
    moduleMembers: first.moduleMembers,
    ...(first.project === undefined ? {} : { project: first.project }),
    failures,
    get ended() {
      return died !== null;
    },
    call: (member, ...args) => request((next) => ({ type: 'call', seq: next, member, args })),
    callModule: (member, ...args) => request((next) => ({ type: 'call', seq: next, member, args, module: true })),
    async subscribe(member, listener) {
      const target = seq + 1;
      listeners.set(target, listener);
      try {
        await request((next) => ({ type: 'subscribe', seq: next, member }));
      } catch (error) {
        listeners.delete(target);
        throw error;
      }
      return async () => {
        listeners.delete(target);
        await request((next) => ({ type: 'unsubscribe', seq: next, target }));
      };
    },
    async terminate() {
      if (project) return stop(new Error('the worker was terminated'));
      await worker.terminate();
      await closeHost();
    },
  };
}
