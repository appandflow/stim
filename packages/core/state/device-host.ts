import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from '../index.ts';
import { loadConfig } from './config.ts';
import { isJsonObject } from './json-file.ts';
import { isTcpPort, MAX_REVERSE_PORTS } from './reverse-ports.ts';
import { leftoverDaemonMode, machineSettingValue } from './settings-registry.ts';
import {
  hostedMacosAppSlot,
  parseHostedMacosChoice,
  parseHostedMacosDevice,
  type HostedAgentGrant,
  type HostedMacosChoice,
  type HostedMacosDevice,
} from './hosted-macos.ts';
import {
  parseHostedWindowsChoice,
  parseHostedWindowsDevice,
  type HostedWindowsChoice,
  type HostedWindowsState,
} from './hosted-windows.ts';
import {
  parseHostedLinuxChoice,
  parseHostedLinuxDevice,
  type HostedLinuxChoice,
  type HostedLinuxState,
} from './hosted-linux.ts';
export type HostedDevicePlatform = 'ios' | 'android' | 'macos' | 'windows' | 'linux';
export function hostedDesktop(platform: unknown): platform is 'macos' | 'windows' | 'linux' {
  return platform === 'macos' || platform === 'windows' || platform === 'linux';
}

/** Deadlines stim-server gives each hosted worker run. Clients derive their waits from these. */
export interface DeviceHostLimits {
  prepareMs: number;
  imageInstallMs: number;
  offerMs: number;
  stopMs: number;
  logsMs: number;
  killGraceMs: number;
}

export const DEVICE_HOST_LIMITS: Readonly<DeviceHostLimits> = {
  prepareMs: 5 * 60_000,
  imageInstallMs: 30 * 60_000,
  offerMs: 30_000,
  stopMs: 90_000,
  logsMs: 15_000,
  killGraceMs: 5000,
};

/** How many parked sessions one reserve inspects, and possibly retires, before it creates a device. */
export const HOSTED_PARKED_CANDIDATES: number = 3;

/** How long a cancelled hosted worker run can take to settle: SIGTERM, SIGKILL after the grace, then it is abandoned. */
export function hostedWorkerSettleMs(limits: Pick<DeviceHostLimits, 'killGraceMs'> = DEVICE_HOST_LIMITS): number {
  return limits.killGraceMs * 2;
}

export interface HostedIosChoice {
  deviceTypeId: string;
  runtimeId: string;
  deviceType: string;
  runtime: string;
  architecture: 'arm64' | 'x86_64';
}

export interface HostedIosDevice extends HostedIosChoice {
  udid: string;
  name: string;
}

export interface HostedAndroidChoice {
  systemImage: string;
  deviceProfile: string;
  architecture: 'arm64-v8a' | 'x86_64';
}

/**
 * @asType integer
 * @minimum 0
 */
type NonNegativeInteger = number;

/** @minimum 0 */
type NonNegativeNumber = number;

/** @minLength 1 */
type NonEmptyString = string;

/**
 * @minLength 1
 * @maxLength 4000
 */
type UnknownDeviceCountReason = string;

type HostedLocalDeviceCount = NonNegativeInteger | { unknown: UnknownDeviceCountReason };

export interface HostedAndroidDevice extends HostedAndroidChoice {
  avdName: string;
  serial: string;
  /**
   * @asType integer
   * @minimum 5554
   * @maximum 5584
   * @multipleOf 2
   */
  consolePort: number;
}

export type HostedDevice =
  | HostedIosDevice
  | HostedAndroidDevice
  | HostedMacosDevice
  | HostedWindowsState
  | HostedLinuxState;

export interface HostedDeviceSelectors {
  /**
   * @minLength 1
   * @maxLength 256
   */
  deviceType?: string;
  /**
   * @minLength 1
   * @maxLength 256
   */
  runtime?: string;
  /**
   * @minLength 1
   * @maxLength 256
   */
  systemImage?: string;
  /**
   * @minLength 1
   * @maxLength 256
   */
  deviceProfile?: string;
}

export interface HostedIosDeviceOfferRequest {
  platform: 'ios';
  /**
   * @minLength 1
   * @maxLength 256
   */
  deviceType?: string;
  /**
   * @minLength 1
   * @maxLength 256
   */
  runtime?: string;
  systemImage?: never;
  deviceProfile?: never;
}

export interface HostedAndroidDeviceOfferRequest {
  platform: 'android';
  /**
   * @minLength 1
   * @maxLength 256
   */
  systemImage?: string;
  /**
   * @minLength 1
   * @maxLength 256
   */
  deviceProfile?: string;
  deviceType?: never;
  runtime?: never;
}

export interface HostedWindowsDeviceOfferRequest {
  platform: 'windows';
  deviceType?: never;
  runtime?: never;
  systemImage?: never;
  deviceProfile?: never;
}

export interface HostedLinuxDeviceOfferRequest {
  platform: 'linux';
  deviceType?: never;
  runtime?: never;
  systemImage?: never;
  deviceProfile?: never;
}

export interface HostedMacosDeviceOfferRequest {
  platform: 'macos';
  deviceType?: never;
  runtime?: never;
  systemImage?: never;
  deviceProfile?: never;
}

/** Platform-specific device selectors: iOS takes deviceType/runtime, Android takes systemImage/deviceProfile, macOS takes none. */
export type HostedDeviceOfferRequest =
  | HostedIosDeviceOfferRequest
  | HostedAndroidDeviceOfferRequest
  | HostedMacosDeviceOfferRequest
  | HostedWindowsDeviceOfferRequest
  | HostedLinuxDeviceOfferRequest;

export type HostedNativeOffer = {
  resources: {
    /**
     * @asType integer
     * @minimum 1
     */
    cpus: number;
    /**
     * Five-minute system load divided by available CPU count.
     * @minimum 0
     */
    loadPerCore: number;
    /** @exclusiveMinimum 0 */
    maxLoadPerCore?: number;
    /** @minimum 0 */
    memoryFreeBytes: number;
    memoryPressure: 'normal' | 'warning' | 'critical' | null;
    /** Available bytes on the Stim home volume, not necessarily the Android AVD volume. */
    workerDiskFreeBytes: NonNegativeNumber | null;
    localDevices?: HostedLocalDeviceCount;
    /** Local owned simulators and emulators by platform; `localDevices` is their sum. Read by the server, never sent to clients. */
    localPlatforms?: HostedLocalPlatformCounts | { unknown: UnknownDeviceCountReason };
  };
  declined: NonEmptyString | null;
} & (
  | { platform: 'ios'; choice: HostedIosChoice | null }
  | {
      platform: 'android';
      choice: HostedAndroidChoice | null;
      /**
       * The system image the host installs before it creates the AVD; absent when the chosen image is installed.
       * @pattern ^system-images;
       */
      installImage?: string;
    }
  | { platform: 'windows'; choice: HostedWindowsChoice | null }
  | { platform: 'linux'; choice: HostedLinuxChoice | null }
  | { platform: 'macos'; choice: HostedMacosChoice | null }
);

/** Why a host's memory pressure refuses a hosted session, or null when it is `normal`. A missing sample is its own reason. */
export function hostedMemoryRefusal(pressure: unknown): string | null {
  if (pressure === 'normal') return null;
  return pressure === 'warning' || pressure === 'critical'
    ? `Host memory pressure is ${pressure}; hosted sessions wait until it is normal.`
    : 'Host memory pressure could not be read; retry shortly.';
}

export interface HostedLocalPlatformCounts {
  /**
   * @asType integer
   * @minimum 0
   */
  ios: number;
  /**
   * @asType integer
   * @minimum 0
   */
  android: number;
}

export type HostedDeviceOffer = HostedNativeOffer & {
  capacity: {
    /**
     * @asType integer
     * @minimum 0
     */
    running: number;
    /**
     * @asType integer
     * @minimum 0
     */
    max: number;
    available: NonNegativeInteger | null;
    local?: HostedLocalDeviceCount;
  };
};

export interface HostedDeviceRequestBase {
  /**
   * @minLength 1
   * @maxLength 4096
   */
  workspace: string;
  /** @pattern ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$ */
  slot: string;
  /** @pattern ^[a-zA-Z0-9_-]{1,128}$ */
  attempt: string;
}

export interface HostedIosDeviceRequest extends HostedDeviceRequestBase, HostedIosDeviceOfferRequest {}

export interface HostedAndroidDeviceRequest extends HostedDeviceRequestBase, HostedAndroidDeviceOfferRequest {}

export interface HostedMacosDeviceRequest extends HostedDeviceRequestBase, HostedMacosDeviceOfferRequest {}

/** A hosted device reservation; selector fields follow the per-platform exclusivity of {@link HostedDeviceOfferRequest}. */
export type HostedDeviceRequest =
  | HostedIosDeviceRequest
  | HostedAndroidDeviceRequest
  | HostedMacosDeviceRequest
  | (HostedDeviceRequestBase & HostedWindowsDeviceOfferRequest)
  | (HostedDeviceRequestBase & HostedLinuxDeviceOfferRequest);

export type HostedDevicePhase = 'preparing' | 'ready' | 'stopping' | 'stopped' | 'unknown';

export interface HostedDeviceSessionFields {
  id: string;
  client: string;
  state: HostedDevicePhase;
  device: HostedDevice | null;
  /**
   * @asType integer
   * @minimum 5554
   * @maximum 5584
   * @multipleOf 2
   */
  consolePort?: number;
  /**
   * @asType integer
   * @minimum 1
   * @stimMaximum HOSTED_MACOS_APP_SLOTS
   */
  appSlot?: number;
  createdAt: string;
  parked?: { at: string };
  /** When the session last became `stopped`; stim-server removes the session's home a grace period later. */
  stoppedAt?: string;
  /** Milliseconds this server ran with no connection from the session's client since it was last connected. */
  clientAbsentMs?: number;
  /** Set when stim-server stopped this session because its client was gone for maintenance.idleStopHours. */
  idleStop?: { at: string; reason: string };
  notice?: string;
  appAttempt?: string;
  agent?: HostedAgentGrant;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 65535
   */
  metroPort?: number;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 65535
   */
  clientMetroPort?: number;
  reverses?: Record<string, number>;
}

export type HostedDeviceSession = HostedDeviceRequest & HostedDeviceSessionFields;

/**
 * The window after which stim-server stops a hosted session whose client is gone: the machine-scope
 * `maintenance.idleStopHours` of the home it runs in, 0 unless `daemon.mode` is on. An invalid value is reported so
 * the caller stops nothing.
 */
export function hostedIdleStopHours(env: NodeJS.ProcessEnv): { hours: number } | { invalid: string } {
  const mode = machineSettingValue('daemon.mode', { config: loadConfig(), env });
  if (mode.error) return { invalid: mode.error };
  if (mode.value !== 'on' || leftoverDaemonMode(loadConfig(), env)) return { hours: 0 };
  const hours = machineSettingValue('maintenance.idleStopHours', { config: loadConfig(), env });
  if (hours.error) return { invalid: hours.error };
  return typeof hours.value === 'number'
    ? { hours: hours.value }
    : { invalid: 'maintenance.idleStopHours is not a number' };
}

export function deviceHostRoot(): string {
  return join(configDir(), 'server', 'device-host-sessions');
}

export function deviceHostAreasRoot(): string {
  return join(configDir(), 'device-host', 'sessions');
}

export function deviceHostArea(id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid hosted session id.');
  return join(deviceHostAreasRoot(), id);
}

/** The area of every hosted session that has one, whether or not the journal still lists it. */
export function deviceHostAreas(): string[] {
  const root = join(configDir(), 'device-host', 'sessions');
  try {
    return readdirSync(root)
      .filter((id) => /^[a-f0-9-]{36}$/.test(id))
      .map((id) => join(root, id));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

export function parseHostedChoice(value: unknown): HostedIosChoice | null {
  if (!isJsonObject(value)) return null;
  const { deviceTypeId, runtimeId, deviceType, runtime, architecture } = value;
  if (
    typeof deviceTypeId !== 'string' ||
    !deviceTypeId ||
    typeof runtimeId !== 'string' ||
    !runtimeId ||
    typeof deviceType !== 'string' ||
    !deviceType ||
    typeof runtime !== 'string' ||
    !runtime ||
    (architecture !== 'arm64' && architecture !== 'x86_64')
  )
    return null;
  return { deviceTypeId, runtimeId, deviceType, runtime, architecture };
}

export function parseHostedDevice(value: unknown): HostedIosDevice | null {
  if (!isJsonObject(value) || value.avdName !== undefined) return null;
  const choice = parseHostedChoice(value);
  const { udid, name } = value;
  if (!choice || typeof udid !== 'string' || !/^[a-fA-F0-9-]{36}$/.test(udid) || typeof name !== 'string') return null;
  return { ...choice, udid, name };
}

export function parseHostedAndroidDevice(value: unknown): HostedAndroidDevice | null {
  if (!isJsonObject(value)) return null;
  const { avdName, consolePort, systemImage, deviceProfile, architecture } = value;
  if (
    value.udid !== undefined ||
    typeof avdName !== 'string' ||
    !/^stim-[A-Za-z0-9._-]+$/.test(avdName) ||
    !hostedConsolePort(consolePort) ||
    value.serial !== `emulator-${consolePort}` ||
    typeof systemImage !== 'string' ||
    !/^system-images;android-\d+;[^;\s]+;(arm64-v8a|x86_64)$/.test(systemImage) ||
    typeof deviceProfile !== 'string' ||
    !deviceProfile ||
    (architecture !== 'arm64-v8a' && architecture !== 'x86_64') ||
    !systemImage.endsWith(`;${architecture}`)
  )
    return null;
  return { avdName, serial: `emulator-${consolePort}`, consolePort, systemImage, deviceProfile, architecture };
}

/** Android Emulator -help-port defines the supported even console ports as 5554 through 5584. */
export function hostedConsolePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 5554 && value <= 5584 && value % 2 === 0;
}

export function parseHostedPlatformDevice(value: unknown, platform: HostedDevicePlatform): HostedDevice | null {
  return platform === 'ios'
    ? parseHostedDevice(value)
    : platform === 'android'
      ? parseHostedAndroidDevice(value)
      : platform === 'windows'
        ? parseHostedWindowsDevice(value)
        : platform === 'linux'
          ? parseHostedLinuxDevice(value)
          : parseHostedMacosDevice(value);
}

export function hostedDeviceId(device: HostedDevice): string {
  return 'udid' in device
    ? device.udid
    : 'avdName' in device
      ? device.avdName
      : 'linuxRelease' in device
        ? `linux-${device.appSlot}`
        : 'windowsVersion' in device
          ? `windows-${device.appSlot}`
          : `macos-${device.appSlot}`;
}

export function parseHostedRequest(value: unknown): HostedDeviceRequest | null {
  if (
    !isJsonObject(value) ||
    (value.platform !== 'ios' && value.platform !== 'android' && !hostedDesktop(value.platform))
  )
    return null;
  if (
    typeof value.workspace !== 'string' ||
    !value.workspace ||
    value.workspace.length > 4096 ||
    /[\0\r\n]/.test(value.workspace)
  )
    return null;
  if (
    typeof value.slot !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.slot) ||
    ['constructor', 'prototype', '__proto__', 'web'].includes(value.slot)
  )
    return null;
  if (typeof value.attempt !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.attempt)) return null;
  const selectors = parseHostedOfferRequest(value);
  return selectors ? { workspace: value.workspace, slot: value.slot, attempt: value.attempt, ...selectors } : null;
}

export function parseHostedOfferRequest(value: unknown): HostedDeviceOfferRequest | null {
  if (
    !isJsonObject(value) ||
    (value.platform !== 'ios' && value.platform !== 'android' && !hostedDesktop(value.platform))
  )
    return null;
  if (
    ['deviceType', 'runtime', 'systemImage', 'deviceProfile'].some(
      (key) =>
        value[key] !== undefined &&
        (typeof value[key] !== 'string' || !value[key] || value[key].length > 256 || /[\0\r\n]/.test(value[key])),
    )
  )
    return null;
  if (
    (value.platform === 'ios'
      ? ['systemImage', 'deviceProfile']
      : value.platform === 'android'
        ? ['deviceType', 'runtime']
        : ['deviceType', 'runtime', 'systemImage', 'deviceProfile']
    ).some((key) => value[key] !== undefined)
  )
    return null;
  if (value.platform === 'ios') {
    return {
      platform: 'ios',
      ...(typeof value.deviceType === 'string' ? { deviceType: value.deviceType } : {}),
      ...(typeof value.runtime === 'string' ? { runtime: value.runtime } : {}),
    };
  }
  if (value.platform === 'android') {
    return {
      platform: 'android',
      ...(typeof value.systemImage === 'string' ? { systemImage: value.systemImage } : {}),
      ...(typeof value.deviceProfile === 'string' ? { deviceProfile: value.deviceProfile } : {}),
    };
  }
  return { platform: value.platform };
}

export function parseHostedLocalDeviceCount(value: unknown): number | { unknown: string } | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (isJsonObject(value) && typeof value.unknown === 'string' && value.unknown)
    return { unknown: value.unknown.slice(0, 4000) };
  return null;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function parseHostedLocalPlatformCounts(value: unknown): HostedLocalPlatformCounts | { unknown: string } | null {
  if (isJsonObject(value) && isCount(value.ios) && isCount(value.android))
    return { ios: value.ios, android: value.android };
  if (isJsonObject(value) && typeof value.unknown === 'string' && value.unknown)
    return { unknown: value.unknown.slice(0, 4000) };
  return null;
}

export function parseHostedNativeOffer(value: unknown): HostedNativeOffer | null {
  if (!isJsonObject(value) || !isJsonObject(value.resources)) return null;
  const { resources } = value;
  const local = parseHostedLocalDeviceCount(resources.localDevices);
  if (resources.localDevices !== undefined && local === null) return null;
  const localPlatforms = parseHostedLocalPlatformCounts(resources.localPlatforms);
  if (resources.localPlatforms !== undefined && localPlatforms === null) return null;
  if (
    (value.platform !== 'ios' && value.platform !== 'android' && !hostedDesktop(value.platform)) ||
    (value.declined !== null &&
      (typeof value.declined !== 'string' || !value.declined || value.declined.length > 4000)) ||
    !Number.isInteger(resources.cpus) ||
    Number(resources.cpus) < 1 ||
    ['loadPerCore', 'memoryFreeBytes'].some(
      (key) => typeof resources[key] !== 'number' || !Number.isFinite(resources[key]) || resources[key] < 0,
    ) ||
    (resources.workerDiskFreeBytes !== null &&
      (typeof resources.workerDiskFreeBytes !== 'number' ||
        !Number.isFinite(resources.workerDiskFreeBytes) ||
        resources.workerDiskFreeBytes < 0)) ||
    (resources.memoryPressure !== null &&
      resources.memoryPressure !== 'normal' &&
      resources.memoryPressure !== 'warning' &&
      resources.memoryPressure !== 'critical')
  )
    return null;
  let choice: HostedNativeOffer['choice'] = null;
  if (value.choice !== null) {
    if (value.platform === 'ios') {
      const parsed = parseHostedChoice(value.choice);
      if (!parsed) return null;
      choice = {
        deviceType: parsed.deviceType,
        runtime: parsed.runtime,
        deviceTypeId: parsed.deviceTypeId,
        runtimeId: parsed.runtimeId,
        architecture: parsed.architecture,
      };
    } else if (value.platform === 'windows') {
      choice = parseHostedWindowsChoice(value.choice);
      if (!choice) return null;
    } else if (value.platform === 'linux') {
      choice = parseHostedLinuxChoice(value.choice);
      if (!choice) return null;
    } else if (value.platform === 'macos') {
      choice = parseHostedMacosChoice(value.choice);
      if (!choice) return null;
    } else {
      const selected = value.choice;
      if (
        !isJsonObject(selected) ||
        typeof selected.systemImage !== 'string' ||
        !/^system-images;android-\d+;[^;\s]+;(arm64-v8a|x86_64)$/.test(selected.systemImage) ||
        typeof selected.deviceProfile !== 'string' ||
        !selected.deviceProfile ||
        (selected.architecture !== 'arm64-v8a' && selected.architecture !== 'x86_64') ||
        !selected.systemImage.endsWith(`;${selected.architecture}`)
      )
        return null;
      choice = {
        systemImage: selected.systemImage,
        deviceProfile: selected.deviceProfile,
        architecture: selected.architecture,
      };
    }
  } else if (!value.declined) return null;
  return {
    platform: value.platform,
    choice,
    ...(choice && 'systemImage' in choice && value.installImage === choice.systemImage
      ? { installImage: choice.systemImage }
      : {}),
    declined: value.declined,
    resources: {
      cpus: resources.cpus,
      loadPerCore: resources.loadPerCore,
      ...(typeof resources.maxLoadPerCore === 'number' &&
      Number.isFinite(resources.maxLoadPerCore) &&
      resources.maxLoadPerCore > 0
        ? { maxLoadPerCore: resources.maxLoadPerCore }
        : {}),
      memoryFreeBytes: resources.memoryFreeBytes,
      memoryPressure: resources.memoryPressure,
      workerDiskFreeBytes: resources.workerDiskFreeBytes,
      ...(local !== null ? { localDevices: local } : {}),
      ...(localPlatforms !== null ? { localPlatforms } : {}),
    },
  } as HostedNativeOffer;
}

/** A missing established journal or malformed record is a refusal, never an empty reservation set. */
export function readHostedSessions(): HostedDeviceSession[] {
  const root = deviceHostRoot();
  try {
    readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        if (readdirSync(deviceHostAreasRoot()).length)
          throw new Error(`Hosted session journal is missing while worker areas remain: ${root}`, { cause: error });
      } catch (areaError) {
        if ((areaError as NodeJS.ErrnoException).code !== 'ENOENT') throw areaError;
      }
      return [];
    }
    throw error;
  }
  const value: unknown = JSON.parse(readFileSync(join(root, 'sessions.json'), 'utf8'));
  if (!isJsonObject(value) || value.version !== 1 || !Array.isArray(value.sessions))
    throw new Error(`Malformed hosted session journal: ${root}`);
  const ids = new Set<string>();
  return value.sessions.map((entry): HostedDeviceSession => {
    if (
      !isJsonObject(entry) ||
      !parseHostedRequest(entry) ||
      typeof entry.id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(entry.id) ||
      ids.has(entry.id) ||
      typeof entry.client !== 'string' ||
      !entry.client ||
      typeof entry.createdAt !== 'string' ||
      !['preparing', 'ready', 'stopping', 'stopped', 'unknown'].includes(String(entry.state)) ||
      (entry.platform === 'android' && !hostedConsolePort(entry.consolePort)) ||
      (hostedDesktop(entry.platform) ? !hostedMacosAppSlot(entry.appSlot) : entry.appSlot !== undefined) ||
      (entry.device !== null && !parseHostedPlatformDevice(entry.device, entry.platform as HostedDevicePlatform)) ||
      (hostedDesktop(entry.platform) &&
        entry.device !== null &&
        (entry.device as HostedMacosDevice | HostedWindowsState | HostedLinuxState).appSlot !== entry.appSlot) ||
      (entry.platform === 'android' &&
        entry.device !== null &&
        (entry.device as HostedAndroidDevice).consolePort !== entry.consolePort) ||
      (entry.state === 'ready' && entry.device === null) ||
      (entry.parked !== undefined &&
        (!isJsonObject(entry.parked) ||
          typeof entry.parked.at !== 'string' ||
          !Number.isFinite(Date.parse(entry.parked.at)) ||
          new Date(entry.parked.at).toISOString() !== entry.parked.at ||
          entry.state !== 'stopped' ||
          hostedDesktop(entry.platform))) ||
      (entry.stoppedAt !== undefined &&
        (typeof entry.stoppedAt !== 'string' || !Number.isFinite(Date.parse(entry.stoppedAt)))) ||
      (entry.clientAbsentMs !== undefined &&
        (typeof entry.clientAbsentMs !== 'number' ||
          !Number.isFinite(entry.clientAbsentMs) ||
          entry.clientAbsentMs < 0)) ||
      (entry.idleStop !== undefined &&
        (!isJsonObject(entry.idleStop) ||
          typeof entry.idleStop.at !== 'string' ||
          !Number.isFinite(Date.parse(entry.idleStop.at)) ||
          typeof entry.idleStop.reason !== 'string')) ||
      (entry.notice !== undefined && typeof entry.notice !== 'string') ||
      (entry.appAttempt !== undefined &&
        (typeof entry.appAttempt !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.appAttempt))) ||
      (entry.clientMetroPort !== undefined &&
        (typeof entry.clientMetroPort !== 'number' ||
          !Number.isInteger(entry.clientMetroPort) ||
          entry.clientMetroPort < 1 ||
          entry.clientMetroPort > 65535 ||
          entry.platform !== 'android')) ||
      (entry.metroPort !== undefined &&
        (typeof entry.metroPort !== 'number' ||
          !Number.isInteger(entry.metroPort) ||
          entry.metroPort < 1 ||
          entry.metroPort > 65535)) ||
      (entry.reverses !== undefined &&
        (!isJsonObject(entry.reverses) ||
          Object.keys(entry.reverses).length > MAX_REVERSE_PORTS ||
          Object.entries(entry.reverses).some(
            ([port, worker]) => !isTcpPort(Number(port)) || !isTcpPort(worker) || hostedDesktop(entry.platform),
          )))
    )
      throw new Error(`Malformed hosted session record: ${root}`);
    ids.add(entry.id);
    return entry as unknown as HostedDeviceSession;
  });
}

/** The private worker's exact device record; an absent record is unresolved after creation started. */
export function readHostedDevice(home: string): HostedIosDevice;
export function readHostedDevice(home: string, platform: 'android'): HostedAndroidDevice;
export function readHostedDevice(home: string, platform: 'windows'): HostedWindowsState;
export function readHostedDevice(home: string, platform: 'linux'): HostedLinuxState;
export function readHostedDevice(home: string, platform: 'macos'): HostedMacosDevice;
export function readHostedDevice(home: string, platform: HostedDevicePlatform): HostedDevice;
export function readHostedDevice(home: string, platform: HostedDevicePlatform = 'ios'): HostedDevice {
  const value: unknown = JSON.parse(readFileSync(join(home, 'hosted-device.json'), 'utf8'));
  const device = parseHostedPlatformDevice(value, platform);
  if (!device) throw new Error('The hosted device record is malformed.');
  return device;
}

export function readHostedDeviceLedger(
  home: string,
  options: { required?: boolean } = {},
): { ios: string[]; android: string[]; web: string[] } | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(home, 'created-devices.json'), 'utf8'));
  } catch (error) {
    if (!options.required && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (
    !isJsonObject(value) ||
    value.version !== 1 ||
    !['ios', 'android', 'web'].every(
      (key) => Array.isArray(value[key]) && value[key].every((id: unknown) => typeof id === 'string'),
    )
  )
    throw new Error('The hosted device ownership ledger is malformed.');
  return value as { ios: string[]; android: string[]; web: string[] };
}

/** Hosted sessions use isolated homes: only one exact device of their platform may appear in this ledger. */
export function assertHostedDeviceLedger(
  home: string,
  id: string,
  platform: HostedDevicePlatform = 'ios',
  options: { allowEmpty?: boolean } = {},
): 'listed' | 'empty' {
  const value = readHostedDeviceLedger(home, { required: !hostedDesktop(platform) });
  if (!value && hostedDesktop(platform)) return 'empty';
  if (value && !value.ios.length && !value.android.length && !value.web.length) {
    if (hostedDesktop(platform) || options.allowEmpty) return 'empty';
  }
  if (
    !value ||
    value.ios.length !== (platform === 'ios' ? 1 : 0) ||
    (platform === 'ios' && value.ios[0] !== id) ||
    value.android.length !== (platform === 'android' ? 1 : 0) ||
    (platform === 'android' && value.android[0] !== id) ||
    value.web.length !== 0
  )
    throw new Error('The hosted device ownership ledger is missing, malformed or names another device.');
  return 'listed';
}
