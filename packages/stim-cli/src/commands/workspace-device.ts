import { readFileSync } from 'node:fs';
import {
  hostedNativeRecords,
  macosAppState,
  parseHostedNativePlacement,
  parseMacosRecord,
  readDeviceIdleShutdowns,
  readIdleStop,
  type HostedAgentAccess,
  type WorkspaceState,
} from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
import { resolveOwnedAvdSerialAsync } from '../devices/android.ts';
import { deviceSlotKey, parseDeviceSlotKey, projectDeviceSlots } from '../devices/device-slots.ts';
import { remoteProfilePath } from '../engine/agent-device.ts';
import { deviceRouterSessionName } from '../engine/devicerouter.ts';
import { deviceLeasePath, leaseIsExpired, parseLease, parseWorkspaceLeases } from '../engine/device-lease.ts';
import { parseRemoteSession, readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { liveWebRecord, readWebRecord } from '../web/state.ts';
import type { ProjectRecord } from '../workspace/config.ts';

type Platform = 'ios' | 'android';

/**
 * A device or app this workspace may drive: its owned simulator, emulator, or macOS app, a leased phone,
 * a Stim-hosted session, an EAS Simulator session, or the page of its owned Chrome.
 */
export interface WorkspaceDevice {
  platform: Platform | 'macos' | 'web';
  slot: string;
  kind: 'owned' | 'physical' | 'hosted' | 'eas' | 'devicerouter';
  /** The UDID, serial, local macOS bundleId, or web targetId; null for hosted or stopped emulator/app. */
  id: string | null;
  name: string | null;
  /** The owned emulator's AVD, which revive names it by. */
  avdName?: string;
  /** Isolated bundleId for local or hosted macOS apps. */
  bundleId?: string;
  /** Hosting machine name for `kind === 'hosted'`. */
  machine?: string;
  /** Hosted session UUID for `kind === 'hosted'`. */
  session?: string;
  /** Hosted agent capability advertised by the hosting Mac. */
  agent?: HostedAgentAccess;
  /** EAS Simulator remote config path (`kind === 'eas'` only). */
  remoteConfig?: string | null;
  /** Recorded AGENT_DEVICE_STATE_DIR active when a DeviceRouter booking was created (null = default ~/.agent-device). */
  stateDir?: string | null;
  sessionId?: string;
  /** The owned Chrome's DevTools port, while the page is live. */
  cdpPort?: number;
}

export interface WorkspaceDeviceRefusal {
  code: string;
  message: string;
  remedy: string;
}

function liveLease(platform: Platform, id: string, token: string, now: number): { name: string | null } | null {
  try {
    const lease = parseLease(readFileSync(deviceLeasePath(platform, id), 'utf8'));
    return lease && lease.token === token && !leaseIsExpired(lease, now) ? { name: lease.deviceName } : null;
  } catch {
    return null;
  }
}

/** This workspace's devices from its config and state alone, without asking simctl or adb. */
export function workspaceDevices(
  project: ProjectRecord | null,
  state: WorkspaceState | null,
  now: number = Date.now(),
): WorkspaceDevice[] {
  const devices: WorkspaceDevice[] = [];
  for (const { slot, platforms } of projectDeviceSlots(project)) {
    const ios = platforms.ios;
    if (ios?.owned && typeof ios.deviceUdid === 'string') {
      devices.push({ platform: 'ios', slot, kind: 'owned', id: ios.deviceUdid, name: ios.deviceName ?? null });
    }
    const android = platforms.android;
    if (android?.owned && typeof android.avdName === 'string') {
      devices.push({
        platform: 'android',
        slot,
        kind: 'owned',
        id: null,
        name: android.avdName,
        avdName: android.avdName,
      });
    }
  }
  for (const platform of ['ios', 'android'] as const) {
    for (const [slot, raw] of Object.entries(hostedNativeRecords(state, platform))) {
      const placement = parseHostedNativePlacement(raw, platform);
      if (!placement) continue;
      const local = devices.filter((device) => device.platform === platform && device.slot === slot);
      for (const device of local) devices.splice(devices.indexOf(device), 1);
      devices.push({
        platform,
        slot,
        kind: 'hosted',
        id: null,
        name: null,
        machine: placement.machine,
        session: placement.session,
        agent: placement.agent,
      });
    }
  }
  const macos = parseMacosRecord(state?.macos);
  if (macos) {
    if (macos.host) {
      devices.push({
        platform: 'macos',
        slot: 'default',
        kind: 'hosted',
        id: null,
        name: macos.displayName ?? macos.product,
        bundleId: macos.host.bundleId,
        machine: macos.host.machine,
        session: macos.host.session,
        agent: macos.host.agent,
      });
    } else {
      const status = macosAppState(macos);
      const running = status !== null && (status.state === 'running' || status.state === 'orphaned');
      devices.push({
        platform: 'macos',
        slot: 'default',
        kind: 'owned',
        id: running ? macos.bundleId : null,
        name: macos.displayName ?? macos.product,
        bundleId: macos.bundleId,
      });
    }
  }
  const remote = parseRemoteSession(state);
  if (remote?.platform && !remote.pending) {
    const index = devices.findIndex((device) => device.platform === remote.platform && device.slot === 'default');
    if (index !== -1) devices.splice(index, 1);
    if (remote.backend === 'devicerouter') {
      devices.push({
        platform: remote.platform,
        slot: 'default',
        kind: 'devicerouter',
        id: null,
        name: remote.vendor ? `DeviceRouter (${remote.vendor})` : 'DeviceRouter',
        sessionId: remote.sessionId,
        stateDir: remote.stateDir ?? null,
        ...(remote.sessionName ? { session: remote.sessionName } : {}),
      });
    } else {
      devices.push({
        platform: remote.platform,
        slot: 'default',
        kind: 'eas',
        id: null,
        name: null,
        sessionId: remote.sessionId,
      });
    }
  }
  for (const [key, record] of Object.entries(parseWorkspaceLeases(state?.deviceLeases))) {
    const parsed = parseDeviceSlotKey(key);
    if (!parsed) continue;
    const lease = liveLease(parsed.platform, record.id, record.token, now);
    if (lease) devices.push({ ...parsed, kind: 'physical', id: record.id, name: lease.name });
  }
  return devices;
}

/** Whether the selected device needs `stim revive` first: Metro or the device itself was stopped for being idle. */
export function needsRevive(
  project: ProjectRecord | null,
  state: WorkspaceState | null,
  device: Pick<WorkspaceDevice, 'kind' | 'platform' | 'slot'>,
): boolean {
  if (device.kind !== 'owned' || device.platform === 'web' || device.platform === 'macos') return false;
  if (readIdleStop(state) && typeof project?.metroPort === 'number') return true;
  return deviceSlotKey(device.platform, device.slot) in readDeviceIdleShutdowns(state);
}

export async function resolveWorkspaceDevices(
  root: string,
  project: ProjectRecord | null,
  state: WorkspaceState | null,
  opts: { androidEnv?: NodeJS.ProcessEnv; skipAndroidDiscovery?: boolean } = {},
): Promise<WorkspaceDevice[]> {
  const devices = workspaceDevices(project, state);
  for (const device of devices) {
    if (device.kind === 'eas') device.remoteConfig = remoteProfilePath(root);
    else if (
      device.kind === 'devicerouter' &&
      !device.session &&
      (device.platform === 'ios' || device.platform === 'android')
    ) {
      device.session = deviceRouterSessionName(root, device.platform);
    }
  }
  const launches = readWorkspaceLaunches(root);
  const androidOperation = opts.androidEnv ? { ...processContext(root), env: opts.androidEnv } : undefined;
  for (const device of devices) {
    if (device.platform !== 'android' || device.kind !== 'owned' || !device.avdName) continue;
    if (opts.skipAndroidDiscovery) continue;
    const recorded = launches[deviceSlotKey('android', device.slot)]?.deviceId;
    const resolved = await resolveOwnedAvdSerialAsync(device.avdName, {
      ...(recorded ? { preferredSerial: recorded } : {}),
      ...(androidOperation ? { operation: androidOperation } : {}),
    });
    device.id = resolved.serial ?? null;
  }
  const browser = readWebRecord(root);
  if (browser) {
    const live = liveWebRecord(browser);
    devices.push({
      platform: 'web',
      slot: 'default',
      kind: 'owned',
      id: live?.targetId ?? null,
      name: null,
      ...(live ? { cdpPort: live.cdpPort } : {}),
    });
  }
  return devices;
}

export async function reviveWorkspaceDevice(
  root: string,
  device: Pick<WorkspaceDevice, 'platform' | 'id' | 'avdName'>,
  {
    commandName,
    binaryName,
    env,
    note,
  }: {
    commandName: string;
    binaryName: string;
    env: NodeJS.ProcessEnv;
    note: (line: string) => void;
  },
): Promise<{ refusal: WorkspaceDeviceRefusal; exitCode: number } | null> {
  const apkSim = device.id?.startsWith('apksim:');
  note(
    `${commandName}: reviving this workspace's ${device.platform === 'ios' ? 'simulator' : apkSim ? 'APKSim' : 'emulator'} after its idle stop.`,
  );
  try {
    const { runOperation } = await import('../run-operation.ts');
    const entered = await runOperation({ caller: 'cli', command: 'revive', plan: false, cwd: root, env });
    if ('refusal' in entered) return { refusal: entered.refusal, exitCode: 1 };
  } catch {}
  const { reviveInProcess, reviveLines } = await import('./revive.ts');
  const { result, interrupted } = await reviveInProcess(root, {
    note,
    requestedDevice: device.platform === 'ios' || apkSim ? device.id : (device.avdName ?? null),
    env,
  });
  if (!result.ok)
    return {
      refusal: {
        code: result.error.code,
        message: result.error.message,
        remedy: result.error.remedy ?? 'Run `stim revive` and follow its remedy.',
      },
      exitCode: interrupted ?? 1,
    };
  if (interrupted !== null)
    return {
      refusal: {
        code: 'STIM_CANCELLED',
        message: `${commandName} was interrupted after the revive, so ${binaryName} did not run.`,
        remedy: `Run the ${commandName} command again.`,
      },
      exitCode: interrupted,
    };
  for (const line of reviveLines(result.facts, Date.now())) note(line);
  return null;
}
