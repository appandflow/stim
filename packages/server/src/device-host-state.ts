import { isJsonObject, loadConfig, type HostScreen } from '@stim-cli/core/state';
import { MIN_AGENT_DEVICE_VERSION, readAgentDevicePackageVersion, versionAtLeast } from './agent-driver.ts';
import type { DeviceHostReadiness, ScreenLockSettings } from './protocol.ts';
import { serviceStale } from './service.ts';
import { run } from './stim-host.ts';

/** A Mac's answers for the machines it hosts devices for; each resolves to undefined when it cannot tell in time. */
export interface DeviceHostState {
  screen: () => Promise<HostScreen | undefined>;
  readiness: () => Promise<DeviceHostReadiness | undefined>;
}

const SCREEN_TTL_MS = 5000;
const READINESS_TTL_MS = 60_000;
const ANSWER_WAIT_MS = 1000;
const PROBE_TIMEOUT_MS = 5000;

const osascript = async (script: string): Promise<unknown> =>
  JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], PROBE_TIMEOUT_MS));

// The IOKit root's IOConsoleLocked stays No on a locked macOS 27 session, so this reads the login session's own key,
// which macOS leaves out while the screen is unlocked. Outside a login session there is no dictionary.
const SCREEN_SCRIPT = `
ObjC.import('CoreGraphics');
const session = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary()));
const displays = Ref();
const failed = $.CGGetActiveDisplayList(0, null, displays) !== 0;
JSON.stringify({
  screenLocked: session ? Boolean(session.CGSSessionScreenIsLocked) : null,
  hasDisplay: session && !failed ? displays[0] > 0 : null,
});`;

// CFPreferencesCopyAppValue also finds a value a configuration profile or the ByHost domain sets.
const SETTINGS_SCRIPT = `
ObjC.import('Foundation');
const read = (domain, key) => {
  const value = ObjC.deepUnwrap(ObjC.castRefToObject($.CFPreferencesCopyAppValue($(key), $(domain))));
  return value === undefined ? null : value;
};
JSON.stringify({
  disableScreenLock: read('com.apple.loginwindow', 'DisableScreenLock'),
  askForPassword: read('com.apple.screensaver', 'askForPassword'),
  idleTime: read('com.apple.screensaver', 'idleTime'),
});`;

async function readHostScreen(): Promise<HostScreen | undefined> {
  const value = await osascript(SCREEN_SCRIPT);
  if (!isJsonObject(value)) return undefined;
  const { screenLocked, hasDisplay } = value;
  return {
    screenLocked: typeof screenLocked === 'boolean' ? screenLocked : null,
    hasDisplay: typeof hasDisplay === 'boolean' ? hasDisplay : null,
  };
}

/** A preference `defaults write` may have stored as a boolean, a number or, without a type flag, a string. */
const preferenceNumber = (value: unknown): number | null => {
  if (value === true || value === 'true' || value === 'YES') return 1;
  if (value === false || value === 'false' || value === 'NO') return 0;
  const number = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
  return Number.isInteger(number) && number >= 0 ? number : null;
};

export function parseScreenLockSettings(preferences: unknown, pmset: string | null): ScreenLockSettings | undefined {
  if (!isJsonObject(preferences)) return undefined;
  const flag = (value: unknown) => {
    const number = preferenceNumber(value);
    return number === null ? null : number !== 0;
  };
  const displaysleep = /^\s*displaysleep\s+(\d+)/m.exec(pmset ?? '')?.[1];
  return {
    disableScreenLock: flag(preferences.disableScreenLock),
    askForPassword: flag(preferences.askForPassword),
    idleTimeSeconds: preferenceNumber(preferences.idleTime),
    displaySleepMinutes: displaysleep === undefined ? null : Number(displaysleep),
  };
}

async function readScreenLockSettings(): Promise<ScreenLockSettings | undefined> {
  const [preferences, pmset] = await Promise.all([
    osascript(SETTINGS_SCRIPT),
    run('/usr/bin/pmset', ['-g'], PROBE_TIMEOUT_MS).catch(() => null),
  ]);
  return parseScreenLockSettings(preferences, pmset);
}

/** agent-device 0.21.37 captures an app's own window while macOS 27 shares it; earlier ones can pick the indicator. */
const MACOS_27_AGENT_DEVICE = [0, 21, 37] as const;

/**
 * Why hosted commands cannot use agent-device as `HostedAgentExecutor` starts it: a JavaScript entry under the server's
 * own Node, and any other command as it is, which may look for `node` on the service's PATH.
 */
export async function agentDeviceProblem(
  setting: unknown,
  env: NodeJS.ProcessEnv,
  macosMajor: () => Promise<number>,
): Promise<DeviceHostReadiness['agentDevice']> {
  if (setting !== 'agent-device' && setting !== 'auto') return undefined;
  const wanted = (await macosMajor()) >= 27 ? MACOS_27_AGENT_DEVICE : MIN_AGENT_DEVICE_VERSION;
  const required = wanted.join('.');
  const { resolveAgentDevice } = await import('@stim-cli/agent-driver-agent-device/agent-device-bin');
  let command: string;
  let args: string[];
  try {
    ({ command, args } = resolveAgentDevice(env));
  } catch {
    return { problem: 'missing', version: null, required };
  }
  let version = readAgentDevicePackageVersion(args[0]);
  if (version === null) {
    try {
      version = (await run(command, [...args, '--version'], PROBE_TIMEOUT_MS, env)).trim();
    } catch (error) {
      return /\bnode: (?:No such file or directory|(?:command )?not found)/i.test(String(error))
        ? { problem: 'no-node', version: null, required }
        : undefined;
    }
  }
  return /^\d+\.\d+\.\d+/.test(version) && !versionAtLeast(version, wanted)
    ? { problem: 'outdated', version, required }
    : undefined;
}

const unread = () => undefined;

const macosMajorVersion = async (): Promise<number> =>
  Number((await run('/usr/bin/sw_vers', ['-productVersion'], PROBE_TIMEOUT_MS)).trim().split('.')[0]);

/**
 * Shares one run of `probe` between its callers and keeps the answer for `ttlMs`. A caller waits `ANSWER_WAIT_MS` at
 * most, while the run goes on for the next one.
 */
export function cachedProbe<T>(probe: () => Promise<T | undefined>, ttlMs: number): () => Promise<T | undefined> {
  let running: Promise<T | undefined> | null = null;
  let answer: T | undefined;
  let expires = 0;
  return async () => {
    if (!running && Date.now() < expires) return answer;
    running ??= probe()
      .catch(() => undefined)
      .then((value) => {
        answer = value;
        expires = Date.now() + ttlMs;
        running = null;
        return value;
      });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ANSWER_WAIT_MS, undefined)));
    return Promise.race([running, late]).finally(() => clearTimeout(timer));
  };
}

export function macDeviceHostState({
  env,
  serviceLabel,
}: {
  env: () => NodeJS.ProcessEnv;
  serviceLabel: string | null;
}): DeviceHostState {
  return {
    screen: cachedProbe(readHostScreen, SCREEN_TTL_MS),
    readiness: cachedProbe(async () => {
      const [screenLock, stale, agentDevice] = await Promise.all([
        readScreenLockSettings().catch(unread),
        serviceLabel ? serviceStale(serviceLabel).catch(unread) : undefined,
        Promise.resolve()
          .then(() => agentDeviceProblem(loadConfig()?.hosting?.agentDriver, env(), macosMajorVersion))
          .catch(unread),
      ]);
      return {
        ...(screenLock ? { screenLock } : {}),
        ...(stale && serviceLabel ? { staleService: { label: serviceLabel, reason: stale.reason } } : {}),
        ...(agentDevice ? { agentDevice } : {}),
      };
    }, READINESS_TTL_MS),
  };
}
