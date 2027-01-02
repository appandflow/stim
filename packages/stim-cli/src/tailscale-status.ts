import type { StimContext } from '@stim-cli/core';
import { isJsonObject } from '@stim-cli/core/state';
import { ambientContext, ambientEnv, getExecutor, isTimeoutError, type Executor } from './exec.ts';
import {
  combineSignals,
  joinSharedFlight,
  operationCacheScope,
  registerScopeCleanup,
  startSharedFlight,
  type OperationCacheScope,
  type SharedFlight,
} from './operation-cache.ts';
import { reportSignal } from './report-runtime.ts';

const MAC_APP_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const STATUS_TIMEOUT_MS = 5000;

export type CliTailscaleStatusProbe =
  | { kind: 'running'; status: Record<string, unknown> }
  | { kind: 'not-running'; raw: Record<string, unknown> | null }
  | { kind: 'unavailable'; reason: string };

export interface TailscaleStatusOptions {
  /** Operation context whose cache scope memoizes this status probe; defaults to the ambient context. */
  context?: StimContext;
  /** Bypass any operation-scoped cached probe and query Tailscale fresh. */
  fresh?: boolean;
}

type SettledTailscaleStatusProbe = Extract<CliTailscaleStatusProbe, { kind: 'running' }>;

interface TailscaleStatusCacheEntry {
  executor: Executor;
  settled?: SettledTailscaleStatusProbe;
  inFlight?: SharedFlight<CliTailscaleStatusProbe>;
}

const statusCaches = new WeakMap<OperationCacheScope, Map<string, TailscaleStatusCacheEntry>>();

function envPart(value: string | undefined): string {
  return value === undefined ? '0' : `1${value}`;
}

function tailscaleCacheKey(env: NodeJS.ProcessEnv): string {
  const base = [
    envPart(env.PATH),
    envPart(env.PATHEXT),
    envPart(env.HOME),
    envPart(env.USERPROFILE),
    envPart(env.XDG_RUNTIME_DIR),
    envPart(env.TERM),
  ];
  const extra = Object.keys(env)
    .filter((key) => (key.startsWith('TS_') || key.startsWith('TAILSCALE_')) && env[key] !== undefined)
    .toSorted()
    .map((key) => `${key}=${env[key]}`);
  return [...base, ...extra].join('\0');
}

function cacheMap(scope: OperationCacheScope): Map<string, TailscaleStatusCacheEntry> {
  let map = statusCaches.get(scope);
  if (!map) {
    map = new Map();
    statusCaches.set(scope, map);
    registerScopeCleanup(scope, () => statusCaches.delete(scope));
  }
  return map;
}

/** Drops any operation-scoped cached Tailscale status for `context` so the next read probes Tailscale fresh. */
export function forgetTailscaleStatus(context?: StimContext): void {
  const scope = operationCacheScope(context ?? ambientContext());
  if (scope) statusCaches.get(scope)?.clear();
}

export function parseJson(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    return null;
  }
}

function runningTailscaleStatus(status: unknown): unknown {
  return isJsonObject(status) && status.BackendState === 'Running' ? status : null;
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return true;
  return /ENOENT|not found/i.test(String(error));
}

function statusFromOutput(output: string): CliTailscaleStatusProbe {
  const parsed = parseJson(output);
  if (!isJsonObject(parsed)) {
    return { kind: 'unavailable', reason: '`tailscale status --json` printed output that is not JSON' };
  }
  if (typeof parsed.BackendState !== 'string') {
    return { kind: 'unavailable', reason: '`tailscale status --json` printed no BackendState' };
  }
  if (parsed.BackendState !== 'Running') return { kind: 'not-running', raw: parsed };
  return { kind: 'running', status: parsed };
}

function failureReason(error: unknown): string {
  if (isTimeoutError(error)) return '`tailscale status --json` failed: it timed out';
  const stderr =
    typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr.trim().split('\n')[0]
      : '';
  const detail = stderr || (error instanceof Error ? error.message : String(error)).split('\n')[0] || 'unknown error';
  return `\`tailscale status --json\` failed: ${detail}`;
}

async function probeBinaryAsync(
  binary: string,
  signal?: AbortSignal,
  context?: StimContext,
): Promise<CliTailscaleStatusProbe | 'not-found'> {
  signal?.throwIfAborted();
  let output: string;
  try {
    output = await getExecutor().runFileAsync(binary, ['status', '--json'], {
      timeoutMs: STATUS_TIMEOUT_MS,
      signal,
      ...(context ? { context } : {}),
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (isNotFoundError(error)) return 'not-found';
    if (
      !isTimeoutError(error) &&
      typeof error === 'object' &&
      error !== null &&
      'stdout' in error &&
      typeof error.stdout === 'string' &&
      error.stdout.trim()
    ) {
      const parsed = parseJson(error.stdout);
      if (isJsonObject(parsed) && typeof parsed.BackendState === 'string') {
        return parsed.BackendState === 'Running'
          ? { kind: 'running', status: parsed }
          : { kind: 'not-running', raw: parsed };
      }
    }
    return { kind: 'unavailable', reason: failureReason(error) };
  }
  signal?.throwIfAborted();
  return statusFromOutput(output);
}

async function runProbeTailscaleStatusAsync(
  signal?: AbortSignal,
  context?: StimContext,
): Promise<CliTailscaleStatusProbe> {
  for (const binary of ['tailscale', MAC_APP_TAILSCALE]) {
    const first = await probeBinaryAsync(binary, signal, context);
    if (first === 'not-found') continue;
    if (first.kind !== 'unavailable') return first;
    const retried = await probeBinaryAsync(binary, signal, context);
    return retried === 'not-found' ? first : retried;
  }
  return { kind: 'not-running', raw: null };
}

export async function probeTailscaleStatusAsync(
  signal?: AbortSignal,
  options?: TailscaleStatusOptions,
): Promise<CliTailscaleStatusProbe> {
  const explicitContext = options?.context;
  const context = explicitContext ?? ambientContext();
  const callerSignal = combineSignals(signal, reportSignal(context));
  callerSignal?.throwIfAborted();

  const scope = operationCacheScope(context);
  if (!scope) return runProbeTailscaleStatusAsync(callerSignal, explicitContext);

  const executor = getExecutor();
  const key = tailscaleCacheKey(explicitContext?.env ?? ambientEnv());
  const map = cacheMap(scope);
  if (options?.fresh) {
    map.delete(key);
  } else {
    const existing = map.get(key);
    if (existing && existing.executor === executor) {
      if (existing.settled) return existing.settled;
      if (existing.inFlight) {
        return joinSharedFlight(existing.inFlight, callerSignal, () => {
          if (map.get(key) === existing) map.delete(key);
        });
      }
    }
  }

  const entry: TailscaleStatusCacheEntry = { executor };
  const flight = startSharedFlight(
    (probeSignal) => runProbeTailscaleStatusAsync(probeSignal, explicitContext),
    Boolean(callerSignal),
  );
  entry.inFlight = flight;
  map.set(key, entry);
  void flight.promise.then(
    (probe) => {
      if (map.get(key) !== entry) return undefined;
      entry.inFlight = undefined;
      if (probe.kind === 'running') entry.settled = probe;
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

export function rawTailscaleStatus(options?: Pick<TailscaleStatusOptions, 'fresh'>): unknown {
  const scope = operationCacheScope(ambientContext());
  const executor = getExecutor();
  const key = scope ? tailscaleCacheKey(ambientEnv()) : null;
  const map = scope ? cacheMap(scope) : null;
  if (map && key !== null) {
    if (options?.fresh) {
      map.delete(key);
    } else {
      const existing = map.get(key);
      if (existing && existing.executor === executor && existing.settled) return existing.settled.status;
    }
  }

  for (const binary of ['tailscale', MAC_APP_TAILSCALE]) {
    const output = executor.runFileQuiet(binary, ['status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS });
    if (output !== null) {
      const parsed = parseJson(output);
      if (map && key !== null) {
        const probe = statusFromOutput(output);
        if (probe.kind === 'running') {
          map.set(key, { executor, settled: probe });
        } else if (!map.get(key)?.inFlight) {
          map.delete(key);
        }
      }
      return parsed;
    }
  }
  return null;
}

export function tailscaleStatus(options?: Pick<TailscaleStatusOptions, 'fresh'>): unknown {
  return runningTailscaleStatus(rawTailscaleStatus(options));
}

export async function tailscaleStatusAsync(signal?: AbortSignal, options?: TailscaleStatusOptions): Promise<unknown> {
  const probe = await probeTailscaleStatusAsync(signal, options);
  return probe.kind === 'running' ? probe.status : null;
}

export async function pingPeer(address: string, signal?: AbortSignal): Promise<boolean> {
  for (const binary of ['tailscale', MAC_APP_TAILSCALE]) {
    signal?.throwIfAborted();
    try {
      await getExecutor().runFileAsync(
        binary,
        ['ping', '--c', '1', '--until-direct=false', '--timeout', '4s', address],
        { timeoutMs: 6000, signal },
      );
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      if (!/ENOENT|not found/i.test(String(error))) return false;
    }
  }
  return false;
}

export async function rawTailscaleStatusAsync(
  signal?: AbortSignal,
  options?: TailscaleStatusOptions,
): Promise<unknown> {
  const probe = await probeTailscaleStatusAsync(signal, options);
  if (probe.kind === 'running') return probe.status;
  if (probe.kind === 'not-running') return probe.raw;
  return null;
}
