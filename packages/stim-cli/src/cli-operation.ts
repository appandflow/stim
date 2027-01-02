import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ambientContext, configDir, withAmbientContext, type StimContext } from '@stim-cli/core';
import { runId } from '@stim-cli/core/state';
import { operationState } from './engine/operation-state.ts';
import { currentCliOperationCache, inheritOperationCache } from './operation-cache.ts';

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
  env: NodeJS.ProcessEnv = process.env,
): StimContext {
  if (!signal) {
    const current = ambientContext();
    if (current && env === process.env) return current;
    signal = current?.signal ?? new AbortController().signal;
  }
  return {
    home: configDir(),
    buildCache: env.STIM_BUILD_CACHE || null,
    projectRoot,
    env,
    cwd: process.cwd(),
    runId: runId(),
    signal,
    output,
  };
}

export interface ProcessOperation {
  context: StimContext;
  /**
   * Cancel the operation as `interrupt` would. A matching `stim stop` request can defer one SIGINT while a
   * fingerprint fence is open. Otherwise a repeated cancel cuts short an active managed compiler's grace period once
   * so its cleanup can finish, and any further cancel (or a second cancel with no active compiler escalation) ends
   * the process at once, as does an undrained first cancel.
   */
  cancel(interrupt: Interrupt): void;
  /** The exit code a received interrupt asks for, or null. */
  interrupted(): number | null;
  /**
   * Route this process's `SIGINT` and `SIGTERM`, and `SIGHUP` when the operation was created with `hangup`, to `cancel`,
   * and run its exit cleanups on any exit, a `SIGHUP` without `hangup` included, until `dispose`.
   */
  listen(): void;
  dispose(): void;
}

export function processOperation(
  projectRoot: string,
  { hangup = false, output, env }: { hangup?: boolean; output?: StimContext['output']; env?: NodeJS.ProcessEnv } = {},
): ProcessOperation {
  const controller = new AbortController();
  const context = processContext(projectRoot, controller.signal, output, env);
  inheritOperationCache(
    ambientContext() ?? (env === undefined || env === process.env ? currentCliOperationCache() : undefined),
    context,
  );
  let received: Interrupt | null = null;
  let handledStopInterrupt = false;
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
  const onHangup = () => {
    if (hangup) return operation.cancel('SIGHUP');
    operation.dispose();
    runExitCleanups();
    process.kill(process.pid, 'SIGHUP');
  };
  const state = operationState(context);
  state.takesSignals = true;
  state.abortOperation = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const end = (interrupt: Interrupt) => {
    if (state.handled) return exitNow(EXIT_CODES[interrupt]);
    operation.dispose();
    process.kill(process.pid, interrupt);
    // A signal with no default action left to run (another listener took it) would otherwise leave the process parked.
    exitNow(EXIT_CODES[interrupt]);
  };
  state.resumeExit = () => {
    if (!received || state.draining) return false;
    end(received);
    return true;
  };
  const handleStopInterrupt = (interrupt: Interrupt) => {
    if (interrupt !== 'SIGINT' || handledStopInterrupt || state.fingerprintFences === 0 || !state.cancelFromStop?.())
      return false;
    handledStopInterrupt = true;
    return true;
  };
  const operation: ProcessOperation = {
    context,
    cancel(interrupt) {
      if (received) {
        if (handleStopInterrupt(interrupt)) return;
        if (state.compilerEscalation && !state.compilerEscalation.signal.aborted)
          return state.compilerEscalation.abort();
        return exitNow(EXIT_CODES[received]);
      }
      received = interrupt;
      if (!controller.signal.aborted) controller.abort(interrupt);
      handleStopInterrupt(interrupt);
      void import('./daemon/client.ts').then(({ cancelCliOp }) => cancelCliOp());
      if (state.draining || state.fingerprintFences > 0) return;
      end(interrupt);
    },
    interrupted: () => (received ? EXIT_CODES[received] : null),
    listen() {
      process.on('SIGINT', onInterrupt);
      process.on('SIGTERM', onTerminate);
      if (hangup || process.platform !== 'win32') process.on('SIGHUP', onHangup);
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
  options: { hangup?: boolean; output?: StimContext['output']; env?: NodeJS.ProcessEnv } = {},
): Promise<{ value: T; interrupted: number | null }> {
  const operation = processOperation(projectRoot, options);
  operation.listen();
  try {
    const value = await withAmbientContext(operation.context, () => fn(operation.context));
    return { value, interrupted: operation.interrupted() };
  } finally {
    operation.dispose();
  }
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
