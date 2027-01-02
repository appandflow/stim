import { AsyncLocalStorage } from 'node:async_hooks';
import type { StimContext } from '@stim-cli/core';
import { ambientContext } from './exec.ts';

export interface OperationCacheScope {
  readonly kind: 'operation-cache-scope';
  closed: boolean;
}

const contextScopes = new WeakMap<StimContext, OperationCacheScope>();
const cliScope = new AsyncLocalStorage<OperationCacheScope | undefined>();
const gitRevParseCaches = new WeakMap<OperationCacheScope, Map<string, unknown>>();
const scopeCleanups = new WeakMap<OperationCacheScope, Set<() => void>>();

function createScope(): OperationCacheScope {
  return { kind: 'operation-cache-scope', closed: false };
}

function closeScope(scope: OperationCacheScope): void {
  scope.closed = true;
  gitRevParseCaches.delete(scope);
  const cleanups = scopeCleanups.get(scope);
  if (cleanups) {
    scopeCleanups.delete(scope);
    for (const cleanup of cleanups) cleanup();
  }
}

/** Registers a callback to drop cached state when `scope` closes. */
export function registerScopeCleanup(scope: OperationCacheScope, cleanup: () => void): void {
  let cleanups = scopeCleanups.get(scope);
  if (!cleanups) {
    cleanups = new Set();
    scopeCleanups.set(scope, cleanups);
  }
  cleanups.add(cleanup);
}

/** Runs `fn` inside a single-CLI-invocation cache scope that closes when `fn` settles. */
export function withCliOperationCache<T>(fn: () => Promise<T>): Promise<T> {
  const scope = createScope();
  return cliScope.run(scope, async () => {
    try {
      return await fn();
    } finally {
      closeScope(scope);
    }
  });
}

/** Runs `fn` outside any inherited CLI-invocation cache scope. */
export function withoutCliOperationCache<T>(fn: () => T): T {
  return cliScope.run(undefined, fn);
}

/** The active CLI invocation's cache scope, or undefined outside a CLI run. */
export function currentCliOperationCache(): OperationCacheScope | undefined {
  const active = cliScope.getStore();
  return active && !active.closed ? active : undefined;
}

/**
 * The operation-scoped cache key for `owner` (or the active CLI invocation when `owner` is omitted), or undefined when
 * no operation scope is active.
 */
export function operationCacheScope(owner: StimContext | undefined): OperationCacheScope | undefined {
  if (owner) {
    let scope = contextScopes.get(owner);
    if (scope?.closed) return undefined;
    if (!scope) {
      scope = createScope();
      contextScopes.set(owner, scope);
    }
    return scope;
  }
  const active = cliScope.getStore();
  return active && !active.closed ? active : undefined;
}

/** Shares `parent`'s operation cache scope with a derived `child` context. */
export function inheritOperationCache(parent: StimContext | OperationCacheScope | undefined, child: StimContext): void {
  if (!parent) return;
  const scope = 'kind' in parent ? parent : operationCacheScope(parent);
  if (scope && !scope.closed) contextScopes.set(child, scope);
}

/** Combines two optional abort signals without allocating when at most one distinct signal is present. */
export function combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a && b && a !== b) return AbortSignal.any([a, b]);
  return a ?? b;
}

/** The per-scope `git rev-parse` cache map, creating one when absent. */
export function gitRevParseCacheMap<T>(scope: OperationCacheScope): Map<string, T> {
  let map = gitRevParseCaches.get(scope);
  if (!map) {
    map = new Map();
    gitRevParseCaches.set(scope, map);
  }
  return map as Map<string, T>;
}

/** Drops any cached `git rev-parse` results for `owner`'s scope (or the ambient context's scope when omitted). */
export function forgetGitRevParseCache(owner: StimContext | undefined): void {
  const target = owner ?? ambientContext();
  const scope = target ? contextScopes.get(target) : cliScope.getStore();
  if (scope) gitRevParseCaches.delete(scope);
}

export interface SharedFlight<T> {
  readonly promise: Promise<T>;
  waiters: number;
  readonly abort: (reason?: unknown) => void;
  readonly settled: () => boolean;
}

/**
 * Starts an in-flight async read whose underlying `AbortSignal` is decoupled from any individual caller's signal so
 * one cancelled caller does not abort other callers sharing the same flight. When `cancellable` is false, the probe
 * receives no signal so callers without cancellation keep direct spawning.
 */
export function startSharedFlight<T>(
  run: (signal: AbortSignal | undefined) => Promise<T>,
  cancellable = true,
): SharedFlight<T> {
  const controller = cancellable ? new AbortController() : undefined;
  let isSettled = false;
  const promise = run(controller?.signal).finally(() => {
    isSettled = true;
  });
  promise.catch(() => {});
  return {
    promise,
    waiters: 0,
    abort: (reason) => {
      if (controller && !controller.signal.aborted) controller.abort(reason);
    },
    settled: () => isSettled,
  };
}

/**
 * Awaits `flight` on behalf of one caller. When `signal` aborts, only this caller rejects; `onLastWaiterAbort` and
 * `flight.abort` run only once every active waiter has detached.
 */
export function joinSharedFlight<T>(
  flight: SharedFlight<T>,
  signal: AbortSignal | undefined,
  onLastWaiterAbort: () => void,
): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) {
    flight.waiters++;
    return flight.promise.finally(() => {
      flight.waiters--;
    });
  }
  flight.waiters++;
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true;
      signal.removeEventListener('abort', onAbort);
      flight.waiters--;
      return true;
    };
    const onAbort = () => {
      if (!finish()) return;
      if (flight.waiters === 0 && !flight.settled()) {
        onLastWaiterAbort();
        flight.abort(signal.reason);
        void flight.promise.then(
          () => {
            reject(signal.reason);
            return undefined;
          },
          (error: unknown) => {
            if (error instanceof Error && ('reportCleanup' in error || error.name === 'WorkspaceProcessCleanupError')) {
              reject(error);
            } else {
              reject(signal.reason);
            }
            return undefined;
          },
        );
        return;
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void flight.promise.then(
      (value) => {
        if (finish()) resolve(value);
        return undefined;
      },
      (error) => {
        if (finish()) reject(error);
        return undefined;
      },
    );
  });
}
