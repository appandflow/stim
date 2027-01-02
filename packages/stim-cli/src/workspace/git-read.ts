import type { ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-error.ts';
import { currentOperationContext, currentOperationEnv, getExecutor, isTimeoutError, type Executor } from '../exec.ts';
import {
  gitRevParseCacheMap,
  joinSharedFlight,
  operationCacheScope,
  startSharedFlight,
  type SharedFlight,
} from '../operation-cache.ts';
import { reportSignal } from '../report-runtime.ts';
import { gitAsync, gitQuiet } from './git.ts';

export function childEnvironment(env: NodeJS.ProcessEnv): { env: Record<string, string>; omitEnv: string[] } {
  return {
    env: Object.fromEntries(
      Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
    ),
    omitEnv: Object.keys(process.env).filter((name) => env[name] === undefined),
  };
}

export function killOnAbort(signal: AbortSignal | undefined): (child: ChildProcess) => void {
  return (child) => {
    if (!signal || getExecutor().reportSignal?.()) return;
    if (signal.aborted) return void child.kill('SIGKILL');
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    child.once('close', () => signal.removeEventListener('abort', kill));
  };
}

export interface GitRevParseAsyncOptions {
  timeoutMs?: number;
  timeoutThrows?: boolean;
  onReadFailure?: (error: unknown) => void;
  declareFor?: StimContext;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  untrimmed?: boolean;
}

interface RevParseOutcome {
  value: string | null;
  definiteNull: boolean;
}

interface GitRevParseCacheEntry {
  executor: Executor;
  settled?: RevParseOutcome;
  inFlight?: {
    flight: SharedFlight<RevParseOutcome>;
    timeoutMs: number | undefined;
    timeoutThrows: boolean;
  };
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function gitEnvKey(env: NodeJS.ProcessEnv): string {
  const base = [env.PATH ?? '', env.PATHEXT ?? '', env.HOME ?? '', env.USERPROFILE ?? '', env.XDG_CONFIG_HOME ?? ''];
  const extra = Object.keys(env)
    .filter((key) => key.startsWith('GIT_'))
    .toSorted()
    .map((key) => `${key}=${env[key] ?? ''}`);
  return [...base, ...extra].join('\0');
}

function cacheKey(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, untrimmed: boolean): string {
  return [canonicalDir(cwd), untrimmed ? '1' : '0', gitEnvKey(env), ...args].join('\0');
}

/** Synchronous `git rev-parse` query memoized within the active operation scope. */
export function cachedGitRevParseSync(cwd: string, args: readonly string[]): string | null {
  const context = currentOperationContext();
  const scope = operationCacheScope(context);
  const executor = getExecutor();
  const key = scope ? cacheKey(cwd, args, currentOperationEnv(context), false) : null;
  const map = scope ? gitRevParseCacheMap<GitRevParseCacheEntry>(scope) : null;
  if (map && key !== null) {
    const existing = map.get(key);
    if (existing && existing.executor === executor && existing.settled) {
      return existing.settled.value;
    }
  }
  const out = gitQuiet(cwd, args);
  if (map && key !== null && out !== null) {
    map.set(key, { executor, settled: { value: out, definiteNull: false } });
  }
  return out;
}

async function runGitRevParseAsync(
  cwd: string,
  args: readonly string[],
  options: GitRevParseAsyncOptions,
  signal: AbortSignal | undefined,
): Promise<RevParseOutcome> {
  try {
    const out = await gitAsync(cwd, args, {
      ...(options.env ? childEnvironment(options.env) : {}),
      signal,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      killSignal: 'SIGKILL',
      declareFor: options.declareFor,
      untrimmed: options.untrimmed,
    });
    return { value: out, definiteNull: false };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    signal?.throwIfAborted();
    if (options.timeoutThrows && isTimeoutError(error)) throw error;
    options.onReadFailure?.(error);
    return { value: null, definiteNull: !isTimeoutError(error) };
  }
}

/** Asynchronous `git rev-parse` query memoized within the active operation scope with abort-safe flight sharing. */
export async function cachedGitRevParseAsync(
  cwd: string,
  args: readonly string[],
  options: GitRevParseAsyncOptions = {},
): Promise<string | null> {
  const context = currentOperationContext(options.declareFor);
  const report = reportSignal(context);
  options.signal?.throwIfAborted();
  report?.throwIfAborted();

  const scope = operationCacheScope(context);
  if (!scope) {
    const outcome = await runGitRevParseAsync(cwd, args, options, options.signal ?? report);
    return outcome.value;
  }

  const executor = getExecutor();
  const env = options.env ?? currentOperationEnv(context);
  const key = cacheKey(cwd, args, env, Boolean(options.untrimmed));
  const map = gitRevParseCacheMap<GitRevParseCacheEntry>(scope);
  const existing = map.get(key);
  if (existing && existing.executor === executor) {
    if (existing.settled) {
      if (existing.settled.value !== null) return existing.settled.value;
      if (existing.settled.definiteNull && !options.timeoutThrows && !options.onReadFailure) return null;
    }
    if (
      existing.inFlight &&
      !options.onReadFailure &&
      existing.inFlight.timeoutMs === options.timeoutMs &&
      existing.inFlight.timeoutThrows === Boolean(options.timeoutThrows)
    ) {
      const outcome = await joinSharedFlight(existing.inFlight.flight, options.signal, () => {
        if (map.get(key) === existing) map.delete(key);
      });
      return outcome.value;
    }
  }

  const entry: GitRevParseCacheEntry = { executor };
  const flight = startSharedFlight((flightSignal) => runGitRevParseAsync(cwd, args, options, flightSignal), report);
  entry.inFlight = {
    flight,
    timeoutMs: options.timeoutMs,
    timeoutThrows: Boolean(options.timeoutThrows),
  };
  map.set(key, entry);
  void flight.promise.then(
    (outcome) => {
      if (map.get(key) !== entry) return undefined;
      entry.inFlight = undefined;
      if (outcome.value !== null || outcome.definiteNull) entry.settled = outcome;
      else map.delete(key);
      return undefined;
    },
    () => {
      if (map.get(key) === entry) map.delete(key);
      return undefined;
    },
  );
  const outcome = await joinSharedFlight(flight, options.signal, () => {
    if (map.get(key) === entry) map.delete(key);
  });
  return outcome.value;
}

/** `git rev-parse <args>` in `cwd` as a native path, or null; Git runs with exactly `env` and dies when `signal` aborts. */
export function gitPath(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | null> {
  return cachedGitRevParseAsync(cwd, ['rev-parse', ...args], { env, signal }).then(
    (out) => {
      const path = out?.trim();
      if (!path) return null;
      return sep === '/' ? path : path.replaceAll('/', sep);
    },
    () => null,
  );
}
