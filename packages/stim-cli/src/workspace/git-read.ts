import type { ChildProcess } from 'node:child_process';
import { isAbsolute, sep } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-error.ts';
import { ambientContext, ambientEnv, getExecutor, isTimeoutError, type Executor } from '../exec.ts';
import {
  combineSignals,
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

interface GitRevParseCacheEntry {
  executor: Executor;
  settled?: string;
  inFlight?: {
    flight: SharedFlight<string | null>;
    timeoutMs: number | undefined;
    timeoutThrows: boolean;
  };
}

function cwdKey(cwd: string): string {
  return isAbsolute(cwd) ? cwd : `${process.cwd()}\0${cwd}`;
}

function envPart(value: string | undefined): string {
  return value === undefined ? '0' : `1${value}`;
}

function gitEnvKey(env: NodeJS.ProcessEnv): string {
  const base = [
    envPart(env.PATH),
    envPart(env.PATHEXT),
    envPart(env.HOME),
    envPart(env.USERPROFILE),
    envPart(env.XDG_CONFIG_HOME),
  ];
  const extra = Object.keys(env)
    .filter((key) => key.startsWith('GIT_') && env[key] !== undefined)
    .toSorted()
    .map((key) => `${key}=${env[key]}`);
  return [...base, ...extra].join('\0');
}

function cacheKey(dir: string, args: readonly string[], env: NodeJS.ProcessEnv, untrimmed: boolean): string {
  return [dir, untrimmed ? '1' : '0', gitEnvKey(env), ...args].join('\0');
}

/** Synchronous `git rev-parse` query memoized within the active operation scope. */
export function cachedGitRevParseSync(cwd: string, args: readonly string[]): string | null {
  const scope = operationCacheScope(ambientContext());
  if (!scope) return gitQuiet(cwd, args);

  const executor = getExecutor();
  const key = cacheKey(cwdKey(cwd), args, ambientEnv(), false);
  const map = gitRevParseCacheMap<GitRevParseCacheEntry>(scope);
  const existing = map.get(key);
  if (existing && existing.executor === executor && existing.settled !== undefined) return existing.settled;

  const out = gitQuiet(cwd, args);
  if (out !== null) map.set(key, { executor, settled: out });
  return out;
}

async function runGitRevParseAsync(
  cwd: string,
  args: readonly string[],
  options: GitRevParseAsyncOptions,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  try {
    return await gitAsync(cwd, args, {
      ...(options.env ? { env: childEnvironment(options.env).env, inheritEnv: false } : {}),
      signal,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      killSignal: 'SIGKILL',
      declareFor: options.declareFor,
      untrimmed: options.untrimmed,
    });
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    signal?.throwIfAborted();
    if (options.timeoutThrows && isTimeoutError(error)) throw error;
    options.onReadFailure?.(error);
    return null;
  }
}

/** Asynchronous `git rev-parse` query memoized within the active operation scope with abort-safe flight sharing. */
export async function cachedGitRevParseAsync(
  cwd: string,
  args: readonly string[],
  options: GitRevParseAsyncOptions = {},
): Promise<string | null> {
  const context = options.declareFor ?? ambientContext();
  const callerSignal = combineSignals(options.signal, reportSignal(context));
  callerSignal?.throwIfAborted();

  const scope = operationCacheScope(context);
  if (!scope) return runGitRevParseAsync(cwd, args, options, callerSignal);

  const executor = getExecutor();
  const env = options.env ?? ambientEnv();
  const key = cacheKey(cwdKey(cwd), args, env, Boolean(options.untrimmed));
  const map = gitRevParseCacheMap<GitRevParseCacheEntry>(scope);
  const existing = map.get(key);
  if (existing && existing.executor === executor) {
    if (existing.settled !== undefined) return existing.settled;
    if (
      existing.inFlight &&
      !options.onReadFailure &&
      existing.inFlight.timeoutMs === options.timeoutMs &&
      existing.inFlight.timeoutThrows === Boolean(options.timeoutThrows)
    ) {
      return joinSharedFlight(existing.inFlight.flight, callerSignal, () => {
        if (map.get(key) === existing) map.delete(key);
      });
    }
  }

  const entry: GitRevParseCacheEntry = { executor };
  const flight = startSharedFlight(
    (flightSignal) => runGitRevParseAsync(cwd, args, options, flightSignal),
    Boolean(callerSignal),
  );
  entry.inFlight = {
    flight,
    timeoutMs: options.timeoutMs,
    timeoutThrows: Boolean(options.timeoutThrows),
  };
  map.set(key, entry);
  void flight.promise.then(
    (value) => {
      if (map.get(key) !== entry) return undefined;
      entry.inFlight = undefined;
      if (value !== null) entry.settled = value;
      else map.delete(key);
      return undefined;
    },
    () => {
      if (map.get(key) === entry) map.delete(key);
      return undefined;
    },
  );
  return joinSharedFlight(flight, callerSignal, () => {
    if (map.get(key) === entry) map.delete(key);
  });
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
