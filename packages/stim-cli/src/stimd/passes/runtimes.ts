import { isScopedHome, type StimContext } from '@stim-cli/core';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import type { MaintenanceAction, PressureLevel } from '@stim-cli/core/state';
import {
  parseSimRuntimeList,
  runtimeAssetDir,
  unlistedRuntimes,
  type SimRuntimeRecord,
} from '../../commands/gc/inventory.ts';
import { deletedRuntime, recordRuntimeSurvivor, runtimeSurvived } from '../../commands/gc/runtime-files.ts';
import { readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isStimOwnedSim } from '../../devices/device-ownership.ts';
import { projectDeviceSlots } from '../../devices/device-slots.ts';
import { isOnMountedVolume, listMountedVolumes } from '../../fs-util.ts';
import { rootPresenceAsync } from '../../commands/gc/workspaces.ts';
import { listAllIosSimsAsync, type IosSimRecord } from '../../devices/ios.ts';
import { teardownUnavailableOwnedIosSim } from '../../devices/teardown.ts';
import { resolveRuntime } from '../../commands/ios/support.ts';
import { answered, READ_TIMEOUT_MS, Unanswered } from '../../workspace/bounded-read.ts';
import { loadConfig } from '../../workspace/config.ts';
import { resolveProjectSettingsAsync } from '../../workspace/settings.ts';
import { getExecutor } from '../../exec.ts';
import { runOperationFile } from '../../engine/operation-exec.ts';
import type { ActionOutcome } from './act.ts';
import type { MaintenancePlan } from './plan.ts';
import { resolveMaintenanceSettings } from './settings.ts';
import { runtimeStalenessDays } from '../../policy/staleness.ts';
import { machineCleanupRefusal } from './unowned.ts';

const SIMCTL_TIMEOUT_MS = 60_000;
const RUNTIME_DELETE_TIMEOUT_MS = 10 * 60_000;

const changeRuntimes = (args: string[], operation?: StimContext) =>
  runOperationFile(operation, getExecutor(), 'xcrun', ['simctl', 'runtime', ...args], {
    timeoutMs: RUNTIME_DELETE_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    cwd: operation?.cwd,
  });

function pinsVersion(pin: string, version: string | null): boolean {
  const wanted = /\d+(?:\.\d+)*/.exec(pin)?.[0];
  return Boolean(wanted && version && (version === wanted || version.startsWith(`${wanted}.`)));
}

/** What one registered project says about runtimes: its `ios.runtime` pin, or that its settings cannot be read. */
type ProjectPin =
  | { path: string; state: 'resolved'; pin: string | null }
  | { path: string; state: 'gone' }
  | { path: string; state: 'unresolved'; reason: string };

/**
 * The runtime pins of every registered project, or the projects whose settings cannot be read. A project on an
 * unmounted volume, or with a settings file that cannot be parsed, could pin any runtime, so it blocks runtime cleanup.
 */
function runtimePins(projects: readonly ProjectPin[]): { pins: string[]; unresolved: string[] } {
  return {
    pins: projects.flatMap((project) => (project.state === 'resolved' && project.pin ? [project.pin] : [])),
    unresolved: projects.flatMap((project) =>
      project.state === 'unresolved' ? [`${project.path}: ${project.reason}`] : [],
    ),
  };
}

async function unreadableSettingsAsync(dir: string | null, signal?: AbortSignal): Promise<boolean> {
  if (!dir) return false;
  const file = join(dir, '.stim.json');
  try {
    const parsed: unknown = JSON.parse(await answered(file, () => readFile(file, 'utf-8'), READ_TIMEOUT_MS, signal));
    return typeof parsed !== 'object' || parsed === null || Array.isArray(parsed);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Unanswered) return true;
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false;
    return true;
  }
}

async function projectPins(operation?: StimContext): Promise<ProjectPin[]> {
  const mounted = listMountedVolumes();
  const projects: ProjectPin[] = [];
  for (const path of Object.keys(loadConfig()?.projects ?? {})) {
    operation?.signal.throwIfAborted();
    const present = await rootPresenceAsync(path, operation?.signal);
    if (present !== true) {
      projects.push(
        present === false && isOnMountedVolume(path, mounted)
          ? { path, state: 'gone' }
          : { path, state: 'unresolved', reason: 'its path cannot be reached' },
      );
      continue;
    }
    try {
      const { context, settings } = await resolveProjectSettingsAsync(
        path,
        operation
          ? { env: operation.env, signal: operation.signal, declareFor: operation, bounded: true }
          : { bounded: true },
      );
      const dirs = [
        context.projectPath,
        ...(context.repoRoot && context.repoRoot !== context.projectPath ? [context.repoRoot] : []),
      ];
      let unreadable = false;
      for (const dir of dirs) {
        if (await unreadableSettingsAsync(dir, operation?.signal)) {
          unreadable = true;
          break;
        }
      }
      projects.push(
        unreadable
          ? { path, state: 'unresolved', reason: 'its .stim.json cannot be read' }
          : { path, state: 'resolved', pin: resolveRuntime(null, settings) },
      );
    } catch (error) {
      if (isClaimUnavailable(error)) throw error;
      operation?.signal.throwIfAborted();
      projects.push({ path, state: 'unresolved', reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return projects;
}

function workspaceSimulators(): Set<string> {
  const udids = new Set<string>();
  for (const project of Object.values(loadConfig()?.projects ?? {}))
    for (const { platforms } of projectDeviceSlots(project))
      if (platforms.ios?.deviceUdid) udids.add(platforms.ios.deviceUdid);
  return udids;
}

/**
 * The owned simulators whose runtime is gone that maintenance deletes on its own: those no registered workspace records,
 * such as parked or orphaned ones. A workspace's own simulator goes only through that workspace's dormant stage or
 * teardown, which apply its pin, lock, lease and activity checks.
 */
function unavailableSimsToDelete<T extends Pick<IosSimRecord, 'udid' | 'available'>>(
  owned: readonly T[],
  inWorkspace: ReadonlySet<string>,
): T[] {
  return owned.filter((sim) => !sim.available && !inWorkspace.has(sim.udid));
}

const majorOf = (version: string | null): string | null => /^\d+/.exec(version ?? '')?.[0] ?? null;

async function simulatorSdk(operation?: StimContext): Promise<string | null> {
  const env = operation?.env ?? process.env;
  const out = await getExecutor().runFileQuietAsync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version'], {
    timeoutMs: SIMCTL_TIMEOUT_MS,
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    signal: operation?.signal,
  });
  const version = out?.trim() ?? '';
  return /^\d+(\.\d+)*$/.test(version) ? version : null;
}

function versionKey(version: string | null): number[] {
  return (version ?? '').split('.').map((part) => Number(part) || 0);
}

function newer(a: SimRuntimeRecord, b: SimRuntimeRecord): number {
  const [x, y] = [versionKey(a.version), versionKey(b.version)];
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
}

/** Fallback age timestamp when simctl omits `lastUsedAt`: newest birthtime/mtime of the runtime disk image on disk. */
function runtimeFilesystemUsedAt(runtime: SimRuntimeRecord): number | null {
  for (const path of runtime.imagePaths ?? []) {
    try {
      const info = statSync(path);
      const at = Math.max(info.birthtimeMs > 0 ? info.birthtimeMs : 0, info.mtimeMs);
      if (Number.isFinite(at) && at > 0) return at;
    } catch {}
  }
  return null;
}

/**
 * Which installed iOS simulator runtime images to delete: those simctl marks deletable, no simulator on the machine
 * uses, owned or not, available or not, and no registered project pins with `ios.runtime`. The only installed runtime
 * is never deleted, and when no remaining runtime would be used the newest stays, so the machine always keeps one.
 * When simctl omits `lastUsedAt`, the runtime disk image's filesystem birthtime/mtime stands in for its age; an
 * unreadable image with unknown age stays at normal and goes under disk pressure (`recent.pressure`).
 */
export function selectUnusedRuntimes(
  runtimes: readonly SimRuntimeRecord[],
  sims: readonly Pick<IosSimRecord, 'runtime'>[],
  pinned: readonly string[] = [],
  recent?: { sdk: string; since: number; days?: number; pressure?: boolean },
): {
  take: SimRuntimeRecord[];
  kept: { runtime: SimRuntimeRecord; reason: string }[];
} {
  const kept: { runtime: SimRuntimeRecord; reason: string }[] = [];
  if (runtimes.length <= 1)
    return {
      take: [],
      kept: runtimes.map((runtime) => ({
        runtime,
        reason: 'it is the only installed simulator runtime',
      })),
    };
  const ageWindow =
    recent?.days !== undefined ? `${recent.days} ${recent.days === 1 ? 'day' : 'days'}` : 'maintenance.olderThanDays';
  const take: SimRuntimeRecord[] = [];
  for (const runtime of runtimes) {
    const users = sims.filter((sim) => sim.runtime === runtime.runtimeIdentifier).length;
    const recordedMs = runtime.lastUsedAt ? Date.parse(runtime.lastUsedAt) : Number.NaN;
    const usedMs = Number.isFinite(recordedMs) ? recordedMs : runtimeFilesystemUsedAt(runtime);
    if (!runtime.runtimeIdentifier)
      kept.push({
        runtime,
        reason: 'simctl names no runtime identifier for it',
      });
    else if (users)
      kept.push({
        runtime,
        reason: `${users} ${users === 1 ? 'simulator uses' : 'simulators use'} it`,
      });
    else if (pinned.some((pin) => pinsVersion(pin, runtime.version)))
      kept.push({ runtime, reason: 'a registered project pins it with ios.runtime' });
    else if (recent && majorOf(runtime.version) === majorOf(recent.sdk))
      kept.push({ runtime, reason: `it matches the active Xcode's iOS ${recent.sdk} simulator SDK` });
    else if (usedMs !== null && recent && !(usedMs < recent.since))
      kept.push({
        runtime,
        reason: Number.isFinite(recordedMs)
          ? `simctl records a use at ${runtime.lastUsedAt}, within ${ageWindow}`
          : `its runtime image was modified at ${new Date(usedMs).toISOString()}, within ${ageWindow}`,
      });
    // @ref LLP 0002#runtimes-the-one-exception-to-ownership -- an unknown age keeps a runtime only at normal
    else if (usedMs === null && recent && !recent.pressure)
      kept.push({ runtime, reason: 'simctl records no use of it, so its age is unknown' });
    else if (!runtime.deletable) kept.push({ runtime, reason: 'simctl does not mark it deletable' });
    else take.push(runtime);
  }
  if (take.length === runtimes.length) {
    const newest = take.toSorted(newer)[0];
    if (newest) {
      take.splice(take.indexOf(newest), 1);
      kept.push({
        runtime: newest,
        reason: 'no simulator uses any runtime, and the newest one stays installed',
      });
    }
  }
  return { take, kept };
}

const simctlJson = (args: string[], operation?: StimContext) =>
  runOperationFile(operation, getExecutor(), 'xcrun', ['simctl', ...args, '-j'], {
    timeoutMs: SIMCTL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    cwd: operation?.cwd,
  });

async function listRuntimes(operation?: StimContext): Promise<SimRuntimeRecord[]> {
  return parseSimRuntimeList(await simctlJson(['runtime', 'list'], operation));
}

const RUNTIME_VOLUME = '/Library/Developer/CoreSimulator';
const DYLD_CACHES = join(RUNTIME_VOLUME, 'Caches', 'dyld');

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The simulator dyld shared caches, `<host build>/<runtime identifier>.<runtime build>`, of runtimes no longer installed. */
export function goneRuntimeDyldCaches(runtimes: readonly SimRuntimeRecord[], root: string = DYLD_CACHES): string[] {
  const installed = new Set(runtimes.map((runtime) => `${runtime.runtimeIdentifier}.${runtime.build}`));
  return listDir(root).flatMap((host) =>
    listDir(join(root, host))
      .filter((name) => name.startsWith('com.apple.CoreSimulator.SimRuntime.') && !installed.has(name))
      .map((name) => join(root, host, name)),
  );
}

/**
 * The runtimes `simctl list runtimes` shows that `images` lacks, or null when they cannot be listed. simctl can delete
 * one once `simctl runtime scan-and-mount` registered it, and its asset folder tells its age until then.
 */
async function listUnregistered(
  images: readonly SimRuntimeRecord[],
  operation?: StimContext,
): Promise<SimRuntimeRecord[] | null> {
  try {
    return unlistedRuntimes(await simctlJson(['list', 'runtimes'], operation), images).map((runtime) => {
      const asset = runtimeAssetDir(runtime.build);
      return Object.assign(runtime, { deletable: true }, asset ? { imagePaths: [asset] } : {});
    });
  } catch (error) {
    if (isClaimUnavailable(error)) throw error;
    operation?.signal.throwIfAborted();
    return null;
  }
}

function pressureLevelOf(level?: 2 | 3): PressureLevel {
  return level === 3 ? 'critical' : level === 2 ? 'high' : 'normal';
}

/** The runtime recency window scaled by disk pressure: normal >= 14d, high 3d, critical 1d, or null when olderThanDays is 0. */
function recentSince(operation?: StimContext, level: PressureLevel = 'normal'): { since: number; days: number } | null {
  const days = runtimeStalenessDays(
    level,
    resolveMaintenanceSettings(loadConfig(), operation?.env ?? process.env).olderThanDays,
  );
  return days !== null ? { since: Date.now() - days * 86_400_000, days } : null;
}

const label = (runtime: SimRuntimeRecord) => `iOS ${runtime.version ?? '?'} simulator runtime (${runtime.identifier})`;

/**
 * Unused simulator runtimes, and this home's owned simulators whose runtime is gone. Runtimes are not Stim-owned:
 * deleting one no simulator uses is the one exception to device ownership, and nothing is planned in a scoped home,
 * off macOS, or when either listing fails. `pressure` plans for the disk-pressure ladder, which also takes runtimes
 * simctl records no use of; their actions carry its `level` so the deletion checks them the same way.
 */
export async function planRuntimes(
  operation?: StimContext,
  { pressure }: { pressure?: 2 | 3 } = {},
): Promise<MaintenancePlan> {
  const env = operation?.env ?? process.env;
  const actions: MaintenanceAction[] = [];
  const skips: MaintenancePlan['skips'] = [];
  if (process.platform !== 'darwin' || isScopedHome(env)) return { actions, skips, blocked: [] };
  let sims: IosSimRecord[];
  let runtimes: SimRuntimeRecord[];
  try {
    sims = await listAllIosSimsAsync({
      includeUnavailable: true,
      operation,
      signal: operation?.signal,
    });
    runtimes = await listRuntimes(operation);
  } catch (error) {
    if (isClaimUnavailable(error)) throw error;
    operation?.signal.throwIfAborted();
    return {
      actions,
      skips,
      blocked: [`Could not list simulator runtimes: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const blocked: string[] = [];
  const { pins, unresolved } = runtimePins(await projectPins(operation));
  if (unresolved.length)
    blocked.push(`Simulator runtimes stay until these projects' settings can be read: ${unresolved.join('; ')}`);
  const sdk = await simulatorSdk(operation);
  if (!sdk) blocked.push("Simulator runtimes stay: the active Xcode's simulator SDK version cannot be read");
  const recency = recentSince(operation, pressureLevelOf(pressure));
  if (recency === null) skips.push({ target: 'simulator runtimes', reason: 'maintenance.olderThanDays is 0' });
  const unregistered = await listUnregistered(runtimes, operation);
  const select = (from: SimRuntimeRecord[]): ReturnType<typeof selectUnusedRuntimes> =>
    unresolved.length || !sdk || recency === null
      ? { take: [], kept: [] }
      : selectUnusedRuntimes(from, sims, pins, {
          sdk,
          since: recency.since,
          days: recency.days,
          pressure: pressure !== undefined,
        });
  const registered = select(runtimes);
  const all = select([...runtimes, ...(unregistered ?? [])]);
  const take = [...registered.take, ...all.take.filter((runtime) => runtime.unregistered)];
  const kept = [...registered.kept, ...all.kept.filter(({ runtime }) => runtime.unregistered)];
  for (const runtime of take) {
    if (runtimeSurvived(runtime)) {
      kept.push({
        runtime,
        reason: 'an earlier try to delete it left its files on disk; look in Xcode Settings > Components',
      });
      continue;
    }
    actions.push({
      kind: 'would-delete-runtime',
      target: runtime.identifier,
      dir: RUNTIME_VOLUME,
      bytes: runtime.sizeBytes ?? 0,
      reason: `${label(runtime)}: no simulator uses it${runtime.lastUsedAt ? '' : ', and simctl records no use of it'}`,
      ...(pressure ? { level: pressure } : {}),
    });
  }
  for (const { runtime, reason } of kept) skips.push({ target: label(runtime), reason });
  if (!pressure && unregistered)
    for (const path of goneRuntimeDyldCaches([...runtimes, ...unregistered]))
      skips.push({
        target: path,
        reason: `the dyld cache of a simulator runtime that is no longer installed; root owns it, so Stim only reports it: sudo rm -rf ${path}`,
      });
  for (const sim of unavailableSimsToDelete(sims.filter(isStimOwnedSim), workspaceSimulators()))
    actions.push({
      kind: 'would-delete-unavailable-sim',
      target: sim.udid,
      bytes: sim.dataPathSize ?? 0,
      reason: `${sim.name}: its runtime ${sim.runtime} is no longer installed`,
    });
  return { actions, skips, blocked };
}

/**
 * The runtime `action` names, by its image or, for one planned while unregistered, by its runtime identifier, when it is
 * still unused; else why it stays.
 */
async function findUnusedRuntime(
  action: MaintenanceAction,
  operation?: StimContext,
): Promise<SimRuntimeRecord | string> {
  const sims = await listAllIosSimsAsync({
    includeUnavailable: true,
    operation,
    signal: operation?.signal,
  });
  const names = (runtime: SimRuntimeRecord) =>
    runtime.identifier === action.target || runtime.runtimeIdentifier === action.target;
  const runtimes = await listRuntimes(operation);
  if (!runtimes.some(names)) runtimes.push(...((await listUnregistered(runtimes, operation)) ?? []));
  const { pins, unresolved } = runtimePins(await projectPins(operation));
  if (unresolved.length) return `project settings cannot be read: ${unresolved.join('; ')}`;
  const sdk = await simulatorSdk(operation);
  if (!sdk) return "the active Xcode's simulator SDK version cannot be read";
  const recency = recentSince(operation, pressureLevelOf(action.level));
  if (recency === null) return 'maintenance.olderThanDays is 0';
  const { take, kept } = selectUnusedRuntimes(runtimes, sims, pins, {
    sdk,
    since: recency.since,
    days: recency.days,
    pressure: action.level !== undefined,
  });
  return take.find(names) ?? kept.find((entry) => names(entry.runtime))?.reason ?? 'it is no longer installed';
}

/**
 * Deletes one runtime after listing again and finding it still unused and still not the only one. A runtime simctl no
 * longer has registered is registered first, and then goes through the same checks again.
 */
export async function deleteRuntimeAction(action: MaintenanceAction, operation?: StimContext): Promise<ActionOutcome> {
  const refusal = machineCleanupRefusal(operation?.env ?? process.env);
  if (refusal) return { status: 'kept', bytes: 0, detail: refusal };
  try {
    let found = await findUnusedRuntime(action, operation);
    if (typeof found !== 'string' && found.unregistered) {
      const unregistered = found;
      await changeRuntimes(['scan-and-mount'], operation);
      found = await findUnusedRuntime(action, operation);
      if (typeof found !== 'string' && found.unregistered) {
        recordRuntimeSurvivor(unregistered);
        found = 'simctl runtime scan-and-mount did not register it, so simctl cannot delete it';
      }
    }
    if (typeof found === 'string') return { status: 'kept', bytes: 0, detail: found };
    await changeRuntimes(['delete', found.identifier], operation);
    const { bytes, detail } = await deletedRuntime(found, label(found), operation?.signal);
    return { status: 'done', bytes: bytes ?? 0, detail };
  } catch (error) {
    if (isClaimUnavailable(error)) throw error;
    operation?.signal.throwIfAborted();
    return {
      status: 'failed',
      bytes: 0,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function deleteUnavailableSimAction(
  action: MaintenanceAction,
  operation?: StimContext,
): Promise<ActionOutcome> {
  if (workspaceSimulators().has(action.target))
    return { status: 'kept', bytes: 0, detail: 'a registered workspace records it as its simulator' };
  const outcome = await teardownUnavailableOwnedIosSim(action.target, {
    operation,
  });
  if (outcome.status === 'torn-down')
    return {
      status: 'done',
      bytes: action.bytes,
      detail: `deleted ${outcome.label ?? action.target}`,
    };
  if (outcome.status === 'failed')
    return {
      status: 'failed',
      bytes: 0,
      detail: outcome.reason ?? 'teardown failed',
    };
  return { status: 'kept', bytes: 0, detail: outcome.reason ?? 'it is gone' };
}
