import { statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { type StimContext } from '@stim-cli/core';
import {
  DEVICE_IDLE_SHUTDOWN_KEY,
  DEVICE_METRO_IDLE_STOP_REASON,
  DEVICE_RECLAIM_REASON,
  readDeviceIdleShutdowns,
  type DeviceActivity,
  type DeviceIdleShutdownRecord,
} from '@stim-cli/core/state';
import { formatLongDuration } from '../command-output.ts';
import {
  collectOwnedDeviceActivityAsync,
  workspaceBuildInProgress,
  type OwnedDeviceActivity,
} from '../commands/gc/idle.ts';
import { canonicalPath } from '../commands/gc/paths.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { loadConfig, type Config } from '../workspace/config.ts';
import { workspaceLogsDir } from '../workspace/paths.ts';
import { readWorkspaceState, updateWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import { activityWindowMs } from '../policy/idle.ts';
import { drivenOnlyByAgentDevice, driversKeepDevice, workspaceDeviceLastUseAt } from './activity.ts';
import { deviceSlotKey } from './device-slots.ts';
import { listAllIosSimsAsync, type IosSimRecord } from './ios.ts';
import { type TeardownOutcome, teardownApkSim, teardownOwnedAvd, teardownOwnedIosSim } from './teardown.ts';

const SIM_LIST_TIMEOUT_MS = 10_000;
const MINUTE_MS = 60_000;

/**
 * How long a booted owned device has been idle, when that is at least `idleMs` and nothing keeps it in use: no
 * driver, Stim or agent-device lock, or unreadable activity evidence, no build in the workspace, and no activity for
 * `idleMs`. Null keeps the device running.
 */
export function idleShutdownDueMs(
  activity: DeviceActivity,
  {
    idleMs,
    now,
    buildInProgress,
    pressured = false,
    platform = process.platform,
  }: { idleMs: number; now: number; buildInProgress: boolean; pressured?: boolean; platform?: NodeJS.Platform },
): number | null {
  if (buildInProgress || driversKeepDevice(activity) || (activity.state === 'driven' && activity.unknown?.length))
    return null;
  // The host driver probe runs `ps -axww`, which Windows lacks. Stim drives only Android there, and Android
  // drivers run on-device instrumentation the adb probe reads.
  const unknown = platform === 'win32' ? activity.basis.filter((basis) => basis !== 'driver-process') : activity.basis;
  if (activity.state === 'unknown' && unknown.length > 0) return null;
  const last = Date.parse(activity.lastActivityAt ?? '');
  if (!Number.isFinite(last)) return null;
  const idle = now - last;
  const window = drivenOnlyByAgentDevice(activity)
    ? activityWindowMs('agent-device command', idleMs, pressured)
    : idleMs;
  return idle >= window ? idle : null;
}

interface IdleDecision {
  device: OwnedDeviceActivity;
  idleForMs: number | null;
  keptBecause: () => string;
}

async function listSimsAsync(operation: StimContext | undefined): Promise<IosSimRecord[]> {
  try {
    return await listAllIosSimsAsync({ timeoutMs: SIM_LIST_TIMEOUT_MS, signal: operation?.signal, operation });
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError) throw error;
    operation?.signal.throwIfAborted();
    return [];
  }
}

function idleConfig(root: string | undefined, idleMs: number, now: number): Config | null {
  const config = loadConfig();
  if (!config) return null;
  const self = root === undefined ? undefined : canonicalPath(root);
  const projects = Object.fromEntries(
    Object.entries(config.projects).filter(([path]) => {
      if (self !== undefined && canonicalPath(path) !== self) return false;
      const usedAt = workspaceDeviceLastUseAt(path);
      return !Number.isFinite(usedAt) || now - usedAt >= idleMs;
    }),
  );
  return Object.keys(projects).length ? { ...config, projects } : null;
}

function decisionsFor(
  config: Config,
  devices: readonly OwnedDeviceActivity[],
  idleMs: number,
  now: number,
): IdleDecision[] {
  const builds = new Map(Object.keys(config.projects).map((path) => [path, workspaceBuildInProgress(path)]));
  return devices.map((device) => {
    const buildInProgress = builds.get(device.project) ?? true;
    return {
      device,
      idleForMs: idleShutdownDueMs(device.activity, { idleMs, now, buildInProgress }),
      keptBecause: () =>
        !buildInProgress &&
        device.activity.recent?.viewer &&
        device.activity.lastActivityAt === device.activity.recent.viewer
          ? 'a stim-server client sent it input'
          : `it is not idle for ${formatLongDuration(idleMs)}`,
    };
  });
}

async function idleDecisionsAsync(
  root: string,
  idleMs: number,
  now: number,
  operation: StimContext | undefined,
): Promise<IdleDecision[]> {
  const config = idleConfig(root, idleMs, now);
  if (!config) return [];
  const sims = await listSimsAsync(operation);
  const devices = await collectOwnedDeviceActivityAsync(config, sims, now, undefined, operation?.signal, operation);
  return decisionsFor(config, devices, idleMs, now);
}

export interface IdleShutdownEvent {
  level: 'info' | 'warn';
  event: 'device_idle_shutdown' | 'device_idle_shutdown_failed';
  msg: string;
  skipped?: true;
}

/** Appends an idle shutdown record to the workspace's metro.ndjson, preserving mtime so maintenance writes never look like activity. */
export function writeIdleShutdownEvent(root: string, event: IdleShutdownEvent): void {
  const dir = workspaceLogsDir(root);
  const file = join(dir, 'metro.ndjson');
  let beforeFile: { atime: Date; mtime: Date } | null = null;
  let beforeDir: { atime: Date; mtime: Date } | null = null;
  try {
    const info = statSync(file);
    beforeFile = { atime: info.atime, mtime: info.mtime };
  } catch {}
  try {
    const info = statSync(dir);
    beforeDir = { atime: info.atime, mtime: info.mtime };
  } catch {}
  const writer = createNdjsonWriter(file);
  writer.write({ src: 'metro', ...event });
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
 * Shuts down, through centralized teardown, each of the workspace's owned devices that is still idle for `idleMs`,
 * and records why. `kept` hears why each other booted owned device stays up. The caller holds the workspace's
 * native-run lock, so no `ios` or `android` run is booting or installing on them.
 */
export async function shutDownIdleDevices(
  root: string,
  idleMs: number,
  log: (event: IdleShutdownEvent) => void,
  now: number = Date.now(),
  {
    only,
    reason,
    kept,
    operation,
  }: {
    only?: OwnedDeviceActivity;
    reason?: DeviceIdleShutdownRecord['reason'];
    kept?: (line: string) => void;
    operation?: StimContext;
  } = {},
): Promise<number> {
  let shutDown = 0;
  for (const { device, idleForMs, keptBecause } of await idleDecisionsAsync(root, idleMs, now, operation)) {
    if (
      only &&
      (device.kind !== only.kind ||
        device.id !== only.id ||
        device.project !== only.project ||
        device.slot !== only.slot)
    )
      continue;
    const apksim = device.id.startsWith('apksim:');
    const what = apksim
      ? 'APKSim ' + device.name
      : `${device.kind === 'ios' ? 'simulator' : 'emulator'} ${device.name}`;
    if (idleForMs === null) {
      kept?.(`kept ${what} up: ${keptBecause()}`);
      continue;
    }
    const outcome: TeardownOutcome =
      device.kind === 'ios'
        ? await teardownOwnedIosSim(device.id, { label: device.name, workspace: root, operation })
        : apksim
          ? await teardownApkSim(root, false, operation).then(
              (stopped) => ({ status: stopped ? ('torn-down' as const) : ('missing' as const) }),
              (error: Error) => ({ status: 'failed' as const, reason: error.message }),
            )
          : await teardownOwnedAvd(device.id, {
              owner: { projectPath: device.project, slot: device.slot },
              workspace: root,
              operation,
            });
    if (outcome.status === 'torn-down') {
      shutDown++;
      const idleMinutes = Math.floor(idleForMs / MINUTE_MS);
      try {
        await updateWorkspaceStateAsync(
          root,
          (state) => ({
            ...state,
            [DEVICE_IDLE_SHUTDOWN_KEY]: {
              ...readDeviceIdleShutdowns(state),
              [deviceSlotKey(device.kind, device.slot)]: {
                at: new Date(now).toISOString(),
                idleMinutes,
                ...(reason ? { reason } : {}),
              },
            },
          }),
          undefined,
          { preserveMtime: true },
        );
      } catch (error) {
        log({
          level: 'warn',
          event: 'device_idle_shutdown_failed',
          msg: `shut down idle ${what} but could not record it: ${(error as Error)?.message || error}`,
        });
      }
      log({
        level: 'info',
        event: 'device_idle_shutdown',
        msg: `shut down ${what}, idle ${formatLongDuration(idleForMs)}${reason === DEVICE_RECLAIM_REASON ? ', reclaimed for a waiting run' : reason === DEVICE_METRO_IDLE_STOP_REASON ? ", with Metro's idle stop" : ''}`,
      });
    } else if (outcome.status !== 'missing') {
      log({
        level: 'warn',
        event: 'device_idle_shutdown_failed',
        msg: `could not shut down idle ${what}: ${outcome.reason}`,
        ...(outcome.status === 'skipped' ? { skipped: true as const } : {}),
      });
    }
  }
  return shutDown;
}

/** Forgets the slot's idle shutdown once a run boots its device again. */
export async function clearDeviceIdleShutdown(root: string, platform: string, slot: string = 'default'): Promise<void> {
  const key = deviceSlotKey(platform, slot);
  if (!(key in readDeviceIdleShutdowns(readWorkspaceState(root)))) return;
  await updateWorkspaceStateAsync(root, (state) => {
    const { [key]: _cleared, ...rest } = readDeviceIdleShutdowns(state);
    const { [DEVICE_IDLE_SHUTDOWN_KEY]: _all, ...others } = state;
    return Object.keys(rest).length ? { ...others, [DEVICE_IDLE_SHUTDOWN_KEY]: rest } : others;
  });
}
