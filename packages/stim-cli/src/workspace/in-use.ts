import type { StimContext } from '@stim-cli/core';
import {
  hostedNativeRecords,
  parseHostedNativePlacement,
  unreadableHostedNative,
  macosAppState,
  readMacosRecord,
  windowsAppState,
  readWindowsRecord,
  linuxAppState,
  readLinuxRecord,
  checkStorage,
  storageBlocked,
  storedOutputsRoot,
} from '@stim-cli/core/state';
import { macosRuntimeClaim } from '../macos/state.ts';
import { windowsRuntimeClaim } from '../windows/state.ts';
import { apkSimState } from '../apksim/state.ts';
import { linuxRuntimeClaim } from '../linux/state.ts';
import { bundleInstancePids, bundleInstancePidsAsync } from '../macos/instances.ts';
import { existsSync, lstatSync, rmdirSync } from 'node:fs';
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  claimFilesRemoveCommand,
  describeClaimProblem,
  isClaimRefusal,
  isClaimUnavailable,
  readClaimSet,
  type ClaimHolder,
} from '../ownership-claim.ts';
import { describeNativeRunHolder } from '../engine/native-run.ts';
import { listBuildLocks } from '../engine/build-lock.ts';
import { listBuildSlots } from '../engine/build-slots.ts';
import { listTestSlots } from '../engine/test-slots.ts';
import { managedLockHolders } from '../engine/tunnel.ts';
import {
  withWorkspaceProcessLock,
  WorkspaceProcessCleanupError,
  workspaceProcessLockError,
  workspaceProcessLockPath,
} from '../engine/workspace-process-lock.ts';
import { resolveSupervisorTarget } from '../stimd/metro/ownership.ts';
import { isInsideProject } from '../metro.ts';
import { canonicalPath } from '../commands/gc/paths.ts';
import { getProject } from './config.ts';
import { workspaceDir } from './paths.ts';
import { readWorkspaceState } from './workspace-state.ts';
import { readWebRecord, webFacts } from '../web/state.ts';

const NATIVE_RUN = 'native-run';
const NATIVE_RUN_HELD = 'a stim ios, android, share or stop run holds its native-run.lock';

interface InUseChecks {
  supervisor?: boolean;
  devServer?: boolean;
  managedLocks?: boolean;
  hosted?: boolean;
  hostedMacos?: boolean;
  apksim?: boolean;
}

function desktopRuntimeClaimReason(label: string, claimRoot: string): string | null {
  const runtime = readClaimSet(claimRoot);
  if (runtime.live.length) return `its ${label} runtime claim is held`;
  if (runtime.unresolved[0]) return `its ${label} runtime cannot be verified: ${runtime.unresolved[0].reason}`;
  return null;
}

function desktopAppInUseReasons(
  root: string,
  hostedMacos: boolean,
  apksim: boolean,
  bundleInstances: (root: string) => number[],
): string[] {
  const reasons: string[] = [];
  const macos = macosAppState(readMacosRecord(root));
  if (macos?.host) {
    if (hostedMacos) reasons.push(`its macOS app runs on ${macos.host.machine}`);
  } else if (macos?.state === 'running' || macos?.state === 'orphaned' || macos?.build.state === 'running')
    reasons.push('its macOS app or build is running');
  else if (macos?.state === 'unverified' || (!macos && readWorkspaceState(root)?.macos !== undefined))
    reasons.push('its macOS process owner cannot be verified');
  else {
    try {
      const pids = bundleInstances(root);
      if (pids.length) reasons.push(`its macOS app is running (pid ${pids.join(', ')})`);
    } catch (error) {
      reasons.push(`its running macOS apps cannot be listed: ${(error as Error).message}`);
    }
  }
  const windows = windowsAppState(readWindowsRecord(root));
  if (windows?.state === 'running' || windows?.state === 'orphaned' || windows?.build.state === 'running')
    reasons.push('its Windows app or build is running');
  else if (windows?.state === 'unverified' || (!windows && readWorkspaceState(root)?.windows !== undefined))
    reasons.push('its Windows process owner cannot be verified');
  const sim = getProject(root)?.apksim;
  const state = sim && apkSimState(sim);
  if (state === 'unverified' || state === 'orphaned' || (apksim && state === 'running'))
    reasons.push('its APKSim engine may still be running');
  const linux = linuxAppState(readLinuxRecord(root));
  if (linux?.state === 'running' || linux?.state === 'orphaned' || linux?.build.state === 'running')
    reasons.push('its Linux app or build is running');
  else if (linux?.state === 'unverified' || (!linux && readWorkspaceState(root)?.linux !== undefined))
    reasons.push('its Linux process owner cannot be verified');
  for (const [label, claimRoot] of [
    ['macOS', macosRuntimeClaim(root)],
    ['Windows', windowsRuntimeClaim(root)],
    ['Linux', linuxRuntimeClaim(root)],
  ] as const) {
    const reason = desktopRuntimeClaimReason(label, claimRoot);
    if (reason) reasons.push(reason);
  }
  return reasons;
}

function checkoutRootOf(dir: string): string | null {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return null;
  }
}

function sameCheckoutNesting(a: string, b: string): boolean {
  if (a === b) return true;
  if (!isInsideProject(a, b) && !isInsideProject(b, a)) return false;
  const checkout = checkoutRootOf(a);
  return checkout !== null && checkout === checkoutRootOf(b);
}

export function workspaceInUse(
  root: string,
  {
    supervisor = true,
    devServer = true,
    managedLocks = true,
    hosted = true,
    hostedMacos = true,
    apksim = true,
    nativeRun = true,
  }: InUseChecks & { nativeRun?: boolean } = {},
  bundleInstances: (root: string) => number[] = bundleInstancePids,
): string[] {
  const reasons: string[] = [];
  if (supervisor && devServer) {
    const project = getProject(root);
    const target = resolveSupervisorTarget({
      state: readWorkspaceState(root)?.supervisor,
      record: project?.supervisor,
      reservedPort: project?.metroPort,
    });
    if (target.status === 'ours') reasons.push(`its dev server supervisor (pid ${target.pid}) is running`);
    else if (target.status === 'unverified') {
      reasons.push(`its dev server supervisor cannot be verified: ${target.reason ?? 'unknown identity'}`);
    }
    const browser = webFacts(readWebRecord(root));
    if (browser?.status === 'running' || browser?.status === 'orphaned') {
      reasons.push(`its owned Chrome (pid ${browser.record.chromeProcess?.pid}) is running`);
    } else if (browser?.status === 'unverified') reasons.push('its owned Chrome cannot be verified');
  }
  if (supervisor) reasons.push(...desktopAppInUseReasons(root, hostedMacos, apksim, bundleInstances));
  if (nativeRun) {
    const claims = readClaimSet(workspaceProcessLockPath(workspaceDir(root), NATIVE_RUN, true));
    if (claims.live.length) reasons.push(NATIVE_RUN_HELD);
    else if (claims.unresolved[0])
      reasons.push(`its native-run.lock cannot be resolved: ${describeClaimProblem(claims.unresolved[0])}`);
  }
  for (const platform of ['ios', 'android'] as const) {
    for (const [slot, record] of Object.entries(
      hosted ? hostedNativeRecords(readWorkspaceState(root), platform) : {},
    )) {
      const placement = parseHostedNativePlacement(record, platform);
      reasons.push(
        placement
          ? `its ${platform === 'ios' ? 'iOS simulator' : 'Android emulator'} runs on ${placement.machine}`
          : unreadableHostedNative(slot, platform),
      );
    }
  }
  const self = canonicalPath(root);
  for (const [kind, entries] of [
    ['build lock', listBuildLocks()],
    ['build slot', listBuildSlots()],
  ] as const) {
    for (const entry of entries) {
      if (!entry.alive && !entry.unresolved) continue;
      if (entry.projectRoot !== null && canonicalPath(entry.projectRoot) === self) {
        reasons.push(`a ${entry.alive ? 'live' : 'unresolvable'} ${kind} at ${entry.path} names it`);
      }
    }
  }
  for (const slot of listTestSlots()) {
    if (!slot.alive && !slot.unresolved) continue;
    if (slot.projectRoot !== null && sameCheckoutNesting(canonicalPath(slot.projectRoot), self)) {
      reasons.push(`a ${slot.alive ? 'live' : 'unresolvable'} test slot at ${slot.path} runs from ${slot.projectRoot}`);
    }
  }
  if (managedLocks) reasons.push(...managedLockHolders(root));
  return reasons;
}

export async function workspaceInUseAsync(
  root: string,
  checks: InUseChecks & { nativeRun?: boolean } = {},
  signal?: AbortSignal,
  operation?: StimContext,
): Promise<string[]> {
  let instances: number[] | Error;
  try {
    instances = checks.supervisor === false ? [] : await bundleInstancePidsAsync(root, signal, operation);
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    signal?.throwIfAborted();
    instances = error instanceof Error ? error : new Error(String(error));
  }
  signal?.throwIfAborted();
  return workspaceInUse(root, checks, () => {
    if (instances instanceof Error) throw instances;
    return instances;
  });
}

export async function emptyWorkspaceDir(dir: string, signal?: AbortSignal, preserve?: string): Promise<void> {
  signal?.throwIfAborted();
  const stat = await lstat(dir);
  signal?.throwIfAborted();
  if (stat.isSymbolicLink()) {
    // The native-run claim was taken through this link, so its release cannot reach the target
    // afterwards; the target keeps that claim, which reads as free once this process exits.
    await unlink(dir);
    return;
  }
  const stored = storedOutputsRoot();
  if (stored !== null) {
    await checkStorage();
    signal?.throwIfAborted();
    if (!storageBlocked(stored)) await rm(join(stored, basename(dir)), { recursive: true, force: true });
  }
  for (const name of await readdir(dir)) {
    signal?.throwIfAborted();
    if (name !== `${NATIVE_RUN}.lock` && name !== preserve) await rm(join(dir, name), { recursive: true, force: true });
  }
}

export type IdleWorkspaceRun<T> = { ran: true; value: T } | { ran: false; reasons: string[] };

/**
 * Wait while the native-run lock is held by a background pass: a claim that records a purpose and no command, such as
 * a daemon stage or a fingerprint evaluation. Any other holder refuses at once. `remainingMs` is read once per call, so
 * one wait can share its time across several workspaces; `onWait` is called on every poll.
 */
export interface IdleWorkspaceWait {
  remainingMs: () => number;
  onWait: (holder: ClaimHolder) => void;
}

class HeldByRun extends Error {}

export async function withIdleWorkspace<T>(
  root: string,
  fn: () => T | Promise<T>,
  {
    purpose,
    operation,
    signal = operation?.signal,
    wait,
    ...checks
  }: InUseChecks & { purpose: string; signal?: AbortSignal; operation?: StimContext; wait?: IdleWorkspaceWait },
): Promise<IdleWorkspaceRun<T>> {
  let holder: ClaimHolder | undefined;
  const onHeld = (held: ClaimHolder): void => {
    holder = held;
    if (!wait) return;
    if (typeof held.details.command === 'string' || typeof held.details.purpose !== 'string') throw new HeldByRun();
    wait.onWait(held);
  };
  try {
    return await withWorkspaceProcessLock(
      workspaceDir(root),
      NATIVE_RUN,
      async (): Promise<IdleWorkspaceRun<T>> => {
        const reasons = signal
          ? await workspaceInUseAsync(root, { ...checks, nativeRun: false }, signal, operation)
          : workspaceInUse(root, { ...checks, nativeRun: false });
        if (reasons.length) return { ran: false, reasons };
        return { ran: true, value: await fn() };
      },
      {
        external: true,
        waitMs: wait?.remainingMs() ?? 0,
        ownerPurpose: purpose,
        signal,
        declareSpawnsFor: operation,
        onHeld,
      },
    );
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    signal?.throwIfAborted();
    if (error instanceof HeldByRun || workspaceProcessLockError(error))
      return {
        ran: false,
        reasons: [
          holder ? `${describeNativeRunHolder(holder, Date.now())} holds its native-run.lock` : NATIVE_RUN_HELD,
        ],
      };
    if (isClaimRefusal(error) || isClaimUnavailable(error)) {
      return {
        ran: false,
        reasons: [
          isClaimRefusal(error)
            ? `its native-run.lock cannot be taken: ${error.reason}; the claim is at ${error.claimPath}. If nothing is using it, run: ${error.blockingFile ? error.removeCommand : claimFilesRemoveCommand(error.claimPath)}`
            : `its native-run.lock cannot be taken: ${error.reason}`,
        ],
      };
    }
    throw error;
  } finally {
    try {
      const dir = workspaceDir(root);
      if (!lstatSync(dir).isSymbolicLink()) rmdirSync(dir);
    } catch {}
  }
}
