import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { workspaceName, type StimContext } from '@stim-cli/core';
import { operationState } from './operation-state.ts';
import { describeNativeRunHolder, NATIVE_RUN_LOCK } from './native-run.ts';
import { fenceDeclaredSpawns } from './spawn-claims.ts';
import {
  withWorkspaceProcessLock,
  workspaceProcessLockError,
  workspaceProcessLockPath,
} from './workspace-process-lock.ts';
import { ClaimUnavailableError, releaseClaim, tryAcquireClaim, type ClaimHandle } from '../ownership-claim.ts';
import { ownStoreEngine } from '../daemon/engine-switch.ts';
import { buildClaimRoot } from '../engine-store/claims.ts';
import { takeLock } from '../engine-store/locks.ts';
import { readManifest } from '../engine-store/store.ts';

const ENGINE_BUSY_REMEDY = 'Wait a few seconds while another Stim command uses or switches the engine';

export async function withFingerprintOwnership<T>(
  context: StimContext,
  root: string,
  work: (claims: ReturnType<typeof fenceDeclaredSpawns>['claims']) => Promise<T>,
  { signal = context.signal, recordChildren = false }: { signal?: AbortSignal; recordChildren?: boolean } = {},
): Promise<T> {
  const engine = ownStoreEngine();
  const engineRoot = engine && buildClaimRoot(engine.root, engine.build);
  let engineClaim: ClaimHandle | null = null;
  if (engine && engineRoot && ![...operationState(context).declaring].some((claim) => claim.root === engineRoot)) {
    let lock: Awaited<ReturnType<typeof takeLock>> = null;
    for (const until = Date.now() + 10_000; !lock && Date.now() < until;) {
      signal.throwIfAborted();
      lock = await takeLock(engine.root, '.lock.sock');
      if (!lock) await new Promise((done) => setTimeout(done, 50));
    }
    if (!lock) throw new ClaimUnavailableError('the engine store is busy', { remedy: ENGINE_BUSY_REMEDY });
    let admissionFailure: { error: unknown } | null = null;
    try {
      signal.throwIfAborted();
      const tree = join(engine.root, engine.build);
      const manifest = readManifest(tree);
      if (!manifest || manifest.build !== engine.build || !existsSync(join(tree, 'dist', 'cli.mjs')))
        throw new ClaimUnavailableError('the selected engine is unavailable', {
          remedy: 'Run stim engine status to check the selected, previous and staged engine builds',
        });
      const attempt = tryAcquireClaim({
        root: engineRoot,
        mode: 'shared',
        label: 'fingerprint engine',
        details: { drained: false },
      });
      if (attempt.pending) releaseClaim(attempt.pending);
      if (!attempt.acquired)
        throw new ClaimUnavailableError('the selected engine claim is busy', {
          claimPath: engineRoot,
          remedy: ENGINE_BUSY_REMEDY,
        });
      engineClaim = attempt.acquired;
    } catch (error) {
      admissionFailure = { error };
    }
    try {
      await lock.release();
    } catch (error) {
      if (engineClaim && !releaseClaim(engineClaim))
        throw new ClaimUnavailableError('could not release the selected engine claim', {
          claimPath: engineClaim.path,
        });
      engineClaim = null;
      throw error;
    }
    if (admissionFailure) throw admissionFailure.error;
  }
  let outcome: { value: T } | { error: unknown };
  try {
    signal.throwIfAborted();
    outcome = { value: await withWorkspaceOwnership(context, root, work, signal, recordChildren) };
  } catch (error) {
    outcome = { error };
  }
  if (engineClaim && !releaseClaim(engineClaim))
    throw new ClaimUnavailableError('could not release the selected engine claim', { claimPath: engineClaim.path });
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

async function withWorkspaceOwnership<T>(
  context: StimContext,
  root: string,
  work: (claims: ReturnType<typeof fenceDeclaredSpawns>['claims']) => Promise<T>,
  signal: AbortSignal,
  recordChildren: boolean,
): Promise<T> {
  const workspace = join(context.home, 'workspaces', workspaceName(root));
  const nativeRoot = workspaceProcessLockPath(workspace, NATIVE_RUN_LOCK, true);
  const run = async (): Promise<T> => {
    signal.throwIfAborted();
    const state = operationState(context);
    // @ref LLP 0007#a-null-child-is-never-recovered-within-one-boot -- a first signal waits for the fence to close
    state.fingerprintFences++;
    try {
      const fence = fenceDeclaredSpawns(context, { recordChildren: recordChildren && process.platform !== 'win32' });
      let failure: unknown;
      try {
        return await work(fence.claims);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'reportCleanup' in error) failure = error;
        throw error;
      } finally {
        await fence.finish(failure);
      }
    } finally {
      if (--state.fingerprintFences === 0 && state.resumeExit?.()) await new Promise<never>(() => {});
    }
  };
  if ([...operationState(context).declaring].some((claim) => claim.root === nativeRoot)) return run();
  return withWorkspaceProcessLock(workspace, NATIVE_RUN_LOCK, run, {
    external: true,
    signal,
    waitMs: 0,
    onHeld: (holder) => {
      throw Object.assign(
        new Error(
          `The native-run lock for ${root} is held by ${describeNativeRunHolder(holder, Date.now())}, so Stim cannot fingerprint it now.`,
        ),
        { code: 'STIM_LOCK_REFUSED', remedy: 'Run the command again after it finishes.' },
      );
    },
    declareSpawnsFor: context,
    ownerPurpose: 'fingerprint evaluation',
  });
}

/** The refusal a fingerprint gives while another Stim operation holds the workspace's native-run lock, or null for any other error. */
export function nativeRunBusy(error: unknown): { message: string; remedy: string } | null {
  return error instanceof Error &&
    workspaceProcessLockError(error) === 'refused' &&
    'remedy' in error &&
    typeof error.remedy === 'string'
    ? { message: error.message, remedy: error.remedy }
    : null;
}
