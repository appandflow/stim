import { stopOwnedProcess } from '../engine/spawn-owned.ts';
import { createConnection } from 'node:net';
import { apkSimSocket, assertOwnedApkSim, ownedApkSimExists } from '../apksim/state.ts';
import type { StimContext } from '@stim-cli/core';
import { declareSpawnsOn, stopDeclaringSpawnsOn } from '../engine/spawn-claims.ts';
import { rm } from 'node:fs/promises';
import { cancellableSleep } from '../cancellation.ts';
import { withWorkspaceStateLockAsync } from '../workspace/workspace-state.ts';
import { agentDeviceDaemon } from './activity.ts';
import { closeOwnedDeviceSessions, stopAgentDeviceDaemon } from './agent-device-cleanup.ts';
import { deviceSlotPlatforms, projectDeviceSlots } from './device-slots.ts';
import { recordDeferredShutdown } from './deferred-shutdown.ts';
import {
  forgetCreatedDevice,
  forgetCreatedDeviceAsync,
  readCreatedDevices,
  recordCreatedDevice,
} from './created-devices.ts';
import { isStimOwnedAvd, isStimOwnedSim } from './device-ownership.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, lstatSync, realpathSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getConfigDir, getProject, loadConfig, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { withWorkspaceProcessLock, WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { pidExists, signalProcessTreeAsync } from '../metro.ts';
import { releaseBrowserPort } from '../named-ports.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { waitForGroupExit, waitForTreeExit } from '../process-group-exit.ts';
import { chromeProcessStateAsync, liveProfileHolder, removeSingletonFiles } from '../web/profile.ts';
import {
  CDP_PORT_LABEL,
  clearWebRecord,
  readWebRecord,
  webClaimRoot,
  webProfileDir,
  type OwnedProcess,
} from '../web/state.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { findAgentDevice, getExecutor } from '../exec.ts';
import { projectAgentDeviceBin } from '../workspace/settings.ts';
import { runOperationFile } from '../engine/operation-exec.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import {
  deleteParkedIosSim,
  deleteIosSim,
  listAllIosSims,
  listAllIosSimsAsync,
  listIosDeviceTypesAsync,
  parkedSimName,
  parseRuntimeVersion,
  renameIosSim,
  resolveOwnedIosSim,
  shutdownIosSim,
  terminateIosApp,
  type IosSimRecord,
  type ResolvedIosSim,
} from './ios.ts';
import {
  assertOwnedAvdStoppedAsync,
  avdPathExists,
  avdStorageExists,
  avdStorageRoots,
  isEmulatorToolAbsent,
  listAdbDevicesAsync,
  listOrphanedAvdDirectories,
  ownedAvdDirectory,
  type OrphanedAvdDirectory,
  resolveOwnedAvdSerial,
  type ResolvedAvdSerial,
  resolveOwnedAvdSerialAsync,
  shutdownAndroidEmulator,
  waitForAndroidEmulatorShutdown,
  deleteAvd,
  ownedAvdMatchesConfiguration,
  ownedAvdSystemImage,
  wipeAvdUserData,
} from './android.ts';
import { keepParkedAfter, parkSim, readParked, removeParkedAfter, type ParkedSim } from './sim-pool.ts';
import { acquireAvdClaim } from './avd-claim.ts';
import {
  claimRemoveCommand,
  clearClaimChild,
  clearFreeClaimSet,
  markClaimChildPending,
  releaseClaim,
  type ClaimHandle,
} from '../ownership-claim.ts';

export interface ParkedDevice {
  udid: string;
  name: string;
  platform?: 'ios' | 'android';
}

export interface TeardownOutcome {
  status: 'torn-down' | 'missing' | 'skipped' | 'failed';
  label?: string;
  kind?: string;
  reason?: string;
  serial?: string | null;
  holders?: string[];
  parked?: ParkedDevice;
  evicted?: ParkedDevice[];
  evictionFailures?: string[];
  parkFallback?: string;
  /** Set when the simulator was left booted: the stim-daemon shuts it down at this time. */
  deferredUntil?: string;
}

export interface ParkRequest {
  slot?: string;
  projectPath: string;
  max: number;
  simslimManaged?: boolean;
  configuration?: string;
  appId?: string | null;
  cacheKey?: string | null;
  /** Keeps a simulator that is booted now booted, until this time, instead of shutting it down before it is parked. */
  bootedUntil?: string;
}

export async function teardownParkedAvd(
  avdName: string,
  { operation }: { operation?: StimContext } = {},
): Promise<TeardownOutcome> {
  try {
    operation?.signal.throwIfAborted();
    const removed = await removeParkedAfter(
      'android',
      avdName,
      async () => {
        const result = await teardownOwnedAvd(avdName, { del: true, owner: { pool: true }, operation });
        if (result.status !== 'torn-down' && result.status !== 'missing') throw new Error(result.reason);
      },
      operation,
    );
    return removed
      ? { status: 'torn-down', label: avdName }
      : { status: 'skipped', kind: 'not-parked', reason: 'emulator is no longer parked' };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError) throw error;
    operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((error as Error)?.message || error) };
  }
}

export async function teardownParkedIosSim(
  udid: string,
  {
    label,
    deleteSim = deleteParkedIosSim,
    operation,
  }: { label?: string; deleteSim?: typeof deleteParkedIosSim; operation?: StimContext } = {},
): Promise<TeardownOutcome> {
  try {
    operation?.signal.throwIfAborted();
    const removed = await removeParkedAfter(
      'ios',
      udid,
      async (record) => {
        await closeOwnedDeviceSessions(
          { platform: 'ios', id: udid },
          async () => Boolean((await resolveOwnedIosSimNow(udid, operation)).sim),
          undefined,
          undefined,
          operation,
        );
        if (record.bootedUntil !== undefined) await shutDownParkedIosSimIfLive(udid, operation);
        await deleteSim(udid, operation);
      },
      operation,
    );
    if (!removed) return { status: 'skipped', kind: 'not-parked', reason: 'simulator is no longer parked' };
    return { status: 'torn-down', label: label ?? removed.name };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError) throw error;
    operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((error as Error)?.message || error) };
  }
}

async function shutDownParkedIosSimIfLive(udid: string, operation?: StimContext): Promise<void> {
  const resolved = await resolveOwnedIosSimNow(udid, operation);
  if (resolved.notOwned) throw new Error(`simulator ${udid} is now named ${JSON.stringify(resolved.notOwned)}`);
  if (!resolved.sim || resolved.sim.state === 'Shutdown') return;
  await shutdownIosSim(udid, operation);
  const settled = await settleIosSimShutdown(udid, {}, operation);
  if (settled.sim && settled.sim.state !== 'Shutdown')
    throw new Error(iosShutdownFailureReason(udid, settled.sim.state));
}

/**
 * Shuts down a parked simulator that was kept booted and keeps it parked, without the `bootedUntil` that marked it.
 * A simulator that is gone or already shut down only loses the mark.
 */
export async function shutDownBootedParkedIosSim(
  udid: string,
  { label, operation }: { label?: string; operation?: StimContext } = {},
): Promise<TeardownOutcome> {
  try {
    operation?.signal.throwIfAborted();
    const kept = await keepParkedAfter(
      'ios',
      udid,
      async () => {
        await closeOwnedDeviceSessions(
          { platform: 'ios', id: udid },
          async () => Boolean((await resolveOwnedIosSimNow(udid, operation)).sim),
          undefined,
          undefined,
          operation,
        );
        await shutDownParkedIosSimIfLive(udid, operation);
      },
      (record) => {
        const { bootedUntil: _booted, ...rest } = record;
        return rest;
      },
      operation,
    );
    if (!kept) return { status: 'skipped', kind: 'not-parked', reason: 'simulator is no longer parked' };
    return { status: 'torn-down', label: label ?? kept.name };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError) throw error;
    operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((error as Error)?.message || error) };
  }
}

const IOS_SHUTDOWN_SETTLE_MS = 15_000;
const ADB_RELEASE_WAIT_MS = 3_000;
// A CPU-starved adb server (4-vCPU Windows runner at 100% CPU with emulators booted) leaves
// `adb devices` unanswered for bursts of usually 5-10 s, occasionally past 15 s:
// https://github.com/appandflow/stim/issues/3086
const AVD_INVENTORY_TIMEOUT_MS = 15_000;
const TEST_CLONE_DELETE_TIMEOUT_MS = 120_000;

// A deleted workspace has no git to name the repository above it, so sessions claimed from that repository's root stay
// open; the close before shutdown still ends the sessions claimed inside the workspace.
async function repoRootAbove(workspace: string | undefined, operation?: StimContext): Promise<string | undefined> {
  if (workspace === undefined || !findAgentDevice(operation?.env, projectAgentDeviceBin(workspace))) return undefined;
  const root = await repoRootAsync(workspace, {
    declareFor: operation,
    env: operation?.env,
    signal: operation?.signal,
  });
  try {
    return root && realpathSync(root) !== realpathSync(workspace) ? root : undefined;
  } catch {
    return undefined;
  }
}
const IOS_SHUTDOWN_POLL_MS = 250;
const IOS_SHUTDOWN_ATTEMPTS = 2;

interface ShutdownSettleClock {
  now?: () => number;
  sleep?: (ms: number) => void | Promise<void>;
}

async function resolveOwnedIosSimNow(udid: string, operation?: StimContext): Promise<ResolvedIosSim> {
  operation?.signal.throwIfAborted();
  const sims = await listAllIosSimsAsync({ operation, signal: operation?.signal });
  operation?.signal.throwIfAborted();
  return resolveOwnedIosSim(udid, sims);
}

async function settleIosSimShutdown(
  udid: string,
  { now = Date.now, sleep }: ShutdownSettleClock,
  operation?: StimContext,
): Promise<ResolvedIosSim> {
  let resolved = await resolveOwnedIosSimNow(udid, operation);
  for (let attempt = 1; ; attempt++) {
    const deadline = now() + IOS_SHUTDOWN_SETTLE_MS;
    while (resolved.sim && resolved.sim.state !== 'Shutdown' && now() < deadline) {
      await (sleep
        ? sleep(IOS_SHUTDOWN_POLL_MS)
        : cancellableSleep(IOS_SHUTDOWN_POLL_MS, { signal: operation?.signal, what: 'simulator shutdown' }));
      resolved = await resolveOwnedIosSimNow(udid, operation);
    }
    if (!resolved.sim || resolved.sim.state === 'Shutdown' || attempt === IOS_SHUTDOWN_ATTEMPTS) return resolved;
    await shutdownIosSim(udid, operation);
    resolved = await resolveOwnedIosSimNow(udid, operation);
  }
}

function iosShutdownFailureReason(udid: string, state: string): string {
  return `simulator ${udid} is still ${state} after ${IOS_SHUTDOWN_ATTEMPTS} shutdown attempts and ${(IOS_SHUTDOWN_ATTEMPTS * IOS_SHUTDOWN_SETTLE_MS) / 1000}s of waiting`;
}

async function parkOwnedIosSim(
  settled: ResolvedIosSim,
  udid: string,
  park: ParkRequest,
  keepBooted: boolean,
  operation?: StimContext,
): Promise<{ record: ParkedSim; evicted: ParkedSim[] }> {
  if (settled.missing) throw new Error(`simulator ${udid} disappeared after shutdown`);
  if (settled.notOwned) throw new Error(`simulator ${udid} is now named ${JSON.stringify(settled.notOwned)}`);
  const sim = settled.sim as IosSimRecord;
  if (keepBooted ? sim.state !== 'Booted' : sim.state !== 'Shutdown') {
    throw new Error(
      keepBooted ? `simulator ${udid} is ${sim.state}, not Booted` : iosShutdownFailureReason(udid, sim.state),
    );
  }
  const model =
    (await listIosDeviceTypesAsync({ operation, signal: operation?.signal })).find(
      (d) => d.identifier === sim.deviceTypeIdentifier,
    )?.name ?? null;
  const runtime = parseRuntimeVersion(sim.runtime);
  const name = parkedSimName(sim.udid, { model, runtime });
  await renameIosSim(sim.udid, name, operation);
  const record: ParkedSim = {
    udid: sim.udid,
    name,
    deviceTypeIdentifier: sim.deviceTypeIdentifier,
    runtimeIdentifier: sim.runtime,
    parkedAt: new Date().toISOString(),
    ...(keepBooted && park.bootedUntil ? { bootedUntil: park.bootedUntil } : {}),
    simslimManaged: Boolean(park.simslimManaged),
    ...(park.appId ? { bundleId: park.appId } : {}),
    ...(park.cacheKey ? { cacheKey: park.cacheKey } : {}),
  };
  const evicted = await withConfigLockAsync(() =>
    parkSim({ platform: 'ios', projectPath: park.projectPath, slot: park.slot, record, max: park.max }),
  );
  return { record, evicted };
}

export function withIosDeviceNameLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withWorkspaceProcessLock(getConfigDir(), 'ios-device-names', async () => fn(), { external: true, signal });
}

function iosSimReference(udid: string): string | null {
  const config = loadConfig();
  if (!config) throw new Error(`Cannot verify references to simulator ${udid} without a Stim config; it was kept.`);
  for (const [projectPath, project] of Object.entries(config.projects)) {
    for (const { slot, platforms } of projectDeviceSlots(project)) {
      if (platforms.ios?.deviceUdid === udid) return `${projectPath} (${slot})`;
    }
  }
  return readParked('ios', { config }).some((entry) => entry.udid === udid) ? 'the simulator pool' : null;
}

export async function teardownOwnedIosSim(
  udid: string,
  {
    del = false,
    unreferenced = false,
    label,
    park,
    deferShutdown,
    workspace,
    shutdownClock = {},
    operation,
  }: {
    del?: boolean;
    /** With `del`, refuses to delete a simulator that a project record or the pool references when the delete runs. */
    unreferenced?: boolean;
    label?: string;
    park?: ParkRequest;
    /** Leaves a booted simulator booted until `until`, after ending its sessions and its app, and records it for the daemon. */
    deferShutdown?: { until: string; slot: string; appId?: string | null };
    workspace?: string;
    shutdownClock?: ShutdownSettleClock;
    operation?: StimContext;
  } = {},
): Promise<TeardownOutcome> {
  let parkFallback: string | undefined;
  const reportedBusy = new Set<string>();
  try {
    if (del && unreferenced) {
      const holder = await withIosDeviceNameLock(async () => iosSimReference(udid), operation?.signal);
      if (holder) return { status: 'skipped', kind: 'referenced', reason: `referenced by ${holder}` };
    }
    const resolved = await resolveOwnedIosSimNow(udid, operation);
    if (resolved.notOwned) {
      return {
        status: 'skipped',
        kind: 'not-owned',
        reason: `sim "${resolved.notOwned}" is not Stim-owned: Stim has no record of creating it`,
      };
    }
    if (resolved.missing) return { status: 'missing' };
    await closeOwnedDeviceSessions(
      { platform: 'ios', id: udid },
      async () => Boolean((await resolveOwnedIosSimNow(udid, operation)).sim),
      workspace,
      undefined,
      operation,
      reportedBusy,
    );
    const current = await resolveOwnedIosSimNow(udid, operation);
    if (current.missing) return { status: 'missing' };
    if (current.notOwned)
      return { status: 'skipped', kind: 'not-owned', reason: 'simulator ownership changed before shutdown' };
    if (deferShutdown && !del && workspace && current.sim?.state === 'Booted') {
      if (deferShutdown.appId) await terminateIosApp(udid, deferShutdown.appId).catch(() => {});
      const deferredUntil = await recordDeferredShutdown(workspace, deferShutdown.slot, {
        udid,
        until: deferShutdown.until,
      });
      return { status: 'torn-down', label: label ?? current.sim.name ?? udid, deferredUntil };
    }
    const keepBooted = Boolean(del && park && park.max > 0 && park.bootedUntil && current.sim?.state === 'Booted');
    if (!keepBooted) await shutdownIosSim(udid, operation);
    const sim = resolved.sim as IosSimRecord;
    if (del && park && park.max > 0) {
      try {
        if (keepBooted && park.appId) await terminateIosApp(udid, park.appId).catch(() => {});
        const settled = keepBooted
          ? await resolveOwnedIosSimNow(udid, operation)
          : await settleIosSimShutdown(udid, shutdownClock, operation);
        const { record, evicted } = await parkOwnedIosSim(settled, udid, park, keepBooted, operation);
        const removed: ParkedDevice[] = [];
        const failures: string[] = [];
        for (const entry of evicted) {
          const result = await teardownParkedIosSim(entry.udid, { label: entry.name, operation });
          if (result.status === 'torn-down') {
            removed.push({ udid: entry.udid, name: entry.name });
          } else if (result.status === 'failed') {
            failures.push(`could not delete evicted ${entry.name} (${entry.udid}): ${result.reason}`);
          }
        }
        return {
          status: 'torn-down',
          label: label ?? sim.name ?? udid,
          parked: { udid: record.udid, name: record.name },
          evicted: removed,
          ...(failures.length ? { evictionFailures: failures } : {}),
        };
      } catch (e) {
        if (e instanceof WorkspaceProcessCleanupError) throw e;
        operation?.signal.throwIfAborted();
        parkFallback = String((e as Error)?.message || e);
        if (keepBooted) {
          await shutdownIosSim(udid, operation);
          await settleIosSimShutdown(udid, shutdownClock, operation);
        }
      }
    }
    if (del) {
      await deleteIosSim(udid, operation);
      return { status: 'torn-down', label: label ?? sim.name ?? udid, ...(parkFallback ? { parkFallback } : {}) };
    }
    const settled = await settleIosSimShutdown(udid, shutdownClock, operation);
    if (settled.sim && settled.sim.state !== 'Shutdown') {
      return {
        status: 'failed',
        label: label ?? sim.name ?? udid,
        reason: iosShutdownFailureReason(udid, settled.sim.state),
      };
    }
    const root = sim.state === 'Shutdown' ? undefined : await repoRootAbove(workspace, operation);
    if (root && settled.sim) {
      await closeOwnedDeviceSessions(
        { platform: 'ios', id: udid },
        async () => (await resolveOwnedIosSimNow(udid, operation)).sim?.state === 'Shutdown',
        workspace,
        root,
        operation,
        reportedBusy,
      );
    }
    return { status: 'torn-down', label: label ?? sim.name ?? udid };
  } catch (e) {
    if (e instanceof WorkspaceProcessCleanupError) throw e;
    operation?.signal.throwIfAborted();
    return {
      status: 'failed',
      reason: String((e as Error)?.message || e),
      ...(parkFallback ? { parkFallback } : {}),
    };
  }
}

/**
 * Deletes an owned simulator at once, for a process that is being stopped and cannot wait for the full teardown:
 * re-resolves ownership from a fresh listing, deletes it with `simctl delete` (which shuts a booted one down) within
 * `timeoutMs`, and forgets it only once it is gone. Whether it is gone.
 */
export function deleteOwnedIosSimNow(udid: string, timeoutMs: number): boolean {
  try {
    const resolved = resolveOwnedIosSim(udid, listAllIosSims({ timeoutMs, includeUnavailable: true }));
    if (resolved.notOwned) return false;
    if (!resolved.missing && getExecutor().runFileQuiet('xcrun', ['simctl', 'delete', udid], { timeoutMs }) === null)
      return false;
    forgetCreatedDevice('ios', udid);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes an owned simulator whose runtime is no longer installed, which simctl lists as unavailable and which cannot
 * boot, after re-resolving it and its ownership from a fresh listing that includes unavailable simulators.
 */
export async function teardownUnavailableOwnedIosSim(
  udid: string,
  { label, operation }: { label?: string; operation?: StimContext } = {},
): Promise<TeardownOutcome> {
  try {
    const sims = await listAllIosSimsAsync({
      includeUnavailable: true,
      operation,
      signal: operation?.signal,
    });
    const sim = sims.find((entry) => entry.udid === udid);
    if (!sim) return { status: 'missing' };
    if (!isStimOwnedSim(sim))
      return {
        status: 'skipped',
        kind: 'not-owned',
        reason: `sim "${sim.name}" is not Stim-owned: Stim has no record of creating it`,
      };
    if (sim.available)
      return {
        status: 'skipped',
        kind: 'available',
        reason: 'its runtime is installed',
      };
    await deleteParkedIosSim(udid, operation);
    return { status: 'torn-down', label: label ?? sim.name };
  } catch (e) {
    if (e instanceof WorkspaceProcessCleanupError) throw e;
    operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((e as Error)?.message || e) };
  }
}

// @ref LLP 0013#xcode-test-clones -- Xcode's parallel-testing set, which Stim deletes from but does not own
/** Deletes one of Xcode's parallel-testing clones from simctl's `testing` device set. */
export async function deleteXcodeTestClone(udid: string, operation?: StimContext): Promise<void> {
  await runOperationFile(operation, getExecutor(), 'xcrun', ['simctl', '--set', 'testing', 'delete', udid], {
    timeoutMs: TEST_CLONE_DELETE_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    cwd: operation?.cwd,
  });
}

type AvdOwner = { projectPath: string; slot?: string; expectedRecord?: object } | { pool: true };

function assertAvdReferences(avdName: string, owner?: AvdOwner): void {
  const config = loadConfig();
  if (!config) throw new Error('Cannot verify AVD references without a Stim config; the data was kept.');
  if (
    owner &&
    'projectPath' in owner &&
    owner.expectedRecord &&
    !isDeepStrictEqual(
      deviceSlotPlatforms(config.projects[owner.projectPath], owner.slot)?.android,
      owner.expectedRecord,
    )
  ) {
    throw new Error(`AVD ${avdName} has a changed workspace record; its data was kept.`);
  }
  for (const [projectPath, project] of Object.entries(config.projects)) {
    for (const { slot, platforms } of projectDeviceSlots(project)) {
      if (platforms.android?.avdName?.toLowerCase() !== avdName.toLowerCase()) continue;
      if (
        !owner ||
        !('projectPath' in owner) ||
        owner.projectPath !== projectPath ||
        (owner.slot ?? 'default') !== slot ||
        !platforms.android.owned
      ) {
        throw new Error(`AVD ${avdName} is referenced by ${projectPath} (${slot}); its data was kept.`);
      }
    }
  }
  if (
    readParked('android', { config }).some((entry) => entry.name.toLowerCase() === avdName.toLowerCase()) &&
    !(owner && 'pool' in owner)
  ) {
    throw new Error(`AVD ${avdName} is in the emulator pool; its data was kept.`);
  }
}

async function removeOrphanedAvdDirectory(
  candidate: OrphanedAvdDirectory,
  owner?: AvdOwner,
  operation?: StimContext,
): Promise<void> {
  operation?.signal.throwIfAborted();
  const surveyed = listOrphanedAvdDirectories(candidate.name).find((entry) => entry.directory === candidate.directory);
  if (
    !surveyed ||
    surveyed.name !== candidate.name ||
    surveyed.dev !== candidate.dev ||
    surveyed.ino !== candidate.ino
  ) {
    throw new Error(`AVD data at ${candidate.directory} changed or is registered; it was kept.`);
  }
  await assertOwnedAvdStoppedAsync(candidate.name, operation, () => candidate.directory);
  const detached = await withConfigLockAsync(() => {
    const current = lstatSync(candidate.directory);
    if (!current.isDirectory() || current.dev !== candidate.dev || current.ino !== candidate.ino) {
      throw new Error(`AVD data at ${candidate.directory} changed or is registered; it was kept.`);
    }
    assertAvdReferences(candidate.name, owner);
    const name = `stim-gc-${randomUUID()}`;
    recordCreatedDevice('android', name);
    const destination = join(dirname(candidate.directory), `${name}.avd`);
    try {
      renameSync(candidate.directory, destination);
    } catch (error) {
      forgetCreatedDevice('android', name);
      throw error;
    }
    forgetCreatedDevice('android', candidate.name);
    return destination;
  }, operation?.signal);
  const current = lstatSync(detached);
  if (!current.isDirectory() || current.dev !== candidate.dev || current.ino !== candidate.ino) {
    throw new Error(`Detached AVD data changed at ${detached}; it was kept.`);
  }
  operation?.signal.throwIfAborted();
  try {
    await rm(detached, { recursive: true });
  } catch (error) {
    throw new Error(`Could not remove AVD data at ${detached}; retry stim gc: ${(error as Error).message}`, {
      cause: error,
    });
  }
  await forgetCreatedDeviceAsync('android', basename(detached, '.avd'));
}

async function teardownUnregisteredAvd(
  avdName: string,
  del: boolean,
  owner?: AvdOwner,
  surveyed?: OrphanedAvdDirectory,
  operation?: StimContext,
): Promise<TeardownOutcome> {
  operation?.signal.throwIfAborted();
  const candidates = surveyed ? [surveyed] : listOrphanedAvdDirectories(avdName);
  if (candidates.length === 0) {
    if (avdStorageExists(avdName))
      throw new Error(`AVD ${avdName} is not listed but its storage remains; it was kept.`);
    return { status: 'missing' };
  }
  if (!del) return { status: 'skipped', reason: 'AVD registration is missing; its data was kept.' };
  for (const candidate of candidates) {
    if (candidate.name !== avdName) throw new Error(`AVD data does not match ${avdName}; it was kept.`);
    await removeOrphanedAvdDirectory(candidate, owner, operation);
  }
  return { status: 'torn-down', label: avdName };
}

interface AvdTeardownOptions {
  operation?: StimContext;
  del?: boolean;
  wipe?: boolean;
  park?: ParkRequest;
  owner?: AvdOwner;
  workspace?: string;
  orphanedDirectory?: OrphanedAvdDirectory;
  onlyIfMissing?: boolean;
  onRemoved?: () => unknown;
  onWipeStart?: () => void;
  waitForShutdown?: (
    avdName: string,
    shutdown: ((timeoutMs: number) => Promise<void>) | null,
    options?: Parameters<typeof waitForAndroidEmulatorShutdown>[2],
  ) => void | Promise<void>;
  assertStopped?: (avdName: string) => void | Promise<void>;
  resolveAvd?: (
    ...args: Parameters<typeof resolveOwnedAvdSerial>
  ) => ReturnType<typeof resolveOwnedAvdSerial> | Promise<ReturnType<typeof resolveOwnedAvdSerial>>;
}

export async function teardownOwnedAvd(avdName: string, options: AvdTeardownOptions = {}): Promise<TeardownOutcome> {
  let claim: ClaimHandle | undefined;
  let retained = false;
  const operation = options.operation;
  try {
    operation?.signal.throwIfAborted();
    if (!isStimOwnedAvd(avdName)) {
      return {
        status: 'skipped',
        kind: 'not-owned',
        reason: `AVD ${avdName} is not Stim-owned: Stim has no record of creating it`,
      };
    }
    claim = acquireAvdClaim(avdName);
    if (operation) declareSpawnsOn(operation, claim);
    const result = await teardownClaimedAvd(avdName, claim, options);
    operation?.signal.throwIfAborted();
    if (result.status === 'torn-down' || result.status === 'missing') await options.onRemoved?.();
    return result;
  } catch (error) {
    if (
      claim &&
      (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
    ) {
      retained = true;
      throw Object.assign(
        new WorkspaceProcessCleanupError(
          [...new Set([claim, ...(error instanceof WorkspaceProcessCleanupError ? error.claims : [])])],
          error.message,
          'Verify the AVD operation and its descendants have stopped.',
          error,
        ),
        { reportCleanup: true },
      );
    }
    operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((error as Error)?.message || error) };
  } finally {
    if (operation) stopDeclaringSpawnsOn(operation, claim);
    if (!retained) releaseClaim(claim);
  }
}

async function serialFree(
  serial: string,
  timeoutMs = AVD_INVENTORY_TIMEOUT_MS,
  operation?: StimContext,
): Promise<boolean> {
  operation?.signal.throwIfAborted();
  const adb = await listAdbDevicesAsync({ timeoutMs, operation, signal: operation?.signal });
  operation?.signal.throwIfAborted();
  return ![...adb.emulators, ...adb.physical, ...adb.unhealthy].some((entry) => entry.serial === serial);
}

async function teardownClaimedAvd(
  avdName: string,
  claim: ClaimHandle,
  {
    operation,
    del = false,
    wipe = false,
    park,
    owner,
    workspace,
    orphanedDirectory,
    onlyIfMissing = false,
    onWipeStart,
    waitForShutdown = waitForAndroidEmulatorShutdown,
    assertStopped = (name) => assertOwnedAvdStoppedAsync(name, operation),
    resolveAvd: resolve = (name) =>
      resolveOwnedAvdSerialAsync(name, {
        timeoutMs: AVD_INVENTORY_TIMEOUT_MS,
        operation,
        signal: operation?.signal,
      }).catch((error: unknown): ResolvedAvdSerial => {
        if (isEmulatorToolAbsent(error, operation?.env)) return { missing: true };
        throw error;
      }),
  }: AvdTeardownOptions,
): Promise<TeardownOutcome> {
  let parkFallback: string | undefined;
  const reportedBusy = new Set<string>();
  const resolveAvd = async (name: string) => {
    operation?.signal.throwIfAborted();
    const result = await resolve(name);
    operation?.signal.throwIfAborted();
    return result;
  };
  try {
    operation?.signal.throwIfAborted();
    if (del || wipe) await withConfigLockAsync(() => assertAvdReferences(avdName, owner), operation?.signal);
    const resolved = await resolveAvd(avdName);
    if (resolved.notOwned) {
      return {
        status: 'skipped',
        kind: 'not-owned',
        reason: `AVD ${avdName} is not Stim-owned: Stim has no record of creating it`,
      };
    }
    if (resolved.missing) {
      if (wipe) throw new Error(`AVD ${avdName} is not registered; its data was kept.`);
      return await teardownUnregisteredAvd(avdName, del, owner, orphanedDirectory, operation);
    }
    if (onlyIfMissing) return { status: 'skipped', reason: 'AVD registration appeared; its record was kept.' };
    if (orphanedDirectory) return { status: 'skipped', reason: 'AVD registration appeared; its data was kept.' };
    const serial = resolved.serial;
    const stillStopped = async (sessionSerial: string) => {
      const current = await resolveAvd(avdName);
      return (
        !current.notOwned &&
        !current.missing &&
        !current.serial &&
        (await serialFree(sessionSerial, AVD_INVENTORY_TIMEOUT_MS, operation))
      );
    };
    if (serial) {
      const stillOwned = async () => {
        const current = await resolveAvd(avdName);
        return !current.notOwned && !current.missing && current.serial === serial;
      };
      await closeOwnedDeviceSessions(
        { platform: 'android', id: serial, avdName },
        stillOwned,
        workspace,
        undefined,
        operation,
        reportedBusy,
      );
      if (!(await stillOwned())) throw new Error(`Owned AVD ${avdName} changed before shutdown; it was kept.`);
      await waitForShutdown(
        avdName,
        async (timeoutMs) => {
          if (!operation) markClaimChildPending(claim);
          try {
            await shutdownAndroidEmulator(serial, timeoutMs, operation);
          } finally {
            if (!operation) clearClaimChild(claim);
          }
        },
        { operation },
      );
      const root = await repoRootAbove(workspace, operation);
      if (root) {
        // adb keeps listing an emulator as offline for a moment after its process exits.
        const deadline = Date.now() + ADB_RELEASE_WAIT_MS;
        while (!(await serialFree(serial, Math.max(1, deadline - Date.now()), operation)) && Date.now() < deadline)
          await cancellableSleep(250, { signal: operation?.signal, what: 'emulator release' });
        await closeOwnedDeviceSessions(
          { platform: 'android', id: serial, avdName },
          stillStopped,
          workspace,
          root,
          operation,
          reportedBusy,
        );
      }
    } else {
      await closeOwnedDeviceSessions(
        { platform: 'android', id: null, avdName },
        stillStopped,
        workspace,
        undefined,
        operation,
      );
      await waitForShutdown(avdName, null, { operation });
    }
    if (wipe && !del) {
      const current = await resolveAvd(avdName);
      if (current.notOwned || current.missing) throw new Error(`AVD ${avdName} changed before its data was wiped.`);
      if (current.serial) throw new Error(`Owned AVD ${avdName} started again before its data was wiped.`);
      await assertStopped(avdName);
      await withConfigLockAsync(() => assertAvdReferences(avdName, owner), operation?.signal);
      operation?.signal.throwIfAborted();
      const directory = ownedAvdDirectory(avdName);
      if (!directory) throw new Error(`The data directory of AVD ${avdName} could not be resolved.`);
      onWipeStart?.();
      await wipeAvdUserData(directory, operation?.signal);
    }
    if (del) {
      const current = await resolveAvd(avdName);
      if (current.notOwned) {
        return {
          status: 'skipped',
          kind: 'not-owned',
          reason: `AVD ${avdName} is not Stim-owned: Stim has no record of creating it`,
        };
      }
      if (current.missing) return await teardownUnregisteredAvd(avdName, del, owner, undefined, operation);
      if (current.serial) throw new Error(`Owned AVD ${avdName} started again before deletion.`);
      await assertStopped(avdName);
      await withConfigLockAsync(() => assertAvdReferences(avdName, owner), operation?.signal);
      operation?.signal.throwIfAborted();
      if (park && park.max > 0) {
        try {
          const systemImage = ownedAvdSystemImage(avdName);
          if (!systemImage || !park.configuration || !ownedAvdMatchesConfiguration(avdName, park.configuration)) {
            throw new Error('the AVD has no verified creation configuration');
          }
          const record = {
            udid: avdName,
            name: avdName,
            systemImage,
            configuration: park.configuration,
            parkedAt: new Date().toISOString(),
            ...(park.appId ? { packageName: park.appId } : {}),
            ...(park.cacheKey ? { cacheKey: park.cacheKey } : {}),
          };
          const evicted = await withConfigLockAsync(() =>
            parkSim({ platform: 'android', projectPath: park.projectPath, slot: park.slot, max: park.max, record }),
          );
          const removed: ParkedDevice[] = [];
          const failures: string[] = [];
          for (const entry of evicted) {
            const result = await teardownParkedAvd(entry.name, { operation });
            if (result.status === 'torn-down')
              removed.push({ udid: entry.name, name: entry.name, platform: 'android' });
            else if (result.status === 'failed')
              failures.push(`could not delete evicted ${entry.name}: ${result.reason}`);
          }
          return {
            status: 'torn-down',
            label: avdName,
            parked: { udid: avdName, name: avdName, platform: 'android' },
            evicted: removed,
            ...(failures.length ? { evictionFailures: failures } : {}),
          };
        } catch (error) {
          if (error instanceof WorkspaceProcessCleanupError) throw error;
          operation?.signal.throwIfAborted();
          parkFallback = String((error as Error)?.message || error);
        }
      }
      const directory = ownedAvdDirectory(avdName);
      const paths = avdStorageRoots().map((root) => join(root, `${avdName}.ini`));
      if (directory) paths.push(directory);
      if (!operation) markClaimChildPending(claim);
      try {
        await deleteAvd(avdName, operation);
      } finally {
        if (!operation) clearClaimChild(claim);
      }
      const remaining = paths.filter(avdPathExists);
      if (remaining.length)
        throw new Error(`AVD ${avdName} was only partially deleted; data remains at ${remaining.join(', ')}.`);
      await forgetCreatedDeviceAsync('android', avdName);
    }
    return {
      status: 'torn-down',
      label: avdName,
      serial: resolved.serial ?? null,
      ...(parkFallback ? { parkFallback } : {}),
    };
  } catch (e) {
    if (e instanceof WorkspaceProcessCleanupError) throw e;
    operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((e as Error)?.message || e) };
  }
}

const BROWSER_EXIT_WAIT_MS = 15_000;
const CHROME_KILL_WAIT_MS = 5_000;

async function stopOwnedChrome(record: OwnedProcess, profile: string, operation?: StimContext): Promise<boolean> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    operation?.signal.throwIfAborted();
    const state = await chromeProcessStateAsync(record, profile, operation);
    if (state === 'gone') return true;
    if (state === 'unknown') return false;
    try {
      await signalProcessTreeAsync(record.pid, signal, { group: true, operation });
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError) throw error;
      operation?.signal.throwIfAborted();
    }
    const deadline = Date.now() + CHROME_KILL_WAIT_MS;
    while ((await chromeProcessStateAsync(record, profile, operation)) !== 'gone' && Date.now() < deadline)
      await cancellableSleep(50, { signal: operation?.signal, what: 'Chrome shutdown' });
  }
  return (await chromeProcessStateAsync(record, profile, operation)) === 'gone';
}

/** The `web` workspace process lock `stim web` and browser teardown share. */
export const BROWSER_LOCK = 'web';

/**
 * Closes the workspace's Stim-owned Chrome and its supervisor, after verifying both process identities. With
 * `deleteProfile`, it also deletes the profile directory, only when the created-devices ledger lists it.
 */
export async function teardownOwnedBrowser(
  root: string,
  options: { deleteProfile?: boolean; operation?: StimContext } = {},
): Promise<TeardownOutcome> {
  try {
    return await withWorkspaceProcessLock(workspaceDir(root), BROWSER_LOCK, () => teardownBrowserHeld(root, options), {
      external: true,
      ownerPurpose: 'browser teardown',
      signal: options.operation?.signal,
      declareSpawnsFor: options.operation,
    });
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError) throw error;
    options.operation?.signal.throwIfAborted();
    return { status: 'failed', reason: String((error as Error)?.message || error) };
  }
}

/** {@link teardownOwnedBrowser} for a caller that already holds the {@link BROWSER_LOCK} lock. */
export async function teardownBrowserHeld(
  root: string,
  { deleteProfile = false, operation }: { deleteProfile?: boolean; operation?: StimContext } = {},
): Promise<TeardownOutcome> {
  const signal = operation?.signal;
  try {
    signal?.throwIfAborted();
    const record = readWebRecord(root);
    const profile = record?.profile ?? webProfileDir(root);
    if (record) {
      const supervisor = inspectProcessIdentity(record);
      const chrome = record.chromeProcess ? inspectProcessIdentity(record.chromeProcess) : 'gone';
      if (supervisor === 'unknown' || chrome === 'unknown') {
        return {
          status: 'skipped',
          kind: 'not-verified',
          reason: `the browser supervisor (pid ${record.pid}) or its Chrome could not be verified; its record was kept`,
        };
      }
      if (supervisor === 'same' && record.pid !== record.chromeProcess?.pid) {
        try {
          process.kill(record.pid, 'SIGTERM');
        } catch {}
        if (!(await waitForProcessExit(record, BROWSER_EXIT_WAIT_MS, signal))) {
          return { status: 'failed', reason: `browser supervisor pid ${record.pid} did not exit` };
        }
      }
      if (record.chromeProcess && !(await stopOwnedChrome(record.chromeProcess, profile, operation))) {
        return { status: 'failed', reason: `Chrome pid ${record.chromeProcess.pid} did not exit` };
      }
      const exited = record.chromeProcess;
      const holder = liveProfileHolder(profile, {
        alive: (pid) => pidExists(pid) && !(pid === exited?.pid && inspectProcessIdentity(exited) === 'gone'),
      });
      if (holder !== null) {
        return {
          status: 'skipped',
          kind: 'not-verified',
          reason: `pid ${holder} still holds ${profile}, and the browser record does not name it; it was left running`,
        };
      }
      if (exited && process.platform !== 'win32') await waitForGroupExit(exited.pid, CHROME_KILL_WAIT_MS);
      const claims = clearFreeClaimSet({ root: webClaimRoot(root), label: 'browser supervisor' });
      if (claims.status !== 'cleared') {
        return {
          status: 'skipped',
          kind: 'not-verified',
          reason:
            claims.status === 'held'
              ? `the browser supervisor claim is still held${claims.holder ? ` by pid ${claims.holder.owner.pid}` : ''}`
              : `the browser supervisor claim could not be cleared (${claims.reason}); remove it with ${claimRemoveCommand(webClaimRoot(root))}`,
        };
      }
      await withWorkspaceStateLockAsync(root, () => clearWebRecord(root, record), signal);
      await releaseBrowserPort(root, record.cdpPort, signal);
    } else {
      const holder = liveProfileHolder(profile);
      if (holder !== null) {
        return {
          status: 'skipped',
          kind: 'not-verified',
          reason: `pid ${holder} holds ${profile} but no browser supervisor is recorded; it was left running`,
        };
      }
      const port = getProject(root)?.ports?.[CDP_PORT_LABEL];
      if (typeof port === 'number') await releaseBrowserPort(root, port, signal);
    }
    signal?.throwIfAborted();
    if (existsSync(profile)) removeSingletonFiles(profile);
    if (deleteProfile && existsSync(profile)) {
      if (!readCreatedDevices().web.has(profile)) {
        return { status: 'skipped', kind: 'not-owned', reason: `${profile} is not in Stim's ledger; it was kept` };
      }
      await rm(profile, { recursive: true, force: true });
      signal?.throwIfAborted();
      await forgetCreatedDeviceAsync('web', profile);
    }
    return record ? { status: 'torn-down', label: `Chrome (${profile})` } : { status: 'missing' };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError) throw error;
    signal?.throwIfAborted();
    return { status: 'failed', reason: String((error as Error)?.message || error) };
  }
}

async function staleApkSimSocket(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const finish = (stale: boolean) => {
      socket.destroy();
      resolve(stale);
    };
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1000, () => finish(false));
  });
}

export async function teardownApkSim(root: string, remove: boolean, operation?: StimContext): Promise<boolean> {
  const instance = getProject(root)?.apksim;
  if (!instance) return false;
  const { name, directory, engine, supervisor } = instance;
  if (!ownedApkSimExists(instance)) {
    if (
      (engine && !(await waitForProcessExit(engine, 0))) ||
      (supervisor && !(await waitForTreeExit(supervisor, 0))) ||
      ownedApkSimExists(instance)
    )
      throw new Error(
        'APKSim sandbox missing while processes may still be running. Restore the directory and retry stim stop.',
      );
    await forgetCreatedDeviceAsync('apksim', directory);
    await withConfigLockAsync(() => upsertProject(root, { apksim: undefined }));
    return false;
  }
  const agentState = join(directory, 'agent-device');
  if (agentDeviceDaemon(agentState) !== 'dead') await stopAgentDeviceDaemon(agentState, operation, !remove, root);
  const live = [engine, supervisor].some((process) => process && inspectProcessIdentity(process) === 'same');
  if (engine && inspectProcessIdentity(engine) === 'same') {
    const pid = await getExecutor().runFileQuietAsync('/usr/sbin/lsof', ['-nP', '-t', apkSimSocket(name)], {
      timeoutMs: 5000,
    });
    if (Number(pid) === engine.pid && inspectProcessIdentity(engine) === 'same') {
      assertOwnedApkSim(instance);
      await getExecutor().runFileQuietAsync('android', ['--no-metrics', 'apksim', '--', 'ctl', name, 'quit'], {
        timeoutMs: 5000,
        env: { ANDROID_CLI_APKSIM: '1' },
      });
    }
  }
  if (supervisor) {
    await waitForProcessExit(supervisor, 5000);
    if (!(await stopOwnedProcess(supervisor)))
      throw new Error(
        `Cannot confirm APKSim process group ${supervisor.pid} stopped. Inspect it with ps -axo pid,pgid,command and retry stim stop after it exits.`,
      );
  }
  if (engine && !(await waitForProcessExit(engine, 5000)))
    throw new Error('Could not confirm APKSim stopped. Inspect ' + directory + ' and retry stim stop.');
  assertOwnedApkSim(instance);
  const path = apkSimSocket(name);
  const socket = lstatSync(path, { throwIfNoEntry: false });
  if (socket) {
    if (!socket.isSocket() || !(await staleApkSimSocket(path)) || lstatSync(path).ino !== socket.ino)
      throw new Error('Cannot confirm APKSim socket is unused. Inspect ' + path + ' and retry stim stop.');
    assertOwnedApkSim(instance);
    await rm(path);
  }
  if (remove) {
    await rm(directory, { recursive: true });
    await forgetCreatedDeviceAsync('apksim', directory);
  }
  await withConfigLockAsync(() =>
    upsertProject(root, {
      apksim: remove
        ? undefined
        : { ...instance, engine: undefined, supervisor: undefined, exit: undefined, resumed: undefined },
    }),
  );
  return live;
}
