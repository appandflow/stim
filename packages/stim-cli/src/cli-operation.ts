import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ambientContext, configDir, withAmbientContext, type StimContext } from '@stim-cli/core';
import { runId } from '@stim-cli/core/state';
import { operationState } from './engine/operation-state.ts';

const EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
type Interrupt = keyof typeof EXIT_CODES;

export function verifiedProjectPwd(cwd: string): string | undefined {
  const pwd = process.env.PWD;
  if (pwd && pwd !== cwd && isAbsolute(pwd)) {
    try {
      const physical = realpathSync.native(cwd);
      const normalized = resolve(pwd);
      if (realpathSync.native(pwd) === physical && (normalized === pwd || realpathSync.native(normalized) === physical))
        return normalized;
    } catch {}
  }
  return undefined;
}

/** A CLI context bound to `signal`; when omitted, reuse the current operation or create a fresh CLI context. */
export function processContext(
  projectRoot: string,
  signal?: AbortSignal,
  output: StimContext['output'] = (stream, text) => {
    process[stream].write(text);
  },
): StimContext {
  if (!signal) {
    const current = ambientContext();
    if (current) return current;
    signal = new AbortController().signal;
  }
  return {
    home: configDir(),
    buildCache: process.env.STIM_BUILD_CACHE || null,
    projectRoot,
    env: process.env,
    cwd: process.cwd(),
    runId: runId(),
    signal,
    output,
  };
}

export interface ProcessOperation {
  context: StimContext;
  /**
   * Cancel the operation as `interrupt` would. A second cancel skips an active managed compiler's grace period
   * and lets its cleanup finish. Otherwise a second cancel or an undrained first cancel ends the process at once.
   */
  cancel(interrupt: Interrupt): void;
  /** The exit code a received interrupt asks for, or null. */
  interrupted(): number | null;
  /**
   * Route this process's `SIGINT` and `SIGTERM`, and `SIGHUP` when the operation was created with `hangup`, to `cancel`,
   * and run its exit cleanups on any exit, until `dispose`.
   */
  listen(): void;
  dispose(): void;
}

export function processOperation(
  projectRoot: string,
  { hangup = false, output }: { hangup?: boolean; output?: StimContext['output'] } = {},
): ProcessOperation {
  const controller = new AbortController();
  const context = processContext(projectRoot, controller.signal, output);
  let received: Interrupt | null = null;
  const runExitCleanups = () => {
    for (const cleanup of operationState(context).exitCleanups) {
      try {
        cleanup();
      } catch {}
    }
  };
  const exitNow = (code: number) => {
    runExitCleanups();
    process.exit(code);
  };
  const onInterrupt = () => operation.cancel('SIGINT');
  const onTerminate = () => operation.cancel('SIGTERM');
  const onHangup = () => operation.cancel('SIGHUP');
  const state = operationState(context);
  state.takesSignals = true;
  state.abortOperation = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const operation: ProcessOperation = {
    context,
    cancel(interrupt) {
      if (received) {
        if (state.compilerEscalation) return state.compilerEscalation.abort();
        return exitNow(EXIT_CODES[received]);
      }
      received = interrupt;
      if (!controller.signal.aborted) controller.abort(interrupt);
      void import('./daemon/client.ts').then(({ cancelCliOp }) => cancelCliOp());
      if (state.draining) return;
      if (state.handled) return exitNow(EXIT_CODES[interrupt]);
      operation.dispose();
      process.kill(process.pid, interrupt);
    },
    interrupted: () => (received ? EXIT_CODES[received] : null),
    listen() {
      process.on('SIGINT', onInterrupt);
      process.on('SIGTERM', onTerminate);
      if (hangup) process.on('SIGHUP', onHangup);
      process.on('exit', runExitCleanups);
    },
    dispose() {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
      process.off('SIGHUP', onHangup);
      process.off('exit', runExitCleanups);
    },
  };
  return operation;
}

/**
 * Run `fn` as this process's operation: `SIGINT` and `SIGTERM`, and `SIGHUP` with `hangup`, cancel it through its
 * context, and the context is
 * also the ambient one for code that is not passed it yet. Returns `fn`'s value and the exit code an interrupt
 * asks for.
 */
export async function runProcessOperation<T>(
  projectRoot: string,
  fn: (context: StimContext) => Promise<T>,
  options: { hangup?: boolean; output?: StimContext['output'] } = {},
): Promise<{ value: T; interrupted: number | null }> {
  const operation = processOperation(projectRoot, options);
  operation.listen();
  try {
    const value = await withAmbientContext(operation.context, () => fn(operation.context));
    return { value, interrupted: operation.interrupted() };
  } catch (error) {
    const interrupted = operation.interrupted();
    if (interrupted === null) throw error;
    if (error === operation.context.signal.reason) throw new CliExit(interrupted);
    if (typeof error === 'object' && error !== null) interruptedFailures.set(error, interrupted);
    throw error;
  } finally {
    operation.dispose();
  }
}

const interruptedFailures = new WeakMap<object, number>();

/** The exit code of the signal that interrupted the operation `error` ended, or null. */
export function interruptedExitCode(error: unknown): number | null {
  return (typeof error === 'object' && error !== null && interruptedFailures.get(error)) || null;
}

export class CliExit extends Error {
  readonly exitCode: number;
  constructor(exitCode: number) {
    super();
    this.exitCode = exitCode;
  }
}

export function exitCli(code = 0): never {
  throw new CliExit(code);
}
