import { ownedApkSimExists } from '../apksim/state.ts';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { existsSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { type StimContext, metroCacheRoot } from '@stim-cli/core';
import {
  CLEANUP_METRO_EVENTS,
  DEVICE_IDLE_SHUTDOWN_KEY,
  DEVICE_METRO_IDLE_STOP_REASON,
  hostedNativeRecords,
  IDLE_STAGE_KEY,
  readDeviceIdleShutdowns,
  workspaceMetadataFile,
  readIdleStop,
  type DaemonWorkspaceDecision,
  type IdleStageRecord,
  ifStorage,
} from '@stim-cli/core/state';
import { addSize, formatSize, measureDirectoryAsync, type DirectorySize } from '../fs-util.ts';
import { removeTree } from '../engine/remove-tree.ts';
import { deleteCargoTarget } from '../workspace/cargo-target.ts';
import { collectOwnedDeviceActivityAsync, type OwnedDeviceActivity } from '../commands/gc/idle.ts';
import { canonicalPath } from '../commands/gc/paths.ts';
import { workspaceOutputPaths } from '../commands/gc/workspaces.ts';
import { runIdleStop } from '../commands/stop.ts';
import { isStimOwnedAvd, isStimOwnedSim } from '../devices/device-ownership.ts';
import { holdsDeferredShutdown } from '../devices/deferred-shutdown.ts';
import { deviceSlotKey, parseDeviceSlotKey, projectDeviceSlots } from '../devices/device-slots.ts';
import type { IosSimRecord } from '../devices/ios.ts';
import { withWorkspaceProcessLock, workspaceProcessLockError } from '../engine/workspace-process-lock.ts';
import {
  decideIdleStop,
  hostedFacts,
  idleStopEvidence,
  survivingServer,
  unseenEmulatorError,
  type IdleStopDecision,
} from '../stimd/passes/idle-stop.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import {
  CRITICAL_DISK_IDLE_MS,
  IDLE_SETTING,
  idleKeep,
  idleScope,
  PRESSURE_IDLE_MS,
  type IdleKeepFacts,
} from '../policy/idle.ts';
import { metroStoreRoot } from '../stimd/metro/metro-store.ts';
import { onShortVolume } from '../stimd/passes/unowned.ts';
import { resolveSupervisorTarget } from '../stimd/metro/ownership.ts';
import { MODE_COMMAND, readWorkspaceLaunches, launchWithoutMetro } from '../stimd/metro/state.ts';
import { getProject, isPathPrefix, type Config, type ProjectRecord } from '../workspace/config.ts';
import { withIdleWorkspace } from '../workspace/in-use.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { workspaceFolders } from '../workspace/stored-outputs.ts';
import { existingBuildDirKindsAsync, regenerableDirProblem } from '../workspace/regenerable-dirs.ts';
import {
  idleMinutesSetting,
  maintenanceKeepSetting,
  resolveProjectSettings,
  resolveProjectSettingsAsync,
} from '../workspace/settings.ts';
import { readWorkspaceState, updateWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import type { DaemonLog } from './step-timing.ts';
import { forgetGitReads } from '../workspace/git-reads.ts';
import { lockReason, worktreeLockAsync } from '../workspace/worktree.ts';

const MINUTE_MS = 60_000;
const SIZE_TIMEOUT_MS = 60_000;

export { PRESSURE_IDLE_MS };

export interface IdlePassInput {
  config: Config | null;
  now: number;
  sims: IosSimRecord[] | null;
  simsError: string | null;
  devices: OwnedDeviceActivity[];
  /** False in `daemon.mode report`: decide and log, act on nothing. */
  act: boolean;
  /** A person's use of a focused device window that the tick read, which the dry run does not record in state. */
  focused?: readonly { root: string; at: number }[];
  /** Set while the memory level is high or critical: the idle stage then stops every workspace idle 2 minutes. */
  pressure?: { level: 'high' | 'critical'; reasons: string[] };
  /**
   * Set while disk raises the level: the idle stage deletes the build outputs of the workspaces it stops that lie on
   * `volumes`, and without `pressure` an agent-device command holds a workspace for 10 minutes, for a workspace whose
   * checkout or Stim workspace folder is on one of `volumes`. Without `volumes`, every volume counts as short. Unset,
   * the idle stage deletes no output. `critical` names the volumes at the critical level, or `true` for every volume:
   * for a workspace on one of them the idle threshold is at most `CRITICAL_DISK_IDLE_MS`.
   */
  disk?: { volumes?: ReadonlySet<number>; critical?: ReadonlySet<number> | true };
  /** A workspace the pass never takes: the one the running command belongs to. */
  protectedRoot?: string;
  /** The daemon tick's context, whose reads run without blocking its event loop. */
  operation?: StimContext;
  log: DaemonLog;
}

type Candidate =
  | { runs: false }
  | { runs: true; kept: string }
  | { runs: true; idleMs: number; minutes: number; serving: boolean; booted: OwnedDeviceActivity[] };

const CRITICAL_DISK_IDLE = `${IDLE_SETTING}, at most ${CRITICAL_DISK_IDLE_MS / MINUTE_MS} under critical disk pressure`;

function thresholdName(input: Pick<IdlePassInput, 'pressure' | 'disk'>): string {
  if (input.pressure)
    return `the ${PRESSURE_IDLE_MS / MINUTE_MS}-minute idle threshold of ${input.pressure.level} pressure`;
  return input.disk?.critical !== undefined ? CRITICAL_DISK_IDLE : IDLE_SETTING;
}

function thresholdWhy(input: Pick<IdlePassInput, 'pressure' | 'disk'>, minutes: number): string {
  if (input.pressure) return `pressure level ${input.pressure.level}: ${input.pressure.reasons.join('; ')}`;
  return input.disk?.critical !== undefined ? `${CRITICAL_DISK_IDLE}: ${minutes}` : `${IDLE_SETTING} is ${minutes}`;
}

/** Whether the workspace's checkout, its Stim workspace folder or its stored build output lies on one of `volumes`. */
function onDiskVolumes(path: string, volumes: ReadonlySet<number>): boolean {
  const [own, ...stored] = workspaceFolders(path);
  return onShortVolume([path, own, ...stored.filter((dir) => existsSync(dir))], volumes);
}

/** Whether this Stim home owns the device: config records alone do not prove it in a scoped home. */
export function ownedHere(device: OwnedDeviceActivity): boolean {
  if (device.id.startsWith('apksim:')) {
    const instance = getProject(device.project)?.apksim;
    try {
      return !!instance && device.id === 'apksim:' + instance.name && ownedApkSimExists(instance);
    } catch {
      return false;
    }
  }
  return device.kind === 'ios' ? isStimOwnedSim({ udid: device.id, name: device.name }) : isStimOwnedAvd(device.id);
}

function supervisorOf(path: string, project: ProjectRecord) {
  return resolveSupervisorTarget({
    state: readWorkspaceState(path)?.supervisor,
    record: project.supervisor,
    reservedPort: project.metroPort,
  });
}

/**
 * Whether anything of the workspace runs, and what keeps it out of the idle stage whatever its activity: a dev
 * server whose requests Stim cannot see or whose owner it cannot verify, a hosted placement, `maintenance.keep`, an
 * owned device it cannot see, or `idle.minutes` 0.
 */
async function candidate(path: string, project: ProjectRecord, input: IdlePassInput): Promise<Candidate> {
  const supervisor = supervisorOf(path, project);
  const state = readWorkspaceState(path);
  const devices = input.devices.filter((device) => device.project === path);
  const booted = devices.filter(ownedHere);
  const slots = projectDeviceSlots(project);
  const ownsIos = slots.some(({ platforms }) => platforms.ios?.owned === true);
  const orphan = supervisor.status === 'stale' ? survivingServer(state?.supervisor) : null;
  const scope = idleScope({
    protected: !!input.protectedRoot && canonicalPath(input.protectedRoot) === canonicalPath(path),
    serving: supervisor.status === 'ours' || supervisor.status === 'unverified' || orphan !== null,
    simsError: ownsIos && input.sims === null ? (input.simsError ?? 'unknown error') : null,
    booted: booted.map((device) => ({
      deferred: device.kind === 'ios' && holdsDeferredShutdown(state, device.slot, device.id, input.now),
    })),
    foreign: devices.filter((device) => !booted.includes(device)).map((device) => device.name),
  });
  if (scope) return scope;
  let settings: IdleKeepFacts['settings'];
  try {
    const { operation } = input;
    const resolved = operation
      ? await resolveProjectSettingsAsync(path, { env: operation.env, signal: operation.signal, declareFor: operation })
      : resolveProjectSettings(path);
    settings = { keep: maintenanceKeepSetting(resolved.settings), minutes: idleMinutesSetting(resolved.settings) };
  } catch (error) {
    if (isClaimUnavailable(error)) throw error;
    input.operation?.signal.throwIfAborted();
    settings = { error: error instanceof Error ? error.message : String(error) };
  }
  const threshold = idleKeep({
    settings,
    supervisor,
    command: state?.supervisor?.mode === MODE_COMMAND,
    hmrUpdates: state?.supervisor?.hmrUpdates === true,
    orphan,
    hosted: hostedFacts(path),
    pressured: Boolean(input.pressure),
    // @ref LLP 0001#the-idle-stop-waits-an-hour -- critical disk keeps the 15-minute stop
    diskCritical: input.disk?.critical !== undefined,
  });
  if ('kept' in threshold) return { runs: true, kept: threshold.kept };
  const seen = new Set(booted.flatMap((device) => (device.kind === 'android' ? [device.id] : [])));
  const unseen = slots.flatMap(({ platforms }) =>
    platforms.android?.owned && platforms.android.avdName && !seen.has(platforms.android.avdName)
      ? [platforms.android.avdName]
      : [],
  );
  const emulators = unseen.length ? await unseenEmulatorError(unseen, input.operation) : null;
  if (emulators) return { runs: true, kept: emulators };
  return { runs: true, ...threshold, serving: supervisor.status === 'ours', booted };
}

async function decide(
  path: string,
  project: ProjectRecord,
  input: IdlePassInput,
  locked: boolean,
): Promise<{ candidate: Candidate; decision: IdleStopDecision | null }> {
  const found = await candidate(path, project, input);
  if (!found.runs || 'kept' in found) return { candidate: found, decision: null };
  const now = Date.now();
  let bootedAgain = false;
  for (const device of found.booted) {
    const key = deviceSlotKey(device.kind, device.slot);
    const record = readDeviceIdleShutdowns(readWorkspaceState(path))[key];
    if (!record || record.bootedAgainAt || !(Date.parse(record.at) < input.now)) continue;
    if (!input.act) {
      bootedAgain = true;
      continue;
    }
    let stamped = false;
    await updateWorkspaceStateAsync(path, (state) => {
      const records = readDeviceIdleShutdowns(state);
      const current = records[key];
      if (!current || current.bootedAgainAt || !(Date.parse(current.at) < input.now)) return state;
      records[key] = { ...current, bootedAgainAt: new Date(now).toISOString() };
      stamped = true;
      return { ...state, [DEVICE_IDLE_SHUTDOWN_KEY]: records };
    });
    if (stamped) {
      const msg = `${path}: ${device.kind === 'ios' ? 'simulator' : 'emulator'} ${device.name} was found booted again after it was shut down for being idle at ${record.at}; that boot counts as activity for one idle window`;
      input.log('info', 'device_booted_after_idle', msg, { workspace: path, device: device.id });
      writeWorkspaceEvent(path, 'info', 'device_booted_after_idle', msg, { device: device.id });
    }
  }
  // @ref LLP 0001#the-2-minute-idle-stop-is-for-memory -- disk pressure keeps the agent-device window, not the threshold
  const pressured = Boolean(input.pressure) || input.disk !== undefined;
  const evidence = await idleStopEvidence(path, found.booted, {
    now,
    idleMs: found.idleMs,
    locked,
    serving: found.serving,
    pressured,
    operation: input.operation,
  });
  const records = pressured ? {} : readDeviceIdleShutdowns(readWorkspaceState(path));
  for (const device of found.booted) {
    const at = Date.parse(records[deviceSlotKey(device.kind, device.slot)]?.bootedAgainAt ?? '');
    if (Number.isFinite(at)) evidence.activity.push({ basis: 'device booted again', at });
  }
  if (bootedAgain && !pressured) evidence.activity.push({ basis: 'device booted again', at: now });
  for (const use of input.focused ?? [])
    if (use.root === path) evidence.activity.push({ basis: 'Simulator or emulator window', at: use.at });
  return {
    candidate: found,
    decision: decideIdleStop(evidence, { idleMs: found.idleMs, now, setting: thresholdName(input), pressured }),
  };
}

export interface IdleOutputs {
  paths: string[];
  targets: string[];
  kept: string[];
  unread?: Error;
  /** Whether an output the repository's `worktree.outputs` declares is among those kept. */
  keptDeclared?: boolean;
}

/**
 * The regenerable outputs the idle stage deletes, and why each other one stays. `targets` names the Cargo `target/`
 * among `paths`, recognised by the same reads that listed it. `inUse: false` skips the in-use reads (the process table
 * for a Cargo `target/`, the running sharer of the Metro store), so it lists candidates a delete must check again.
 * `metroCache` is the Metro cache root a caller resolved once for many checkouts, null while it cannot be used,
 * and `storedRoot` is `storedOutputsRoot()` in the same way. When the checkout's folders cannot be read, `unread` says
 * why and only outputs outside the checkout are listed. `recentMs` also keeps a SwiftPM `.build` or a declared folder written within that time (`regenerableDirProblem`).
 * `wholeCheckout` adds the declared folders outside `path` that no other registered app holds, for a caller that reads
 * the activity of the whole checkout.
 */
export async function idleOutputs(
  path: string,
  config: Config,
  deletable?: (path: string) => boolean,
  {
    signal,
    inUse,
    metroCache,
    storedRoot,
    keptByPath,
    recentMs,
    wholeCheckout,
  }: {
    signal?: AbortSignal;
    inUse?: false;
    metroCache?: string | null;
    storedRoot?: string | null;
    keptByPath?: Map<string, string>;
    recentMs?: number;
    wholeCheckout?: boolean;
  } = {},
): Promise<IdleOutputs> {
  const paths = workspaceOutputPaths(workspaceDir(path), storedRoot);
  const targets: string[] = [];
  const kept: string[] = [];
  let found: Awaited<ReturnType<typeof existingBuildDirKindsAsync>> = { dirs: [], cargo: [] };
  let unread: Error | undefined;
  try {
    found = await existingBuildDirKindsAsync(path, signal, { wholeCheckout });
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    signal?.throwIfAborted();
    unread = error instanceof Error ? error : new Error(String(error));
    kept.push(`kept its build outputs: its folders cannot be read: ${unread.message}`);
  }
  const { dirs, cargo, declared, refused = [] } = found;
  const others = Object.keys(config.projects).filter((key) => key !== path);
  let keptDeclared = refused.length > 0;
  for (const { path: output, reason } of refused) kept.push(`kept ${output}: ${reason}`);
  for (const dir of dirs) {
    const checkout = declared?.dirs.includes(dir) ? declared.checkout : undefined;
    // @ref LLP 0002#build-outputs-a-repository-declares -- a folder in another registered app is that app's to delete
    if (checkout && others.some((key) => isPathPrefix(key, dir) && !isPathPrefix(key, path))) continue;
    const held = checkout && others.find((key) => isPathPrefix(dir, key));
    const problem = held
      ? `it holds the app ${held}`
      : await regenerableDirProblem(path, dir, signal, { processes: inUse !== false, recentMs, checkout });
    if (problem) {
      const reason = `kept ${dir}: ${problem}`;
      kept.push(reason);
      keptByPath?.set(dir, reason);
      keptDeclared ||= checkout !== undefined;
    } else {
      paths.push(dir);
      if (cargo.includes(dir)) targets.push(dir);
    }
  }
  const cacheRoot = metroCache === undefined ? ifStorage(metroCacheRoot) : metroCache;
  const store = cacheRoot && metroStoreRoot(path, cacheRoot);
  if (cacheRoot && store && existsSync(store)) {
    const sharer =
      inUse !== false &&
      Object.entries(config.projects).find(
        ([other, project]) =>
          canonicalPath(other) !== canonicalPath(path) &&
          canonicalPath(metroStoreRoot(other, cacheRoot)) === canonicalPath(store) &&
          supervisorOf(other, project).status !== 'none' &&
          supervisorOf(other, project).status !== 'stale',
      );
    if (sharer) {
      const reason = `kept the Metro store ${store}: the running dev server of ${sharer[0]} shares it`;
      kept.push(reason);
      keptByPath?.set(store, reason);
    } else paths.push(store);
  }
  const declaredKept = keptDeclared ? { keptDeclared } : {};
  return deletable
    ? { paths: paths.filter(deletable), targets: targets.filter(deletable), kept, unread, ...declaredKept }
    : { paths, targets, kept, unread, ...declaredKept };
}

/**
 * The build outputs the idle stage deletes: none without disk pressure; under it, those on a short volume, unless the
 * worktree is locked with git worktree lock or git cannot list it.
 */
export async function idleStageOutputs(
  path: string,
  config: Config,
  disk: IdlePassInput['disk'],
  operation?: StimContext,
): Promise<IdleOutputs> {
  // @ref LLP 0001#the-idle-stop-keeps-build-outputs -- only disk pressure on their volume takes outputs at the idle stop
  if (!disk) return { paths: [], targets: [], kept: [] };
  // @ref LLP 0001#one-idle-day-reduces-a-workspace -- a locked worktree keeps its build outputs
  const lock = await worktreeLockAsync(path, { env: operation?.env, signal: operation?.signal, declareFor: operation });
  if (lock) return { paths: [], targets: [], kept: [`kept its build outputs: ${lockReason(lock)}`] };
  const volumes = disk.volumes;
  return idleOutputs(path, config, volumes ? (output) => onShortVolume([output], volumes) : undefined, {
    signal: operation?.signal,
  });
}

/**
 * Deletes `paths` one at a time, each measured first; the bytes measured, `partial` when a walk timed out. A Cargo `target/` among `targets` goes through
 * the Cargo delete (`deleteCargoTarget`), which says in `kept` what it left. `removed` collects each path it removed
 * from, whatever the measured size. An abort stops it before the next removal.
 */
export async function deleteOutputs(
  paths: readonly string[],
  signal?: AbortSignal,
  {
    targets = [],
    kept = [],
    removed = [],
    operation,
    throttleIo = true,
    cargoIdleMs,
  }: {
    targets?: readonly string[];
    kept?: string[];
    removed?: string[];
    operation?: StimContext;
    throttleIo?: boolean;
    cargoIdleMs?: number;
  } = {},
): Promise<DirectorySize> {
  const freed: DirectorySize = { bytes: 0 };
  for (const path of paths) {
    if (targets.includes(path)) {
      const result = await deleteCargoTarget(path, {
        ...(cargoIdleMs !== undefined ? { idleMs: cargoIdleMs } : {}),
        signal,
      });
      addSize(freed, result);
      if (result.removed.length) removed.push(path);
      if (result.kept.length) kept.push(`kept in ${path}: ${result.kept.join('; ')}`);
      continue;
    }
    addSize(freed, await measureDirectoryAsync(path, { timeoutMs: SIZE_TIMEOUT_MS, signal }));
    signal?.throwIfAborted();
    await removeTree(path, operation, signal, throttleIo);
    removed.push(path);
  }
  return freed;
}

export function writeWorkspaceEvent(
  root: string,
  level: 'info' | 'warn',
  event: string,
  msg: string,
  fields = {},
): void {
  if (!getProject(root) && !existsSync(workspaceMetadataFile(root))) return;
  const dir = workspaceLogsDir(root);
  const file = join(dir, 'metro.ndjson');
  const preserve = CLEANUP_METRO_EVENTS.has(event);
  let beforeFile: { atime: Date; mtime: Date } | null = null;
  let beforeDir: { atime: Date; mtime: Date } | null = null;
  if (preserve) {
    try {
      const info = statSync(file);
      beforeFile = { atime: info.atime, mtime: info.mtime };
    } catch {}
    try {
      const info = statSync(dir);
      beforeDir = { atime: info.atime, mtime: info.mtime };
    } catch {}
  }
  const writer = createNdjsonWriter(file);
  writer.write({ src: 'metro', level, event, msg, ...fields });
  writer.close();
  if (beforeFile) {
    try {
      utimesSync(file, beforeFile.atime, beforeFile.mtime);
    } catch {}
  }
  if (beforeDir) {
    try {
      utimesSync(dir, beforeDir.atime, beforeDir.mtime);
    } catch {}
  }
}

/**
 * Whether `stim revive` resumes the workspace: its dev server recorded an idle stop and its port is still reserved, or
 * it holds a local launch that revive relaunches without Metro.
 */
export function revivable(path: string): boolean {
  const state = readWorkspaceState(path);
  if (readIdleStop(state) !== null && typeof getProject(path)?.metroPort === 'number') return true;
  return Object.entries(readWorkspaceLaunches(path)).some(([key, record]) => {
    const parsed = parseDeviceSlotKey(key);
    return (
      parsed !== null &&
      !hostedNativeRecords(state, parsed.platform)[parsed.slot] &&
      launchWithoutMetro(record) !== null
    );
  });
}

async function recordStage(path: string, minutes: number, shutDown: readonly string[], freed: DirectorySize) {
  const at = new Date().toISOString();
  const stage: IdleStageRecord = {
    at,
    idleMinutes: minutes,
    freedBytes: freed.bytes,
    ...(freed.partial ? { freedPartial: true } : {}),
  };
  await updateWorkspaceStateAsync(
    path,
    (state) => {
      const shutdowns = { ...readDeviceIdleShutdowns(state) };
      for (const key of shutDown) shutdowns[key] = { at, idleMinutes: minutes, reason: DEVICE_METRO_IDLE_STOP_REASON };
      return {
        ...state,
        [IDLE_STAGE_KEY]: stage,
        ...(shutDown.length ? { [DEVICE_IDLE_SHUTDOWN_KEY]: shutdowns } : {}),
      };
    },
    undefined,
    { preserveMtime: true },
  );
}

/**
 * The idle stage, in one pass under the workspace's native-run and metro-start locks after deciding again: the idle
 * stop (Metro stopped with its port and launch records kept, the owned devices shut down through teardown, their
 * collectors ended), then, under disk pressure, its `idleStageOutputs` deleted.
 */
async function enterIdleStage(
  path: string,
  project: ProjectRecord,
  config: Config,
  input: IdlePassInput,
  disk: IdlePassInput['disk'],
): Promise<Pick<DaemonWorkspaceDecision, 'outcome' | 'detail' | 'freedBytes' | 'freedPartial'>> {
  forgetGitReads(input.operation);
  const run = await withIdleWorkspace(
    path,
    async () => {
      try {
        return await withWorkspaceProcessLock(
          workspaceDir(path),
          'metro-start',
          async () => {
            const devices = await collectOwnedDeviceActivityAsync(
              { ...config, projects: { [path]: project } },
              input.sims ?? [],
              Date.now(),
            );
            const again = await decide(path, project, { ...input, devices }, true);
            if (!again.candidate.runs) return { outcome: 'kept' as const, detail: 'nothing of it runs any more' };
            if ('kept' in again.candidate) return { outcome: 'kept' as const, detail: again.candidate.kept };
            if (!again.decision?.stop)
              return { outcome: 'kept' as const, detail: again.decision?.reason ?? 'its activity cannot be read' };
            const minutes = again.candidate.minutes;
            const booted = new Set(again.candidate.booted.map((device) => `${device.kind}:${device.slot}`));
            const lines: string[] = [];
            const stopped = await runIdleStop({
              root: path,
              idleMinutes: minutes,
              report: (line) => lines.push(line),
              operation: input.operation,
            });
            if (!stopped.ok) return { outcome: 'failed' as const, detail: stopped.summary };
            const shutDown = Object.entries(stopped.outcomes.device).flatMap(([key, outcome]) => {
              if (key === 'apksim')
                return outcome?.status === 'shut-down' && booted.has('android:default') ? ['android'] : [];
              const [kind, slot = 'default'] = key.split(':');
              return outcome?.status === 'shut-down' && booted.has(`${kind}:${slot}`) ? [key] : [];
            });
            const outputs = await idleStageOutputs(path, config, disk, input.operation);
            const freed = await deleteOutputs(outputs.paths, input.operation?.signal, {
              ...outputs,
              operation: input.operation,
              throttleIo: false,
            });
            await recordStage(path, minutes, shutDown, freed);
            const idle = Math.floor(again.decision.idleMs / MINUTE_MS);
            const restore = revivable(path) ? 'stim revive' : 'stim ios or stim android';
            const deleted = outputs.paths.length
              ? `deleted ${formatSize(freed)} of regenerable build outputs on volumes short of disk`
              : 'its build outputs stay';
            const msg = `no activity for ${idle} minutes (${thresholdWhy(input, minutes)}; last: ${again.decision.last.basis}): ${stopped.summary}; ${deleted}${outputs.kept.length ? `; ${outputs.kept.join('; ')}` : ''}. Run ${restore} to resume it.`;
            const partial = freed.partial ? { freedPartial: true as const } : {};
            writeWorkspaceEvent(path, 'info', 'workspace_idle', msg, { freedBytes: freed.bytes, ...partial, restore });
            return { outcome: 'idle' as const, detail: msg, freedBytes: freed.bytes, ...partial };
          },
          {
            external: true,
            waitMs: 0,
            ownerPurpose: 'idle stage',
            signal: input.operation?.signal,
            declareSpawnsFor: input.operation,
          },
        );
      } catch (error) {
        if (workspaceProcessLockError(error))
          return { outcome: 'kept' as const, detail: 'a stim start holds its metro-start lock' };
        throw error;
      }
    },
    {
      purpose: 'idle stage',
      devServer: false,
      hosted: false,
      hostedMacos: false,
      apksim: false,
      operation: input.operation,
    },
  );
  return run.ran ? run.value : { outcome: 'kept', detail: `in use: ${run.reasons.join('; ')}` };
}

/**
 * The activity pass: every registered workspace with something running whose last activity is older than its
 * `idle.minutes`, and that nothing keeps, goes into the idle stage.
 */
export async function runIdlePass(input: IdlePassInput): Promise<DaemonWorkspaceDecision[]> {
  const decisions: DaemonWorkspaceDecision[] = [];
  const config = input.config;
  if (!config) return decisions;
  const { disk, ...elsewhere } = input;
  for (const [path, project] of Object.entries(config.projects)) {
    let entry: DaemonWorkspaceDecision;
    const here =
      disk?.volumes && !onDiskVolumes(path, disk.volumes)
        ? elsewhere
        : disk?.critical instanceof Set && !onDiskVolumes(path, disk.critical)
          ? { ...input, disk: disk.volumes ? { volumes: disk.volumes } : {} }
          : input;
    try {
      const { candidate: found, decision } = await decide(path, project, here, false);
      if (!found.runs) continue;
      const last = decision?.last ? { basis: decision.last.basis, at: new Date(decision.last.at).toISOString() } : null;
      if (!decision) entry = { path, lastActivity: last, outcome: 'kept', detail: 'kept' in found ? found.kept : '' };
      else if (!decision.stop)
        entry = { path, lastActivity: last, outcome: decision.active ? 'active' : 'kept', detail: decision.reason };
      else if (!input.act) {
        entry = {
          path,
          lastActivity: last,
          outcome: 'would-idle',
          detail: `no activity for ${Math.floor(decision.idleMs / MINUTE_MS)} minutes (${'minutes' in found ? thresholdWhy(here, found.minutes) : thresholdName(here)}; last: ${decision.last.basis})`,
        };
      } else {
        const result = await enterIdleStage(path, project, config, here, disk);
        entry = { path, lastActivity: last, ...result };
      }
    } catch (error) {
      if (isClaimUnavailable(error)) throw error;
      input.operation?.signal.throwIfAborted();
      entry = {
        path,
        lastActivity: null,
        outcome: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    decisions.push(entry);
    if (entry.outcome === 'idle' || entry.outcome === 'would-idle' || entry.outcome === 'failed')
      input.log(
        entry.outcome === 'failed' ? 'warn' : 'info',
        `workspace_${entry.outcome.replace('-', '_')}`,
        `${path}: ${entry.detail}`,
        {
          workspace: path,
        },
      );
  }
  return decisions;
}
