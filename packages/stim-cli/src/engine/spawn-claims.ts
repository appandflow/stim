import type { ChildProcess } from 'node:child_process';
import type { StimContext } from '@stim-cli/core';
import { captureProcessIdentity } from '../process-identity.ts';
import {
  clearClaimChild,
  markClaimChildPending,
  setClaimChild,
  processGroupAlive,
  setClaimChildren,
  type ClaimHandle,
  type ClaimOwner,
} from '../ownership-claim.ts';
import { operationState } from './operation-state.ts';
import { soleReportChild, WorkspaceProcessCleanupError } from './workspace-process-error.ts';

interface PendingFence {
  claim: ClaimHandle;
  fences: number;
  children: Set<Promise<void>>;
  peers: Set<PendingFence>;
  failure: unknown;
  unverified: unknown[];
  records: ClaimOwner[];
  unrecorded: number;
  held: boolean;
  done: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const fences = new Map<string, PendingFence>();
const declaredChildren = new Map<string, Set<Promise<void>>>();
const childRecords = new WeakMap<Promise<void>, ClaimOwner>();
const groupLeaders = new WeakMap<Promise<void>, number>();
const claimKey = (claim: ClaimHandle) => `${claim.path}\0${claim.claimId}`;

function openPeers(claims: Iterable<ClaimHandle>): Set<PendingFence> {
  const peers = new Set<PendingFence>();
  for (const claim of claims)
    for (const peer of fences.get(claimKey(claim))?.peers ?? [])
      if (fences.get(claimKey(peer.claim)) === peer) peers.add(peer);
  return peers;
}

function unfailedPeers(claims: Iterable<ClaimHandle>): PendingFence[] {
  return [...openPeers(claims)].filter((peer) => !peer.failure);
}

// @ref LLP 0007#a-fence-records-every-child-it-starts -- the list is written only once every child the fence started is in it
function recordFence(state: PendingFence): void {
  if (process.platform === 'win32' || state.held || state.unrecorded > 0 || state.records.length === 0)
    markClaimChildPending(state.claim);
  else setClaimChildren(state.claim, state.records);
}

function holdPending(state: PendingFence): void {
  for (const peer of openPeers([state.claim])) {
    peer.held = true;
    try {
      markClaimChildPending(peer.claim);
    } catch {}
  }
}

function finishFence(state: PendingFence): void {
  const peers = [...state.peers].filter((peer) => fences.get(claimKey(peer.claim)) === peer);
  if (peers.some((peer) => peer.fences || peer.children.size)) return;
  let failure = peers.find((peer) => peer.failure)?.failure;
  if (!failure) {
    for (const peer of peers) {
      try {
        clearClaimChild(peer.claim);
      } catch (error) {
        failure = new WorkspaceProcessCleanupError(
          peers.map((item) => item.claim),
          'Cannot clear a pending child marker.',
          'Verify that the operation and all descendants have stopped.',
          error instanceof Error ? error : undefined,
        );
        break;
      }
    }
  }
  const child = failure ? soleReportChild(peers.flatMap((peer) => peer.unverified)) : null;
  for (const peer of peers) {
    if (failure && child) {
      try {
        setClaimChild(peer.claim, child);
      } catch {}
    }
    if (failure) {
      peer.failure ??= failure;
      peer.reject(failure);
    } else {
      fences.delete(claimKey(peer.claim));
      peer.resolve();
    }
  }
}

function followChild(claim: ClaimHandle, settled: Promise<void>): void {
  const key = claimKey(claim);
  let children = declaredChildren.get(key);
  if (!children) declaredChildren.set(key, (children = new Set()));
  children.add(settled);
  const state = fences.get(key);
  for (const peer of state?.peers ?? []) {
    if (fences.get(claimKey(peer.claim)) !== peer || peer.children.has(settled)) continue;
    peer.children.add(settled);
    const record = childRecords.get(settled);
    if (!record) peer.unrecorded++;
    else if (!peer.records.includes(record)) peer.records.push(record);
    if (!peer.failure) {
      try {
        recordFence(peer);
      } catch {}
    }
    void settled.then(
      () => {
        peer.children.delete(settled);
        const leader = groupLeaders.get(settled);
        if (!record && !peer.failure && leader !== undefined && !processGroupAlive(leader)) {
          peer.unrecorded--;
          try {
            recordFence(peer);
          } catch {}
        }
        finishFence(peer);
        return undefined;
      },
      (error: unknown) => {
        peer.children.delete(settled);
        peer.unverified.push(error);
        peer.failure ??= error;
        holdPending(peer);
        finishFence(peer);
        return undefined;
      },
    );
  }
  void settled.then(
    () => {
      children.delete(settled);
      if (!children.size) declaredChildren.delete(key);
      return undefined;
    },
    () => {
      children.delete(settled);
      if (!children.size) declaredChildren.delete(key);
      return undefined;
    },
  );
}

/**
 * Keep every fence open on `claims` unresolvable for a dead owner until the fence finishes, for a child whose descendants
 * can run outside its process group, where its record cannot see them.
 */
export function keepFencesPending(claims: readonly ClaimHandle[]): void {
  for (const peer of openPeers(claims)) {
    peer.held = true;
    markClaimChildPending(peer.claim);
  }
}

export function claimIsFenced(claim: ClaimHandle): boolean {
  return fences.has(claimKey(claim));
}

export function trackClaimActivity(claim: ClaimHandle): { settle: (error?: unknown) => void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const settled = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  for (const peer of unfailedPeers([claim])) markClaimChildPending(peer.claim);
  followChild(claim, settled);
  return { settle: (error) => (error ? reject(error) : resolve()) };
}

export function fenceDeclaredSpawns(context: StimContext): {
  claims: ClaimHandle[];
  finish: (failure?: unknown) => Promise<void>;
} {
  const claims = [...operationState(context).declaring];
  const states: PendingFence[] = [];
  if (!claims.length)
    throw Object.assign(new Error('No ownership claim protects fingerprint evaluation.'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      remedy: 'Run stim doctor, then retry after the workspace is available.',
      reportCleanup: true,
    });
  try {
    for (const claim of claims) {
      const key = claimKey(claim);
      let state = fences.get(key);
      if (state?.failure) throw state.failure;
      if (!state) {
        markClaimChildPending(claim);
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const done = new Promise<void>((yes, no) => {
          resolve = yes;
          reject = no;
        });
        void done.catch(() => {});
        state = {
          claim,
          fences: 0,
          children: new Set(),
          peers: new Set(),
          failure: null,
          unverified: [],
          records: [],
          unrecorded: 0,
          held: false,
          done,
          resolve,
          reject,
        };
        state.peers.add(state);
        fences.set(key, state);
      }
      state.fences++;
      states.push(state);
    }
    const peers = new Set(states.flatMap((state) => [...state.peers]));
    const grew = [...peers].some((state) => state.peers.size !== peers.size);
    const records = [...new Set([...peers].flatMap((state) => state.records))];
    const held = [...peers].some((state) => state.held || (grew && state.unrecorded > 0));
    for (const state of peers) {
      state.peers = peers;
      state.held ||= held;
      if (grew) state.records = [...records];
    }
    const children = new Set(
      [...peers].flatMap((state) =>
        Array.from(state.children).concat(Array.from(declaredChildren.get(claimKey(state.claim)) ?? [])),
      ),
    );
    if (children.size || grew) {
      const unfailed = [...peers].filter((state) => !state.failure);
      for (const state of unfailed) markClaimChildPending(state.claim);
      for (const child of children) followChild(states[0]!.claim, child);
      for (const state of unfailed) recordFence(state);
    }
  } catch (error) {
    const failure = Object.assign(
      new WorkspaceProcessCleanupError(
        claims,
        'Cannot establish pending child ownership.',
        'Verify that the operation and all descendants have stopped.',
        error instanceof Error ? error : undefined,
      ),
      { reportCleanup: true },
    );
    for (const state of states) {
      state.failure ??= failure;
      holdPending(state);
      state.fences--;
      finishFence(state);
    }
    throw failure;
  }
  let finished = false;
  return {
    claims,
    finish: async (failure) => {
      if (!finished) {
        finished = true;
        for (const state of states) {
          if (failure) {
            state.unverified.push(failure);
            holdPending(state);
          }
          state.failure ??= failure;
          state.fences--;
          finishFence(state);
        }
      }
      try {
        await Promise.all(states.map((state) => state.done));
      } catch (error) {
        const remedy =
          error && typeof error === 'object' && 'remedy' in error && typeof error.remedy === 'string'
            ? error.remedy
            : 'Verify that the operation and all descendants have stopped.';
        const unverified = new Set(
          states.flatMap((state) => Array.from(state.peers, (peer) => peer.unverified)).flat(),
        );
        const sole = soleReportChild([...unverified]) !== null;
        throw Object.assign(
          new WorkspaceProcessCleanupError(
            claims,
            'Cannot verify all declared child cleanup.',
            remedy,
            error instanceof Error ? error : undefined,
            sole,
          ),
          { reportCleanup: true },
        );
      }
    },
  };
}

/**
 * Record every child `context`'s operation later starts through `spawnDeclared` on `claim` until
 * `stopDeclaringSpawnsOn(context, claim)`.
 */
export function declareSpawnsOn(context: StimContext | undefined, claim: ClaimHandle | null | undefined): void {
  if (claim) operationState(context).declaring.add(claim);
}

export function stopDeclaringSpawnsOn(context: StimContext | undefined, claim: ClaimHandle | null | undefined): void {
  if (claim) operationState(context).declaring.delete(claim);
}

/**
 * Start a child that every claim `context`'s operation passed to `declareSpawnsOn` records until it exits. The child keeps
 * the caller's process group, so a terminal interrupt still reaches it; the claim follows the child
 * itself. A claim that cannot be marked stops the spawn rather than letting it run unprotected. A claim
 * records one child, so declared spawns must not overlap unless protected by a pending fence. `until: 'close'` also holds the declaration
 * while a launcher's child retains its stdio pipes after the launcher exits. A promise holds the declaration until
 * cleanup resolves; a rejection keeps the child record for recovery.
 */
export function spawnDeclared(
  context: StimContext | undefined,
  spawn: () => ChildProcess,
  {
    until = 'exit',
    forwardInterrupt = true,
  }: { until?: 'exit' | 'close' | Promise<void>; forwardInterrupt?: boolean } = {},
): ChildProcess {
  const { declaring, running, refusal } = operationState(context);
  if (refusal !== null) throw new Error(refusal);
  const claims = [...declaring];
  if (claims.length === 0) return spawn();
  const fenced = unfailedPeers(claims);
  const forget = () => {
    for (const claim of claims) {
      if (fences.has(claimKey(claim))) continue;
      try {
        clearClaimChild(claim);
      } catch {}
    }
  };
  const unspawned = () => {
    forget();
    for (const peer of fenced) {
      try {
        recordFence(peer);
      } catch {}
    }
  };
  let child: ChildProcess;
  try {
    for (const claim of claims) if (!fences.has(claimKey(claim))) markClaimChildPending(claim);
    for (const peer of fenced) markClaimChildPending(peer.claim);
    child = spawn();
  } catch (error) {
    unspawned();
    throw error;
  }
  const pid = child.pid;
  if (pid === undefined) {
    unspawned();
    return child;
  }
  if (forwardInterrupt) running.add(child);
  const captured = captureProcessIdentity(pid);
  if (captured.ok) {
    for (const claim of claims) {
      if (fences.has(claimKey(claim))) continue;
      try {
        setClaimChild(claim, { pid, processToken: captured.token });
      } catch {}
    }
  }
  const settled = () => {
    running.delete(child);
    forget();
  };
  const completion = typeof until === 'string' ? new Promise<void>((resolve) => child.once(until, resolve)) : until;
  // @ref LLP 0007#a-fence-records-every-child-it-starts -- only a child that leads its own process group is listed
  if (process.platform !== 'win32' && processGroupAlive(pid)) {
    if (captured.ok) childRecords.set(completion, { pid, processToken: captured.token });
    else groupLeaders.set(completion, pid);
  }
  for (const claim of claims) followChild(claim, completion);
  if (typeof until === 'string') child.once(until, settled);
  else void completion.then(settled, () => {});
  return child;
}

/** Refuse every later `spawnDeclared` of `context`'s operation with `reason` until `allowDeclaredSpawns`. */
export function refuseDeclaredSpawns(context: StimContext | undefined, reason: string): void {
  operationState(context).refusal = reason;
}

export function allowDeclaredSpawns(context: StimContext | undefined): void {
  operationState(context).refusal = null;
}

/**
 * Send `signal` to every child `context`'s operation started through `spawnDeclared` that has not exited; returns how
 * many were signalled.
 */
export function signalDeclaredSpawns(context: StimContext | undefined, signal: NodeJS.Signals): number {
  let signalled = 0;
  for (const child of operationState(context).running) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      if (child.kill(signal)) signalled += 1;
    } catch {}
  }
  return signalled;
}
