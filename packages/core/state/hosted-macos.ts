import { isJsonObject } from './json-file.ts';

/** Sentinel token replacing host-side temporary artifact paths in RPC stdout/stderr until rewritten to the client destination. */
export const HOSTED_ARTIFACT_PATH_PLACEHOLDER = '__STIM_HOSTED_ARTIFACT_PATH__';

/** App slots one host offers; a slot names the host-assigned bundle id `<bundleId>.hosted<slot>`. */
export const HOSTED_MACOS_APP_SLOTS = 64;

/** The ids of the first-party agent drivers stim-server supports over `device-host.agent.exec`. */
export const BUILTIN_AGENT_DRIVERS: readonly ['agent-device', 'argent'] = ['agent-device', 'argent'];

export type BuiltinAgentDriver = (typeof BUILTIN_AGENT_DRIVERS)[number];

/** The values `hosting.agentDriver` takes: `none`, `auto`, or a built-in driver id. */
export const HOSTED_AGENT_DRIVERS: readonly ['none', 'auto', ...typeof BUILTIN_AGENT_DRIVERS] = [
  'none',
  'auto',
  ...BUILTIN_AGENT_DRIVERS,
];

const AGENT_DRIVER_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** A driver name a grant or access record can carry; a client resolves only the drivers it knows. */
export function hostedAgentDriverName(value: unknown): value is string {
  return typeof value === 'string' && value !== 'none' && AGENT_DRIVER_NAME.test(value);
}

/** What a host reports in a macOS offer: no simulator is created, so the choice is the host itself. */
export interface HostedMacosChoice {
  architecture: 'arm64' | 'x86_64';
  /** @pattern ^\d+(\.\d+){0,2}$ */
  macosVersion: string;
}

/** A ready hosted macOS session's identity: the host it runs on and the app slot reserved for it. */
export interface HostedMacosDevice extends HostedMacosChoice {
  /**
   * @asType integer
   * @minimum 1
   * @stimMaximum HOSTED_MACOS_APP_SLOTS
   */
  appSlot: number;
}

/**
 * @pattern ^[a-z][a-z0-9-]{0,31}$
 * @stimNotConst none
 */
type HostedAgentDriverId = string;

/**
 * Agent control the host advertises for one hosted session over the authenticated `device-host` RPC channel.
 * `none` means the host's `hosting.agentDriver` disables hosted agent control or no permitted driver is installed.
 */
export type HostedAgentGrant =
  | { driver: 'none' }
  | {
      driver: HostedAgentDriverId;
      /**
       * Built-in drivers installed and permitted on the hosting Mac for this session.
       * @minItems 1
       * @maxItems 8
       */
      drivers?: HostedAgentDriverId[];
    };

/**
 * Agent control as the client hands it to a coding agent: commands mirror over the authenticated `device-host` RPC
 * channel, with no local remote-config secret file. `setting` names the hosting Mac's setting that enables a driver.
 */
export type HostedAgentAccess =
  | { driver: 'none'; setting: 'hosting.agentDriver' }
  | { driver: string; drivers?: string[]; command: string };

/** Where a workspace's macOS app runs when `stim macos --remote` placed it on another Mac. */
export interface HostedMacosPlacement {
  machine: string;
  session: string;
  appSlot: number;
  appAttempt: string;
  /** The host-assigned id the running app uses, `hostedMacosBundleId(<offered id>, appSlot)`. */
  bundleId: string;
  agent: HostedAgentAccess;
}

export function hostedMacosAppSlot(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= HOSTED_MACOS_APP_SLOTS;
}

export function hostedMacosBundleId(bundleId: string, appSlot: number): string {
  return `${bundleId}.hosted${appSlot}`;
}

export function parseHostedMacosChoice(value: unknown): HostedMacosChoice | null {
  if (
    !isJsonObject(value) ||
    (value.architecture !== 'arm64' && value.architecture !== 'x86_64') ||
    typeof value.macosVersion !== 'string' ||
    !/^\d+(\.\d+){0,2}$/.test(value.macosVersion)
  )
    return null;
  return { architecture: value.architecture, macosVersion: value.macosVersion };
}

export function parseHostedMacosDevice(value: unknown): HostedMacosDevice | null {
  if (
    !isJsonObject(value) ||
    !hostedMacosAppSlot(value.appSlot) ||
    Object.keys(value).some((key) => !['architecture', 'macosVersion', 'appSlot'].includes(key))
  )
    return null;
  const choice = parseHostedMacosChoice(value);
  return choice && { ...choice, appSlot: value.appSlot };
}

function parseAgentDriverList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return null;
  if (!value.every((entry): entry is string => hostedAgentDriverName(entry) && entry.length <= 32)) return null;
  return [...value];
}

export function parseHostedAgentGrant(value: unknown): HostedAgentGrant | null {
  if (!isJsonObject(value)) return null;
  if (value.driver === 'none') return Object.keys(value).length === 1 ? { driver: 'none' } : null;
  if (
    !hostedAgentDriverName(value.driver) ||
    value.driver.length > 32 ||
    Object.keys(value).some((key) => key !== 'driver' && key !== 'drivers')
  )
    return null;
  if (value.drivers === undefined) return { driver: value.driver };
  const drivers = parseAgentDriverList(value.drivers);
  return drivers ? { driver: value.driver, drivers } : null;
}

export function parseHostedAgentAccess(value: unknown): HostedAgentAccess | null {
  if (!isJsonObject(value)) return null;
  if (value.driver === 'none')
    return value.setting === 'hosting.agentDriver' && Object.keys(value).length === 2
      ? { driver: 'none', setting: 'hosting.agentDriver' }
      : null;
  if (
    !hostedAgentDriverName(value.driver) ||
    typeof value.command !== 'string' ||
    !value.command ||
    (value.remoteConfig !== undefined && typeof value.remoteConfig !== 'string') ||
    Object.keys(value).some(
      (key) => key !== 'driver' && key !== 'drivers' && key !== 'command' && key !== 'remoteConfig',
    )
  )
    return null;
  if (value.drivers === undefined) return { driver: value.driver, command: value.command };
  const drivers = parseAgentDriverList(value.drivers);
  return drivers ? { driver: value.driver, drivers, command: value.command } : null;
}

export function parseHostedMacosPlacement(value: unknown): HostedMacosPlacement | null {
  if (
    !isJsonObject(value) ||
    typeof value.machine !== 'string' ||
    !value.machine ||
    typeof value.session !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(value.session) ||
    !hostedMacosAppSlot(value.appSlot) ||
    typeof value.appAttempt !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(value.appAttempt) ||
    typeof value.bundleId !== 'string' ||
    !value.bundleId.endsWith(`.hosted${value.appSlot}`)
  )
    return null;
  const agent = parseHostedAgentAccess(value.agent);
  if (!agent) return null;
  return {
    machine: value.machine,
    session: value.session,
    appSlot: value.appSlot,
    appAttempt: value.appAttempt,
    bundleId: value.bundleId,
    agent,
  };
}
