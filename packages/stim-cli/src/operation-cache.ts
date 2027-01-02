import { AsyncLocalStorage } from 'node:async_hooks';
import type { StimContext } from '@stim-cli/core';

export interface OperationCacheScope {
  readonly kind: 'operation-cache-scope';
}

const contextScopes = new WeakMap<StimContext, OperationCacheScope>();
const cliScope = new AsyncLocalStorage<OperationCacheScope>();
const gitRevParseCaches = new WeakMap<OperationCacheScope, Map<string, unknown>>();

function createScope(): OperationCacheScope {
  return { kind: 'operation-cache-scope' };
}

/** Runs `fn` inside a single-CLI-invocation cache scope that exits when `fn` settles. */
export function withCliOperationCache<T>(fn: () => T): T {
  return cliScope.run(createScope(), fn);
}

/** The active CLI invocation's cache scope, or undefined outside a CLI run. */
export function currentCliOperationCache(): OperationCacheScope | undefined {
  return cliScope.getStore();
}

/**
 * The operation-scoped cache key for `owner` (or the active CLI invocation when `owner` is omitted), or undefined when
 * no operation scope is active.
 */
export function operationCacheScope(owner: StimContext | undefined): OperationCacheScope | undefined {
  if (owner) {
    let scope = contextScopes.get(owner);
    if (!scope) {
      scope = createScope();
      contextScopes.set(owner, scope);
    }
    return scope;
  }
  return cliScope.getStore();
}

/** Shares `parent`'s operation cache scope with a derived `child` context. */
export function inheritOperationCache(parent: StimContext | OperationCacheScope | undefined, child: StimContext): void {
  if (!parent) return;
  const scope = 'kind' in parent ? parent : operationCacheScope(parent);
  if (scope) contextScopes.set(child, scope);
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

/** Drops any cached `git rev-parse` results for `owner`'s scope. */
export function forgetGitRevParseCache(owner: StimContext | undefined): void {
  const scope = owner ? contextScopes.get(owner) : cliScope.getStore();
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
 * one cancelled caller does not abort other callers sharing the same flight.
 */
export function startSharedFlight<T>(
  run: (signal: AbortSignal) => Promise<T>,
  reportSignal?: AbortSignal,
): SharedFlight<T> {
  const controller = new AbortController();
  const signal = reportSignal ? AbortSignal.any([controller.signal, reportSignal]) : controller.signal;
  let isSettled = false;
  const promise = run(signal).finally(() => {
    isSettled = true;
  });
  promise.catch(() => {});
  return {
    promise,
    waiters: 0,
    abort: (reason) => {
      if (!controller.signal.aborted) controller.abort(reason);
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
