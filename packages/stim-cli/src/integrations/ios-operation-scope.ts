import type { StimContext } from '@stim-cli/core';
import { operationState } from '../engine/operation-state.ts';

export function isProjectPluginFailure(error: unknown): boolean {
  return error instanceof Error && 'projectPluginFailure' in error && error.projectPluginFailure === true;
}

export interface IosOperationScope {
  context: StimContext;
  own(dispose: () => Promise<void>): void;
}

export async function withIosOperationScope<T>(
  context: StimContext,
  run: (scope: IosOperationScope) => Promise<T>,
): Promise<T> {
  const cleanups: (() => Promise<void>)[] = [];
  const drain = () => {
    if (!cleanups.length) return;
    const state = operationState(context);
    state.handled = true;
    state.draining = true;
  };
  context.signal.addEventListener('abort', drain, { once: true });
  try {
    return await run({
      context,
      own(dispose) {
        cleanups.push(dispose);
        if (context.signal.aborted) drain();
      },
    });
  } finally {
    try {
      await Promise.all(cleanups.map((dispose) => dispose()));
    } finally {
      context.signal.removeEventListener('abort', drain);
    }
  }
}

export function scopedIosOperation<Args extends unknown[], T>(
  context: StimContext,
  run: (scope: IosOperationScope, ...args: Args) => Promise<T>,
): (...args: Args) => Promise<T> {
  return (...args) => withIosOperationScope(context, (scope) => run(scope, ...args));
}
