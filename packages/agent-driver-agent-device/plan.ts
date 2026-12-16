import { extname } from 'node:path';
import type { HostedAgentTarget } from '@stim-cli/agent-driver';
import { isJsonObject, REFUSED_DEVICE_COMMANDS } from './device-policy.ts';

export { REFUSED_DEVICE_COMMANDS } from './device-policy.ts';

export interface AgentDeviceWorkspaceDevice {
  platform: 'ios' | 'android' | 'macos' | 'web';
  slot: string;
  kind: 'owned' | 'physical' | 'hosted' | 'eas' | 'devicerouter';
  /** The UDID, serial, local macOS bundleId, or web targetId; null for hosted or stopped emulator/app. */
  id: string | null;
  name: string | null;
  avdName?: string;
  /** Isolated bundleId for local or hosted macOS apps. */
  bundleId?: string;
  /** Hosting machine name for `kind === 'hosted'`. */
  machine?: string;
  /** Hosted session UUID for `kind === 'hosted'`. */
  session?: string;
  /** Hosted agent capability advertised for this session. */
  agent?: { driver: 'none'; setting: 'hosting.agentDriver' } | { driver: string; drivers?: string[]; command: string };
  /** EAS Simulator remote config path (`kind === 'eas'` only). */
  remoteConfig?: string | null;
  /** Recorded AGENT_DEVICE_STATE_DIR active when a DeviceRouter booking was created (null = default ~/.agent-device). */
  stateDir?: string | null;
  sessionId?: string;
  cdpPort?: number;
}

export interface AgentDeviceRefusal {
  code: string;
  message: string;
  remedy: string;
}

export interface AgentDevicePlan {
  device: AgentDeviceWorkspaceDevice;
  command: string | null;
  /** The element a targeted command acts on: its first positional. */
  target: string | undefined;
  /** The arguments agent-device gets: the agent's, without Stim's and agent-device's selection flags. */
  args: string[];
  /** The agent's own `--session`, if any. */
  session: string | undefined;
}

export interface AgentDeviceClientArtifact {
  kind: 'screenshot' | 'record-start' | 'record-stop';
  destPath: string | null;
  ext?: string;
}

export type HostedAgentDeviceArtifactOp =
  | { kind: 'screenshot' | 'record-start'; tempPath: string; ext: string }
  | { kind: 'record-stop'; tempPath?: string; ext: string };

export interface HostedAgentDevicePlan {
  command: string;
  target: string | undefined;
  args: string[];
  sessionName: string;
  artifactOp: HostedAgentDeviceArtifactOp | null;
}

/** agent-device's device lifecycle commands; Stim boots devices only through admission. */
const REFUSED_LOCAL_COMMANDS: Readonly<Record<string, string>> = {
  boot: "Stim boots this workspace's devices itself, through admission. Run `stim revive` to boot it after an idle stop, or `stim ios|android` to boot it and launch the app.",
  shutdown:
    "Stim shuts this workspace's devices down itself. Run `stim stop` to stop the workspace and shut its device down, or `stim agent-device close` to end the session.",
};

/** Commands allowed on a hosted macOS app session (scoped to the workspace's isolated bundleId). */
export const MACOS_HOSTED_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'open',
  'close',
  'snapshot',
  'wait',
  'find',
  'get',
  'is',
  'click',
  'fill',
  'press',
  'type',
  'focus',
  'scroll',
  'screenshot',
  'batch',
]);

/** agent-device flags that take a separate value, so the value is neither the command nor its target. */
export const AGENT_DEVICE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config',
  '--level',
  '--timeout',
  '--wait',
  '--depth',
  '-d',
  '--scope',
  '-s',
  '--count',
  '--pointer-count',
  '--keyframes',
  '--fps',
  '--quality',
  '--scale',
  '--pixel-density',
  '--screen-mask',
  '--crop-on',
  '--capture-backend',
  '--threshold',
  '--activity',
  '--interval-ms',
  '--delay-ms',
  '--duration-ms',
  '--hold-ms',
  '--jitter-px',
  '--pixels',
  '--until',
  '--max-passes',
  '--pause-ms',
  '--pattern',
  '--include',
  '--retention-ms',
  '--settle-quiet',
  '--state-dir',
  '--pick',
  '--daemon-base-url',
  '--daemon-auth-token',
  '--surface',
  '--out',
  '--baseline',
  '-b',
  '--steps',
  '--steps-file',
  '--on-error',
  '--max-steps',
  '--app',
  '--target-app',
  '--button',
  '--header',
  '--retries',
  '--kind',
  '--artifacts-dir',
  '--search-path',
  '--artifact',
  '--dsym',
  '--report-junit',
  '--reporter',
  '--metro-host',
  '--metro-port',
  '--metro-kind',
  '--startup-timeout-ms',
  '--probe-timeout-ms',
  '--project-root',
  '--runtime-file',
  '--metro-project-root',
  '--metro-runtime-file',
  '--launch-console',
  '--launch-args',
  '--launch-url',
  '--bundle-url',
  '--template',
  '--os',
  '--os-version',
  '--provider-os-version',
  '--image-tag',
  '--device-mode',
  '--device-baseline',
  '--record-as',
  '--provider',
  '--provider-session',
  '--provider-app',
  '--provider-project',
  '--provider-build',
  '--provider-session-name',
  '--provider-device-type',
  '--provider-device-orientation',
  '--device-orientation',
  '--provider-geo-location',
  '--geo-location',
  '--provider-timezone',
  '--timezone',
  '--provider-appium-version',
  '--appium-version',
  '--provider-language',
  '--language',
  '--provider-locale',
  '--locale',
  '--provider-network-profile',
  '--network-profile',
  '--provider-custom-network',
  '--custom-network',
  '--provider-network-hosts',
  '--aws-project-arn',
  '--aws-device-arn',
  '--aws-app-arn',
  '--aws-region',
  '--aws-interaction-mode',
  '--reason',
  '--ttl-ms',
  '--shard-all',
  '--shard-split',
  '--ios-simulator-device-set',
  '--device-set',
  '--ios-xctestrun-file',
  '--ios-xctest-derived-data-path',
  '--ios-xctest-env-dir',
  '--derived-data',
  '--xctest-runner',
  '--runner-app',
  '--developer-dir',
  '--android-device-allowlist',
  '--env',
  '-e',
  '--from',
  '--plan-digest',
]);

/** Explicit allowlist of boolean flags permitted before the command name on hosted agent-device calls. */
const HOSTED_LEADING_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  '--json',
  '--verbose',
  '-v',
  '--debug',
  '--quiet',
  '-q',
  '--no-color',
]);

/** Command aliases normalized across local and hosted planners. */
const AGENT_DEVICE_COMMAND_ALIASES: Readonly<Record<string, string>> = {
  launch: 'open',
  relaunch: 'open',
  tap: 'press',
  'long-press': 'longpress',
};

function normalizeAgentDeviceCommand(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return Object.hasOwn(AGENT_DEVICE_COMMAND_ALIASES, trimmed)
    ? (AGENT_DEVICE_COMMAND_ALIASES[trimmed] ?? trimmed)
    : trimmed;
}

/** agent-device flags that pick another daemon or config, which could reach a device Stim did not bind. */
const ISOLATED_DAEMON_FLAGS = ['--state-dir', '--daemon-base-url', '--daemon-auth-token', '--config'] as const;

/** Commands that select a device but take no `--session`. */
export const SESSIONLESS_COMMANDS: ReadonlySet<string> = new Set(['device']);

/** agent-device 0.21.47's command names (`agent-device help commands`). */
export const AGENT_DEVICE_COMMANDS: ReadonlySet<string> = new Set(
  (
    'action-button alert app-switcher apps appstate artifacts audio auth back batch boot capabilities cdp click ' +
    'clipboard close connect connection daemon debug device devices diff disconnect doctor events fill find focus fold gesture ' +
    'get hardware-button help home hover install install-from-source is keyboard launch logs longpress mcp metro network ' +
    'long-press open orientation perf plugins prepare press proxy push react-devtools react-native record reinstall relaunch replay ' +
    'screenshot scroll session settings shutdown snapshot swipe takeover tap telephony test trace trigger-app-event ' +
    'tv-remote type uninstall viewport wait web'
  ).split(' '),
);

/** Commands that take no device selection flags; agent-device refuses them with one. */
export const UNSELECTED_COMMANDS: ReadonlySet<string> = new Set([
  'help',
  'daemon',
  'auth',
  'plugins',
  'mcp',
  'proxy',
  'connection',
  'connect',
  'web',
  'disconnect',
]);

/** Commands whose first positional is the element they act on. */
export const TARGETED_COMMANDS: ReadonlySet<string> = new Set([
  'press',
  'tap',
  'click',
  'fill',
  'longpress',
  'long-press',
  'hover',
  'focus',
]);

/** Commands agent-device records with a point. */
export const POINT_COMMANDS: ReadonlySet<string> = new Set([...TARGETED_COMMANDS, 'scroll', 'swipe']);

/** Single-action commands that did nothing when they answered that the session was gone, so running them again is safe. */
export const REOPENABLE_COMMANDS: ReadonlySet<string> = new Set(
  'snapshot screenshot press tap click scroll swipe longpress long-press type fill back home get is find wait hover focus'.split(
    ' ',
  ),
);

/** CLI flags refused on hosted agent-device commands (host paths, daemon routing, foreign device selection, launch inputs). */
const HOSTED_REFUSED_FLAGS: ReadonlySet<string> = new Set([
  '--udid',
  '--serial',
  '--device',
  '--remote-config',
  '--state-dir',
  '--daemon-base-url',
  '--daemon-auth-token',
  '--daemon-transport',
  '--daemon-server-mode',
  '--config',
  '--host',
  '--port',
  '--public-origin',
  '--out',
  '--save-script',
  '--baseline',
  '-b',
  '--launch-console',
  '--launch-args',
  '--launch-url',
  '--bundle-url',
  '--artifacts-dir',
  '--steps-file',
  '--search-path',
  '--retain-paths',
  '--artifact',
  '--dsym',
  '--report-junit',
  '--reporter',
  '--metro-host',
  '--metro-port',
  '--metro-kind',
  '--startup-timeout-ms',
  '--probe-timeout-ms',
  '--project-root',
  '--runtime-file',
  '--metro-project-root',
  '--metro-runtime-file',
  '--public-base-url',
  '--proxy-base-url',
  '--bearer-token',
  '--listen-host',
  '--status-host',
  '--ios-simulator-device-set',
  '--device-set',
  '--ios-xctestrun-file',
  '--ios-xctest-derived-data-path',
  '--ios-xctest-env-dir',
  '--derived-data',
  '--xctest-runner',
  '--runner-app',
  '--developer-dir',
  '--android-device-allowlist',
  '--install-source',
  '--os',
  '--os-version',
  '--provider-os-version',
  '--image-tag',
  '--physical',
  '--device-mode',
  '--device-baseline',
  '--record',
  '--record-as',
  '--record-video',
  '--fullscreen',
  '--full',
  '-f',
  '--template',
  '--provider',
  '--provider-session',
  '--provider-app',
  '--provider-project',
  '--provider-build',
  '--provider-session-name',
  '--provider-device-type',
  '--provider-device-orientation',
  '--device-orientation',
  '--provider-geo-location',
  '--geo-location',
  '--provider-timezone',
  '--timezone',
  '--provider-appium-version',
  '--appium-version',
  '--provider-language',
  '--language',
  '--provider-locale',
  '--locale',
  '--provider-network-profile',
  '--network-profile',
  '--provider-custom-network',
  '--custom-network',
  '--provider-network-hosts',
  '--provider-network-logs',
  '--provider-no-resign-app',
  '--aws-project-arn',
  '--aws-device-arn',
  '--aws-app-arn',
  '--aws-region',
  '--aws-interaction-mode',
  '--reason',
  '--ttl-ms',
  '--shard-all',
  '--shard-split',
  '--tenant',
  '--run-id',
  '--lease-id',
  '--lease-backend',
  '--session-isolation',
  '--session-lock',
  '--target',
  '--headless',
  '--remote',
  '--text-stdin',
]);

/** Single-letter short flags refused on hosted devices (checked individually and inside bundled flags like `-if`). */
const HOSTED_REFUSED_SHORT_LETTERS: ReadonlySet<string> = new Set(['f', 'b']);

function normalizeStepKey(key: string): string {
  return key.replace(/[-_]/g, '').toLowerCase();
}

/** Batch step JSON keys refused on hosted devices (normalized without `-`/`_`, lowercased). */
const HOSTED_REFUSED_STEP_KEYS: ReadonlySet<string> = new Set(
  [
    'out',
    'saveScript',
    'sessionSaveScript',
    'baseline',
    'launchConsole',
    'launchArgs',
    'launchUrl',
    'bundleUrl',
    'artifactsDir',
    'stepsFile',
    'searchPath',
    'retainPaths',
    'installSource',
    'metroProjectRoot',
    'projectRoot',
    'metroRuntimeFile',
    'runtimeFile',
    'metroPublicBaseUrl',
    'publicBaseUrl',
    'metroProxyBaseUrl',
    'proxyBaseUrl',
    'metroBearerToken',
    'bearerToken',
    'metroListenHost',
    'listenHost',
    'metroStatusHost',
    'statusHost',
    'iosSimulatorDeviceSet',
    'deviceSet',
    'simulatorSetPath',
    'iosXctestrunFile',
    'iosXctestDerivedDataPath',
    'iosXctestEnvDir',
    'derivedData',
    'xctestRunner',
    'runnerApp',
    'developerDir',
    'androidDeviceAllowlist',
    'artifact',
    'dsym',
    'reportJunit',
    'reporter',
    'metroHost',
    'metroPort',
    'metroKind',
    'startupTimeoutMs',
    'probeTimeoutMs',
    'surface',
    'os',
    'osVersion',
    'providerOsVersion',
    'imageTag',
    'physical',
    'deviceMode',
    'deviceBaseline',
    'record',
    'recordAs',
    'recordVideo',
    'screenshotFullscreen',
    'fullscreen',
    'full',
    'perfTemplate',
    'template',
    'provider',
    'providerSession',
    'providerSessionId',
    'providerApp',
    'providerProject',
    'providerBuild',
    'providerSessionName',
    'providerDeviceType',
    'providerDeviceOrientation',
    'deviceOrientation',
    'providerGeoLocation',
    'geoLocation',
    'providerTimezone',
    'timezone',
    'providerAppiumVersion',
    'appiumVersion',
    'providerLanguage',
    'language',
    'providerLocale',
    'locale',
    'providerNetworkProfile',
    'networkProfile',
    'providerCustomNetwork',
    'customNetwork',
    'providerNetworkHosts',
    'providerNetworkLogs',
    'providerNoResignApp',
    'awsProjectArn',
    'awsDeviceArn',
    'awsAppArn',
    'awsRegion',
    'awsInteractionMode',
    'reason',
    'ttlMs',
    'shardAll',
    'shardSplit',
    'tenant',
    'runId',
    'leaseId',
    'leaseBackend',
    'sessionIsolation',
    'sessionLock',
    'headless',
    'remote',
    'textStdin',
    'udid',
    'serial',
    'device',
    'platform',
    'remoteConfig',
    'stateDir',
    'daemonBaseUrl',
    'daemonAuthToken',
    'daemonTransport',
    'daemonServerMode',
    'proxyHost',
    'proxyPort',
    'publicOrigin',
    'config',
    'runtime',
    'batchSteps',
    'steps',
    'batchOnError',
    'onError',
    'batchMaxSteps',
    'maxSteps',
  ].map(normalizeStepKey),
);

const VALUE_FLAGS = ['--platform', '--udid', '--serial', '--device', '--session', '--remote-config', '--slot'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

const KIND_ORDER: AgentDeviceWorkspaceDevice['kind'][] = ['physical', 'hosted', 'eas', 'devicerouter', 'owned'];
const SAFE_SESSION_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_EXT = /^\.[A-Za-z0-9]{1,8}$/;
const DEFAULT_HOSTED_SESSION = 'stim-hosted';

function refusal(code: string, message: string, remedy: string): { refusal: AgentDeviceRefusal } {
  return { refusal: { code, message, remedy } };
}

function validAppId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && !/[\\:/]/.test(value) && !value.includes(String.fromCharCode(0))
  );
}

// agent-device stats a push payload as a host path before it reads inline JSON (payload-input.ts).
function inlineJsonObject(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text.startsWith('{') || !text.endsWith('}') || text.includes('/../')) return false;
  try {
    return isJsonObject(JSON.parse(text));
  } catch {
    return false;
  }
}

export function safeArtifactExt(pathOrExt: string | undefined, fallback: string): string {
  if (!pathOrExt) return fallback;
  const ext = SAFE_EXT.test(pathOrExt) ? pathOrExt : extname(pathOrExt);
  return SAFE_EXT.test(ext) ? ext.toLowerCase() : fallback;
}

function rawPositionals(rest: readonly string[]): number[] {
  const found: number[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (AGENT_DEVICE_VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith('-')) found.push(i);
  }
  return found;
}

/**
 * The positions of the positional arguments, past the values of agent-device's value flags. The command is the
 * first known command name among them, so a value of a flag agent-device adds later cannot pass for it; a command
 * this list does not know yet falls back to the first positional.
 */
export function positionals(rest: readonly string[]): number[] {
  const found = rawPositionals(rest);
  const known = found.findIndex((index) => {
    const normalized = normalizeAgentDeviceCommand(rest[index]) ?? '';
    return AGENT_DEVICE_COMMANDS.has(normalized) || Object.hasOwn(REFUSED_DEVICE_COMMANDS, normalized);
  });
  return known > 0 ? found.slice(known) : found;
}

/** Whether the arguments only ask agent-device about itself, so they need no workspace. */
export function needsNoWorkspace(argv: readonly string[]): boolean {
  const [first] = argv;
  return first === undefined || ['--help', '-h', '--version', '-V', 'help'].includes(first);
}

function readFlags(argv: readonly string[]): { flags: Partial<Record<ValueFlag, string>>; rest: string[] } | string {
  const flags: Partial<Record<ValueFlag, string>> = {};
  const rest: string[] = [];
  const queue = [...argv];
  for (let arg = queue.shift(); arg !== undefined; arg = queue.shift()) {
    const flag = VALUE_FLAGS.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (!flag) {
      rest.push(arg);
      continue;
    }
    const value = arg === flag ? queue.shift() : arg.slice(flag.length + 1);
    if (value === undefined || value === '') return `${flag} needs a value.`;
    flags[flag] = value;
  }
  return { flags, rest };
}

/** The arguments of a command that selects no device, such as `daemon status`, without Stim's flags; null otherwise. */
export function unselectedArgs(argv: readonly string[]): string[] | null {
  const read = readFlags(argv);
  if (typeof read === 'string') return null;
  const [at = -1] = positionals(read.rest);
  const command = read.rest[at];
  if (command === undefined || !UNSELECTED_COMMANDS.has(command)) return null;
  const session = read.flags['--session'];
  return [...read.rest, ...(session === undefined ? [] : ['--session', session])];
}

function describe(device: AgentDeviceWorkspaceDevice): string {
  if (device.platform === 'web') return 'owned Chrome page';
  if (device.platform === 'macos') {
    return device.kind === 'hosted' ? 'hosted macOS app' : `macOS app ${device.bundleId ?? device.id ?? ''}`.trim();
  }
  const what =
    device.kind === 'eas'
      ? `EAS Simulator session ${device.sessionId}`
      : device.kind === 'devicerouter'
        ? `DeviceRouter session ${device.sessionId}`
        : device.kind === 'hosted'
          ? `hosted ${device.platform === 'ios' ? 'iOS simulator' : 'Android emulator'}`
          : device.kind === 'physical'
            ? `${device.platform === 'ios' ? 'iPhone' : 'Android phone'} ${device.id}`
            : `${device.platform === 'ios' ? 'simulator' : 'emulator'} ${device.id ?? device.avdName}`;
  return device.slot === 'default' ? what : `${what} (slot ${device.slot})`;
}

/** Strips `--surface app` and refuses any other `--surface` value for macOS apps. */
function enforceMacosSurface(args: readonly string[]): { args: string[] } | { refusal: AgentDeviceRefusal } {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--surface' || arg.startsWith('--surface=')) {
      const value = arg === '--surface' ? args[++i] : arg.slice('--surface='.length);
      if (value !== 'app') {
        return refusal(
          'STIM_BAD_ARG',
          `stim agent-device drives only this workspace's isolated macOS app (--surface app), not --surface ${value ?? ''}.`,
          'Leave out --surface or pass --surface app.',
        );
      }
      continue;
    }
    out.push(arg);
  }
  return { args: out };
}

/** Enforces that `open`/`close` (and aliases `launch`/`relaunch`) and `--app`/`--target-app` on a macOS app target only the workspace's isolated `bundleId`. */
function enforceMacosAppScope(
  args: readonly string[],
  command: string | null,
  bundleId: string | undefined,
): { args: string[] } | { refusal: AgentDeviceRefusal } {
  if (!bundleId) return { args: [...args] };
  const normalizedCommand = normalizeAgentDeviceCommand(command);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--app' || arg === '--target-app' || arg.startsWith('--app=') || arg.startsWith('--target-app=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i];
      if (value !== bundleId) {
        return refusal(
          'STIM_BAD_ARG',
          `stim agent-device on this workspace's macOS app targets only ${bundleId}, not --app ${value ?? ''}.`,
          `Leave out --app or pass ${bundleId}.`,
        );
      }
    }
  }
  if (normalizedCommand !== 'open' && normalizedCommand !== 'close') return { args: [...args] };
  const pos = positionals(args);
  const cmdAt = pos[0];
  if (cmdAt === undefined) return { args: [...args] };
  const extraPos = pos.slice(1);
  if (extraPos.length === 0) {
    if (normalizedCommand === 'open') {
      const next = [...args];
      next.splice(cmdAt + 1, 0, bundleId);
      return { args: next };
    }
    return { args: [...args] };
  }
  const firstExtra = extraPos[0];
  const appArg = firstExtra === undefined ? undefined : args[firstExtra];
  if (extraPos.length > 1 || appArg !== bundleId) {
    return refusal(
      'STIM_BAD_ARG',
      `stim agent-device ${normalizedCommand} on this workspace's macOS app targets only ${bundleId}, not ${appArg ?? 'another app'}.`,
      `Leave out the app argument or pass ${bundleId}.`,
    );
  }
  return { args: [...args] };
}

function macosBatchOpenRefusal(stepCommand: string): AgentDeviceRefusal {
  return {
    code: 'STIM_BAD_ARG',
    message: `Refused batch step ${stepCommand.trim()}: a batch on this workspace's macOS app cannot open, launch or relaunch an app.`,
    remedy: 'Run `stim agent-device open` first, then batch the remaining steps.',
  };
}

function enforceMacosBatchScope(
  args: readonly string[],
  command: string | null,
  bundleId: string,
): { refusal: AgentDeviceRefusal } | null {
  if (command === 'replay' || command === 'test') {
    return refusal(
      'STIM_BAD_ARG',
      `stim agent-device ${command} is not available on this workspace's macOS app: Stim cannot check a script for opens of another app.`,
      "Run `stim agent-device open`, then pass the script's steps inline with `stim agent-device batch --steps '<json>'`.",
    );
  }
  if (command !== 'batch') return null;
  const inline = "Pass the steps once, inline, with `stim agent-device batch --steps '<json>'`.";
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--steps-file' || arg?.startsWith('--steps-file=')) {
      return refusal(
        'STIM_BAD_ARG',
        "Refused batch --steps-file on this workspace's macOS app: Stim cannot check a steps file for opens of another app.",
        inline,
      );
    }
    if (arg === '--steps') values.push(args[++i] ?? '');
    else if (arg?.startsWith('--steps=')) values.push(arg.slice('--steps='.length));
  }
  let steps: unknown;
  try {
    steps = values.length === 1 ? JSON.parse(values[0] ?? '') : undefined;
  } catch {
    steps = undefined;
  }
  const malformed = refusal(
    'STIM_BAD_ARG',
    "Refused batch on this workspace's macOS app: --steps must be one JSON array of steps, each with a command name.",
    inline,
  );
  if (!Array.isArray(steps)) return malformed;
  for (const step of steps) {
    if (!isJsonObject(step) || typeof step.command !== 'string') return malformed;
    const raw = step.command;
    const stepCommand = normalizeAgentDeviceCommand(raw);
    if (stepCommand === 'open') return { refusal: macosBatchOpenRefusal(raw) };
    if (stepCommand === 'batch' || stepCommand === 'replay' || stepCommand === 'test') {
      return refusal(
        'STIM_BAD_ARG',
        `Refused batch step ${raw.trim()}: a batch on this workspace's macOS app cannot run batch, replay or test.`,
        'Put the actions themselves in this batch as steps.',
      );
    }
    const named: unknown[] = [];
    for (const object of [step.input, step.flags]) {
      if (!isJsonObject(object)) continue;
      for (const [key, value] of Object.entries(object)) {
        const normalized = normalizeStepKey(key);
        if (normalized === 'app' || normalized === 'targetapp') named.push(value);
        if (normalized === 'surface' && value !== 'app') {
          return refusal(
            'STIM_BAD_ARG',
            `Refused batch step ${raw.trim()}: stim agent-device drives only this workspace's isolated macOS app, not surface ${String(value)}.`,
            'Remove surface from the batch step.',
          );
        }
      }
    }
    if (stepCommand === 'close' && Array.isArray(step.positionals)) named.push(...step.positionals);
    const foreign = named.find((value) => value !== bundleId);
    if (foreign !== undefined) {
      return refusal(
        'STIM_BAD_ARG',
        `Refused batch step ${raw.trim()}: this workspace's macOS app targets only ${bundleId}, not ${String(foreign)}.`,
        `Leave out the app or pass ${bundleId}.`,
      );
    }
  }
  return null;
}

/**
 * Picks this workspace's device for an agent-device command. `--slot` picks the slot, `--platform` the platform
 * when the slot has several; a phone the workspace leases is preferred to its hosted or owned device. A named UDID,
 * serial, device name or remote config must be one of the workspace's, and `boot`/`shutdown` are refused.
 */
export function planAgentDevice(
  devices: readonly AgentDeviceWorkspaceDevice[],
  argv: readonly string[],
): AgentDevicePlan | { refusal: AgentDeviceRefusal } {
  const read = readFlags(argv);
  if (typeof read === 'string') return refusal('STIM_BAD_ARG', read, 'Pass the flag with its value.');
  const { flags, rest } = read;
  const [at = -1, next = -1] = positionals(rest);
  const rawCommand = rest[at];
  const command = normalizeAgentDeviceCommand(rawCommand);
  const refused =
    command === null
      ? undefined
      : command === 'close' && rest.includes('--shutdown')
        ? REFUSED_LOCAL_COMMANDS.shutdown
        : REFUSED_LOCAL_COMMANDS[command];
  if (refused) {
    return refusal(
      'STIM_BAD_ARG',
      `stim agent-device does not run ${command}: Stim owns the lifecycle of this workspace's devices.`,
      refused,
    );
  }
  const slot = flags['--slot'] ?? 'default';
  const asked = flags['--platform'];
  const platform = asked === 'apple' ? 'ios' : asked;
  if (
    platform !== undefined &&
    platform !== 'ios' &&
    platform !== 'android' &&
    platform !== 'macos' &&
    platform !== 'web'
  ) {
    return refusal(
      'STIM_BAD_ARG',
      `stim agent-device drives this workspace's iOS, Android and macOS apps and its owned Chrome page, not --platform ${asked}.`,
      'Pass --platform ios, android, macos or web, or leave it out.',
    );
  }
  const where = slot === 'default' ? '' : ` in slot ${slot}`;
  const listed = devices.map(describe).join(', ') || 'none';
  const inSlot = devices.filter((device) => device.slot === slot);
  const native = inSlot.filter((device) => device.platform !== 'web');
  let candidates = platform ? inSlot.filter((device) => device.platform === platform) : native.length ? native : inSlot;
  const named = flags['--udid'] ?? flags['--serial'];
  if (named !== undefined) {
    candidates = candidates.filter((device) => device.id === named);
    if (!candidates.length) {
      return refusal(
        'STIM_BAD_ARG',
        `${named} is not a device of this workspace${where}; stim agent-device drives only its own devices (${listed}).`,
        'Leave out --udid and --serial: stim agent-device selects the workspace device itself. Use --slot or --platform to pick another of its devices.',
      );
    }
  }
  const name = flags['--device'];
  if (name !== undefined) {
    candidates = candidates.filter((device) => device.name === name);
    if (!candidates.length) {
      return refusal(
        'STIM_BAD_ARG',
        `${name} is not a device of this workspace${where}; stim agent-device drives only its own devices (${listed}).`,
        'Leave out --device: stim agent-device selects the workspace device itself.',
      );
    }
  }
  if (!candidates.length) {
    return refusal(
      'STIM_NO_DEVICE',
      `This workspace has no ${platform ? `${platform} ` : ''}device${where} for agent-device to drive (its devices: ${listed}).`,
      (platform === 'web' || platform === 'macos') && slot !== 'default'
        ? `Leave out --slot: the ${platform === 'web' ? 'owned Chrome page' : 'macOS app'} belongs to the default slot.`
        : `Run \`stim ${platform ?? 'ios|android|macos|web'}${slot === 'default' ? '' : ` --slot ${slot}`}\` first.`,
    );
  }
  const distinctPlatforms = [...new Set(candidates.map((device) => device.platform))];
  if (distinctPlatforms.length > 1) {
    return refusal(
      'STIM_BAD_ARG',
      `This workspace has multiple devices${where} (${distinctPlatforms.join(', ')}).`,
      `Pass --platform ${distinctPlatforms.join(' or --platform ')}.`,
    );
  }
  const [device] = candidates.toSorted((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  if (!device)
    return refusal('STIM_NO_DEVICE', 'This workspace has no device to drive.', 'Run `stim ios|android|macos` first.');
  const config = flags['--remote-config'];
  if (config !== undefined && (device.kind !== 'eas' || config !== device.remoteConfig)) {
    return refusal(
      'STIM_BAD_ARG',
      `${config} is not the agent-device remote config of this workspace's device.`,
      device.kind === 'hosted'
        ? 'Leave out --remote-config: stim agent-device routes hosted commands directly over stim-server RPC.'
        : device.kind === 'devicerouter'
          ? "Leave out --remote-config: stim agent-device targets this workspace's DeviceRouter session with --session."
          : "Leave out --remote-config: stim agent-device passes the remote session's config itself.",
    );
  }
  let finalArgs = rest;
  if (device.platform === 'macos') {
    const surfaced = enforceMacosSurface(finalArgs);
    if ('refusal' in surfaced) return surfaced;
    const scoped = enforceMacosAppScope(surfaced.args, command, device.bundleId);
    if ('refusal' in scoped) return scoped;
    if (device.bundleId) {
      const batchScope = enforceMacosBatchScope(scoped.args, command, device.bundleId);
      if (batchScope) return batchScope;
    }
    finalArgs = scoped.args;
  }
  const second = rest[next];
  return {
    device,
    command,
    target:
      command && TARGETED_COMMANDS.has(command) && second !== undefined && !second.startsWith('-') ? second : undefined,
    args: finalArgs,
    session: flags['--session'],
  };
}

/**
 * The full local agent-device arguments for a plan (`owned`, `physical`, `web`, `eas`).
 * Hosted sessions (`device.kind === 'hosted'`) do not run a local `agent-device` binary and use `device-host.agent.exec` instead.
 */
export function localAgentDeviceArgs(
  plan: AgentDevicePlan,
  defaultSession: string,
  easRemoteProfilePath: string,
): { args: string[]; session: string | null } | { refusal: AgentDeviceRefusal } {
  const { device } = plan;
  if (device.kind === 'eas') {
    return {
      args: [
        ...plan.args,
        ...(plan.session ? ['--session', plan.session] : []),
        '--remote-config',
        easRemoteProfilePath,
      ],
      session: null,
    };
  }
  const sessionless = plan.command !== null && SESSIONLESS_COMMANDS.has(plan.command);
  if (device.kind === 'devicerouter') {
    if (!device.session) {
      return refusal(
        'STIM_NO_DEVICE',
        "This workspace's DeviceRouter session is missing its session name.",
        `Run \`stim ${device.platform} --remote devicerouter\` to reconnect.`,
      );
    }
    if (sessionless) {
      return refusal(
        'STIM_BAD_ARG',
        `stim agent-device ${plan.command} is not supported on a DeviceRouter session because DeviceRouter routes commands by --session.`,
        'Use a session-scoped command such as snapshot, press, fill, open, or screenshot.',
      );
    }
    const routed = plan.args.find((arg) =>
      ISOLATED_DAEMON_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
    );
    if (routed) {
      return refusal(
        'STIM_BAD_ARG',
        `stim agent-device runs DeviceRouter commands on this workspace's cloud session, not one picked with ${routed.split('=')[0]}.`,
        `Leave out ${routed.split('=')[0]}.`,
      );
    }
    if (plan.session !== undefined && plan.session !== device.session) {
      return refusal(
        'STIM_BAD_ARG',
        `This workspace's DeviceRouter device is bound to session "${device.session}", not "${plan.session}".`,
        "Leave out --session: stim agent-device passes the workspace's DeviceRouter session itself.",
      );
    }
    return {
      args: [...plan.args, '--session', device.session],
      session: null,
    };
  }
  const name = plan.session ?? defaultSession;
  if (device.platform === 'web') {
    if (device.id === null) {
      return refusal(
        'STIM_NO_DEVICE',
        "This workspace's owned Chrome is not running.",
        'Run `stim web` to open the page in it.',
      );
    }
    const routed = plan.args.find((arg) =>
      ISOLATED_DAEMON_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
    );
    if (routed) {
      return refusal(
        'STIM_BAD_ARG',
        `stim agent-device runs web commands on this workspace's own agent-device daemon, not one picked with ${routed.split('=')[0]}.`,
        `Leave out ${routed.split('=')[0]}.`,
      );
    }
    return { args: [...plan.args, '--platform', 'web', ...(sessionless ? [] : ['--session', name])], session: null };
  }
  if (device.platform === 'macos') {
    if (device.id === null || !device.bundleId) {
      return refusal(
        'STIM_NO_DEVICE',
        "This workspace's macOS app is not running.",
        'Run `stim macos` to build and launch it.',
      );
    }
    const routed = plan.args.find((arg) =>
      ISOLATED_DAEMON_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
    );
    if (routed) {
      return refusal(
        'STIM_BAD_ARG',
        `stim agent-device runs macOS commands on this workspace's own agent-device daemon, not one picked with ${routed.split('=')[0]}.`,
        `Leave out ${routed.split('=')[0]}.`,
      );
    }
    return {
      args: [
        ...plan.args,
        '--platform',
        'macos',
        ...(plan.command === 'open' ? ['--surface', 'app'] : []),
        ...(sessionless ? [] : ['--session', name]),
      ],
      session: sessionless ? null : name,
    };
  }
  if (device.id === null) {
    return refusal(
      'STIM_NO_DEVICE',
      `This workspace's ${describe(device)} is not running.`,
      `Run \`stim ${device.platform}${device.slot === 'default' ? '' : ` --slot ${device.slot}`}\` to boot it and launch the app.`,
    );
  }
  return {
    args: [
      ...plan.args,
      '--platform',
      device.platform,
      device.platform === 'ios' ? '--udid' : '--serial',
      device.id,
      ...(sessionless ? [] : ['--session', name]),
    ],
    session: sessionless ? null : name,
  };
}

function hasHelpFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (AGENT_DEVICE_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

/**
 * Extracts any local output artifact path on the client side before forwarding `args` over `device-host.agent.exec`.
 * The local path never travels to the hosting Mac; only `artifactExt` is forwarded so the host writes into its own
 * session-private temp directory and returns the artifact bytes.
 */
export function prepareHostedAgentDeviceClientArgs(plan: AgentDevicePlan): {
  args: string[];
  artifact: AgentDeviceClientArtifact | null;
} {
  const command = normalizeAgentDeviceCommand(plan.command);
  const sessionSuffix = plan.session ? ['--session', plan.session] : [];
  if ((command !== 'screenshot' && command !== 'record') || hasHelpFlag(plan.args)) {
    return { args: [...plan.args, ...sessionSuffix], artifact: null };
  }

  const out: string[] = [];
  let destPath: string | null = null;
  for (let i = 0; i < plan.args.length; i++) {
    const arg = plan.args[i];
    if (arg === undefined) continue;
    if (arg === '--out') {
      const next = plan.args[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        destPath = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--out=')) {
      destPath = arg.slice('--out='.length) || null;
      continue;
    }
    out.push(arg);
  }

  const pos = positionals(out);
  const cmdAt = pos[0];
  if (cmdAt === undefined) return { args: [...out, ...sessionSuffix], artifact: null };

  if (command === 'screenshot') {
    const pathIdx = pos[1];
    if (pathIdx !== undefined) {
      destPath = out[pathIdx] ?? destPath;
      out.splice(pathIdx, 1);
    }
    const ext = safeArtifactExt(destPath ?? undefined, '.png');
    return { args: [...out, ...sessionSuffix], artifact: { kind: 'screenshot', destPath, ext } };
  }

  const actionIdx = pos[1];
  const action = actionIdx !== undefined ? out[actionIdx]?.trim().toLowerCase() : undefined;
  if (action === 'start') {
    const pathIdx = pos[2];
    if (pathIdx !== undefined) {
      destPath = out[pathIdx] ?? destPath;
      out.splice(pathIdx, 1);
    }
    const ext = safeArtifactExt(destPath ?? undefined, '.mp4');
    return { args: [...out, ...sessionSuffix], artifact: { kind: 'record-start', destPath, ext } };
  }
  if (action === 'stop') {
    return { args: [...out, ...sessionSuffix], artifact: { kind: 'record-stop', destPath } };
  }
  return { args: [...out, ...sessionSuffix], artifact: null };
}

function validateHostedPositionals(
  target: HostedAgentTarget,
  command: string,
  posArgs: readonly string[],
  appFlags: readonly string[],
): AgentDeviceRefusal | null {
  for (const appFlag of appFlags) {
    if (target.platform === 'macos') {
      if (appFlag !== target.bundleId) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused --app ${appFlag}: a hosted macOS session allows only its isolated bundle id (${target.bundleId}).`,
          remedy: `Leave out --app or pass ${target.bundleId}.`,
        };
      }
    } else if (!validAppId(appFlag)) {
      return {
        code: 'STIM_BAD_ARG',
        message: 'App selectors on a hosted device accept only installed app names or bundle ids, never paths.',
        remedy: 'Pass an installed app bundle identifier without path separators.',
      };
    }
  }
  if (command === 'open' || command === 'close') {
    if (target.platform === 'macos') {
      if (posArgs.length > 1 || (posArgs.length === 1 && posArgs[0] !== target.bundleId)) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused ${command}: a hosted macOS session allows only its isolated bundle id (${target.bundleId}).`,
          remedy: `Run \`stim agent-device ${command} ${target.bundleId}\` or leave out the bundle id.`,
        };
      }
      return null;
    }
    if (!posArgs.every(validAppId)) {
      return {
        code: 'STIM_BAD_ARG',
        message: `${command} on a hosted device accepts only installed app names or bundle ids, never paths or URLs.`,
        remedy: 'Pass an installed app bundle identifier or app name.',
      };
    }
    return null;
  }
  if (command === 'diff') {
    if (posArgs.length !== 1 || posArgs[0]?.trim().toLowerCase() !== 'snapshot') {
      return {
        code: 'STIM_BAD_ARG',
        message:
          'Refused diff: a hosted device allows only `diff snapshot`; `diff screenshot` and host file paths are refused.',
        remedy: 'Run `stim agent-device diff snapshot` or capture screenshots and diff them locally.',
      };
    }
    return null;
  }
  if (command === 'push') {
    if (posArgs.length !== 2 || !validAppId(posArgs[0]) || !inlineJsonObject(posArgs[1])) {
      return {
        code: 'STIM_BAD_ARG',
        message:
          'Refused push: a hosted device takes push <bundle id> <inline JSON object>; a payload file on the hosting Mac is refused.',
        remedy: 'Pass inline JSON to `stim agent-device push <bundleId> \'{"aps":{...}}\'`.',
      };
    }
    return null;
  }
  if (command === 'perf') {
    const allowed =
      (posArgs.length === 1 && posArgs[0] === 'frames') ||
      (posArgs.length === 2 && posArgs[0] === 'memory' && posArgs[1] === 'sample');
    if (!allowed) {
      return {
        code: 'STIM_BAD_ARG',
        message:
          'Refused perf: a hosted device allows only perf frames and perf memory sample; snapshots, profiles and traces write files on the hosting Mac.',
        remedy: 'Run `stim agent-device perf frames` or `stim agent-device perf memory sample`.',
      };
    }
    return null;
  }
  if (command === 'artifacts') {
    if (posArgs.length > 0) {
      return {
        code: 'STIM_BAD_ARG',
        message: 'Refused artifacts: a hosted device lists only its own session artifacts.',
        remedy: 'Run `stim agent-device artifacts` without positional arguments.',
      };
    }
    return null;
  }
  if (command === 'settings') {
    const [setting, , permTarget] = posArgs.map((value) => value.trim().toLowerCase());
    if (
      setting === 'permission' &&
      ['accessibility', 'screen-recording', 'input-monitoring'].includes(String(permTarget))
    ) {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused settings permission ${permTarget}: it is a macOS permission of the hosting Mac.`,
        remedy: 'Manage macOS host permissions directly on the hosting Mac.',
      };
    }
    if (setting === 'clear-app-state' && !posArgs.slice(1).every(validAppId)) {
      return {
        code: 'STIM_BAD_ARG',
        message: 'Settings on a hosted device accept only installed app names or bundle ids, never paths.',
        remedy: 'Pass an installed app bundle identifier without path separators.',
      };
    }
    return null;
  }
  return null;
}

const HOSTED_FORBIDDEN_PERMISSIONS = new Set(['accessibility', 'screen-recording', 'input-monitoring']);
const HOSTED_REFUSED_ARTIFACT_INPUT_KEYS = new Set(['out', 'path', 'file', 'dir', 'directory', 'output', 'outputpath']);

function checkStepObjectKeys(
  stepCommand: string,
  obj: Record<string, unknown>,
  label: string,
): AgentDeviceRefusal | null {
  for (const key of Object.keys(obj)) {
    const normalized = normalizeStepKey(key);
    if (normalized === 'shutdown') {
      return {
        code: 'STIM_BAD_ARG',
        message:
          stepCommand === 'close'
            ? 'Refused batch step close --shutdown: Stim owns hosted device shutdown.'
            : `Refused batch step ${stepCommand}: ${label} ${key} is not allowed on a hosted device.`,
        remedy: 'Use `stim stop` to stop the hosted session.',
      };
    }
    if (HOSTED_REFUSED_STEP_KEYS.has(normalized)) {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused batch step ${stepCommand}: ${label} ${key} is not allowed on a hosted device.`,
        remedy: `Remove ${key} from the batch step.`,
      };
    }
  }
  return null;
}

function validateHostedBatchInput(
  target: HostedAgentTarget,
  stepCommand: string,
  input: Record<string, unknown>,
): AgentDeviceRefusal | null {
  const keyError = checkStepObjectKeys(stepCommand, input, 'input');
  if (keyError) return keyError;

  for (const appKey of ['app', 'targetApp', 'bundleId', 'package'] as const) {
    if (!Object.hasOwn(input, appKey) || input[appKey] === undefined) continue;
    const val = input[appKey];
    if (target.platform === 'macos') {
      if (val !== target.bundleId) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step ${stepCommand}: hosted macOS sessions allow only bundle id ${target.bundleId}.`,
          remedy: `Use ${target.bundleId} or remove ${appKey} from the batch step.`,
        };
      }
    } else if (!validAppId(val)) {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused batch step ${stepCommand}: ${appKey} accepts only installed app names or bundle ids, never paths or URLs.`,
        remedy: 'Pass an installed app bundle identifier without path separators.',
      };
    }
  }

  if (stepCommand === 'open' || stepCommand === 'close') {
    if (Object.hasOwn(input, 'url') && input.url !== undefined) {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused batch step ${stepCommand}: URLs are not allowed in hosted ${stepCommand}.`,
        remedy: 'Pass only an installed app bundle identifier.',
      };
    }
    return null;
  }

  if (stepCommand === 'diff') {
    for (const badKey of ['baseline', 'current', 'currentPath', 'out', 'path', 'file']) {
      if (Object.hasOwn(input, badKey) && input[badKey] !== undefined) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step diff: ${badKey} is not allowed on a hosted device.`,
          remedy: 'Use `diff snapshot` without file paths.',
        };
      }
    }
    const kindVal = input.kind ?? input.target ?? input.mode ?? input.type;
    if (typeof kindVal !== 'string' || kindVal.trim().toLowerCase() !== 'snapshot') {
      return {
        code: 'STIM_BAD_ARG',
        message: 'Refused batch step diff: a hosted device allows only snapshot diffs, not screenshot diffs.',
        remedy: 'Set `kind: "snapshot"` or run `stim agent-device diff snapshot` directly.',
      };
    }
    return null;
  }

  if (stepCommand === 'push') {
    for (const badKey of ['payloadPath', 'payloadFile', 'file', 'path']) {
      if (Object.hasOwn(input, badKey) && input[badKey] !== undefined) {
        return {
          code: 'STIM_BAD_ARG',
          message: 'Refused batch step push: payload files on the hosting Mac are refused.',
          remedy: 'Pass an inline JSON object payload instead.',
        };
      }
    }
    const appTarget = input.bundleId ?? input.app ?? input.package;
    const payload = input.payload;
    const validPayload = isJsonObject(payload) || inlineJsonObject(payload);
    if (!validAppId(appTarget) || !validPayload) {
      return {
        code: 'STIM_BAD_ARG',
        message: 'Refused batch step push: requires a bundle id and inline JSON object payload.',
        remedy: 'Pass bundleId/app and an inline JSON object payload.',
      };
    }
    return null;
  }

  if (stepCommand === 'perf') {
    for (const key of Object.keys(input)) {
      if (HOSTED_REFUSED_ARTIFACT_INPUT_KEYS.has(normalizeStepKey(key))) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step perf: ${key} is not allowed on a hosted device.`,
          remedy: 'Run only perf frames or perf memory sample.',
        };
      }
    }
    const mode = String(input.kind ?? input.mode ?? input.action ?? input.subcommand ?? '')
      .trim()
      .toLowerCase();
    const sub = String(input.subaction ?? input.operation ?? '')
      .trim()
      .toLowerCase();
    const allowed = mode === 'frames' || mode === 'memory-sample' || (mode === 'memory' && sub === 'sample');
    if (!allowed) {
      return {
        code: 'STIM_BAD_ARG',
        message:
          'Refused batch step perf: a hosted device allows only perf frames and perf memory sample; snapshots, profiles and traces write files on the hosting Mac.',
        remedy: 'Run `stim agent-device perf frames` or `stim agent-device perf memory sample`.',
      };
    }
    return null;
  }

  if (stepCommand === 'artifacts') {
    for (const key of Object.keys(input)) {
      if (HOSTED_REFUSED_ARTIFACT_INPUT_KEYS.has(normalizeStepKey(key))) {
        return {
          code: 'STIM_BAD_ARG',
          message: 'Refused batch step artifacts: a hosted device lists only its own session artifacts.',
          remedy: 'Run `stim agent-device artifacts` without path inputs.',
        };
      }
    }
    return null;
  }

  if (stepCommand === 'settings') {
    for (const value of Object.values(input)) {
      if (typeof value === 'string' && HOSTED_FORBIDDEN_PERMISSIONS.has(value.trim().toLowerCase())) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step settings permission ${value.trim().toLowerCase()}: it is a macOS permission of the hosting Mac.`,
          remedy: 'Manage macOS host permissions directly on the hosting Mac.',
        };
      }
    }
    return null;
  }

  return null;
}

function validateHostedBatch(target: HostedAgentTarget, rawSteps: string): AgentDeviceRefusal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSteps);
  } catch {
    return {
      code: 'STIM_BAD_ARG',
      message: 'Refused batch: --steps must be a valid inline JSON array.',
      remedy: 'Pass a JSON array of steps to --steps.',
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      code: 'STIM_BAD_ARG',
      message: 'Refused batch: --steps must be a JSON array.',
      remedy: 'Pass a JSON array of steps to --steps.',
    };
  }
  for (const step of parsed) {
    if (!isJsonObject(step) || typeof step.command !== 'string') {
      return {
        code: 'STIM_BAD_ARG',
        message: 'Refused batch: every step must be an object with a command name.',
        remedy: 'Check the JSON passed to --steps.',
      };
    }
    const stepCommand = normalizeAgentDeviceCommand(step.command) ?? '';
    if (stepCommand === 'batch' || stepCommand === 'record' || stepCommand === 'screenshot') {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused batch step ${stepCommand}: run ${stepCommand} as its own command instead of inside batch.`,
        remedy: `Run \`stim agent-device ${stepCommand}\` directly.`,
      };
    }
    const refusedReason = Object.hasOwn(REFUSED_DEVICE_COMMANDS, stepCommand)
      ? REFUSED_DEVICE_COMMANDS[stepCommand]
      : undefined;
    if (refusedReason) {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused batch step ${stepCommand}: ${refusedReason}`,
        remedy: 'Remove the refused step from the batch.',
      };
    }
    if (target.platform === 'macos' && !MACOS_HOSTED_ALLOWED_COMMANDS.has(stepCommand)) {
      return {
        code: 'STIM_BAD_ARG',
        message: `Refused batch step ${stepCommand}: hosted macOS sessions allow only app-scoped UI commands.`,
        remedy: 'Remove the unsupported step from the batch.',
      };
    }
    if (target.platform === 'macos' && stepCommand === 'open') return macosBatchOpenRefusal(step.command);
    const topKeyError = checkStepObjectKeys(stepCommand, step, 'key');
    if (topKeyError) return topKeyError;

    const hasInput = step.input !== undefined;
    if (hasInput) {
      if (!isJsonObject(step.input)) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step ${stepCommand}: input must be an object.`,
          remedy: 'Check the input object in --steps.',
        };
      }
      const inputError = validateHostedBatchInput(target, stepCommand, step.input);
      if (inputError) return inputError;
    }

    const stepAppFlags: string[] = [];
    if (step.flags !== undefined) {
      if (!isJsonObject(step.flags)) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step ${stepCommand}: flags must be an object.`,
          remedy: 'Check the flags object in --steps.',
        };
      }
      const flagKeyError = checkStepObjectKeys(stepCommand, step.flags, 'flag');
      if (flagKeyError) return flagKeyError;
      for (const appKey of ['app', 'targetApp'] as const) {
        if (Object.hasOwn(step.flags, appKey) && step.flags[appKey] !== undefined) {
          stepAppFlags.push(String(step.flags[appKey]));
        }
      }
    }

    if (step.positionals !== undefined) {
      if (!Array.isArray(step.positionals) || !step.positionals.every((entry) => typeof entry === 'string')) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step ${stepCommand}: positionals must be an array of strings.`,
          remedy: 'Check positionals in --steps.',
        };
      }
    }

    const stepPositionals = Array.isArray(step.positionals) ? step.positionals.map((entry) => String(entry)) : [];
    if (!hasInput || stepPositionals.length > 0 || stepAppFlags.length > 0) {
      const posError = validateHostedPositionals(target, stepCommand, stepPositionals, stepAppFlags);
      if (posError) return posError;
    }
  }
  return null;
}

function planHostedArtifactOp(
  command: string,
  pos: readonly number[],
  posArgs: readonly string[],
  execArgs: string[],
  options: {
    artifactPath: (kind: 'screenshot' | 'recording', ext: string) => string;
    artifactExt?: string;
    activeRecording?: {
      driver?: 'agent-device' | 'argent';
      agentSession?: string;
      tempPath?: string;
      ext: string;
    } | null;
    pendingRecording?: {
      driver?: 'agent-device' | 'argent';
      agentSession?: string;
      ext: string;
    } | null;
  },
): { artifactOp: HostedAgentDeviceArtifactOp | null } | { refusal: AgentDeviceRefusal } {
  const cmdAt = pos[0];
  const help = hasHelpFlag(execArgs);
  if (command === 'screenshot') {
    if (posArgs.length > 0) {
      return refusal(
        'STIM_BAD_ARG',
        'Refused screenshot host output path: the hosting Mac writes screenshots only in this session temp area and returns them over RPC.',
        'Use `stim agent-device screenshot <local-path>` from the client so Stim transfers the image automatically.',
      );
    }
    if (help) return { artifactOp: null };
    const ext = safeArtifactExt(options.artifactExt, '.png');
    const tempPath = options.artifactPath('screenshot', ext);
    if (cmdAt !== undefined) execArgs.splice(cmdAt + 1, 0, tempPath);
    return { artifactOp: { kind: 'screenshot', tempPath, ext } };
  }
  if (command !== 'record') return { artifactOp: null };

  const [action, extra] = posArgs;
  if (help) {
    if (
      posArgs.length > 1 ||
      extra !== undefined ||
      (action !== undefined && action !== 'start' && action !== 'stop')
    ) {
      return refusal(
        'STIM_BAD_ARG',
        'Refused record: hosted sessions allow only `record start` and `record stop` without a host output path.',
        'Run `stim agent-device record start <local-path>` and `stim agent-device record stop`.',
      );
    }
    return { artifactOp: null };
  }
  if ((action !== 'start' && action !== 'stop') || posArgs.length > 1 || extra !== undefined) {
    return refusal(
      'STIM_BAD_ARG',
      'Refused record: hosted sessions allow only `record start` and `record stop` without a host output path.',
      'Run `stim agent-device record start <local-path>` and `stim agent-device record stop`.',
    );
  }
  if (action === 'start') {
    if (options.activeRecording) {
      const activeDriver = options.activeRecording.driver ?? 'agent-device';
      const activeSession = options.activeRecording.agentSession;
      const stopCmd =
        activeSession && activeSession !== DEFAULT_HOSTED_SESSION
          ? `stim agent-device record stop --session ${activeSession}`
          : 'stim agent-device record stop';
      return refusal(
        'STIM_BAD_ARG',
        activeDriver === 'agent-device'
          ? 'A hosted recording is already running for this session.'
          : `A hosted recording is already running for this session (via ${activeDriver}).`,
        activeDriver === 'argent'
          ? 'Run `stim argent screen-recording-stop` before starting a new recording.'
          : `Run \`${stopCmd}\` before starting a new recording.`,
      );
    }
    const ext = safeArtifactExt(options.artifactExt, '.mp4');
    const tempPath = options.artifactPath('recording', ext);
    const startAt = pos[1];
    if (startAt !== undefined) execArgs.splice(startAt + 1, 0, tempPath);
    return { artifactOp: { kind: 'record-start', tempPath, ext } };
  }
  if (!options.activeRecording) {
    if (options.pendingRecording) {
      if (options.pendingRecording.driver && options.pendingRecording.driver !== 'agent-device') {
        return refusal(
          'STIM_BAD_ARG',
          `An unacknowledged hosted recording awaits download from ${options.pendingRecording.driver}, not agent-device.`,
          'Retry `stim argent screen-recording-stop` to download it.',
        );
      }
      return {
        artifactOp: {
          kind: 'record-stop',
          ext: options.pendingRecording.ext,
        },
      };
    }
    return refusal(
      'STIM_BAD_ARG',
      'No recording is currently running for this hosted session.',
      'Start one first with `stim agent-device record start <local-path>`.',
    );
  }
  if (options.activeRecording.driver && options.activeRecording.driver !== 'agent-device') {
    return refusal(
      'STIM_BAD_ARG',
      `The active hosted recording was started with ${options.activeRecording.driver}, not agent-device.`,
      'Stop it with `stim argent screen-recording-stop`.',
    );
  }
  if (!options.activeRecording.tempPath) {
    return refusal(
      'STIM_BAD_ARG',
      'No recording is currently running for this hosted session.',
      'Start one first with `stim agent-device record start <local-path>`.',
    );
  }
  return {
    artifactOp: {
      kind: 'record-stop',
      tempPath: options.activeRecording.tempPath,
      ext: options.activeRecording.ext,
    },
  };
}

/**
 * Host-side validation and argument construction for `device-host.agent.exec` with `driver: 'agent-device'`.
 * Rejects lifecycle/host-wide commands, foreign device selectors, arbitrary host paths, and foreign macOS apps.
 */
export function planHostedAgentDevice(
  target: HostedAgentTarget,
  rawArgs: readonly string[],
  options: {
    artifactPath: (kind: 'screenshot' | 'recording', ext: string) => string;
    artifactExt?: string;
    activeRecording?: {
      driver?: 'agent-device' | 'argent';
      agentSession?: string;
      tempPath?: string;
      ext: string;
    } | null;
    pendingRecording?: {
      driver?: 'agent-device' | 'argent';
      agentSession?: string;
      ext: string;
    } | null;
  },
): HostedAgentDevicePlan | { refusal: AgentDeviceRefusal } {
  const cleaned: string[] = [];
  let requestedSession: string | undefined;
  const appFlags: string[] = [];
  let stepsValue: string | undefined;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      return refusal(
        'STIM_BAD_ARG',
        'Hosted agent-device commands do not accept `--`.',
        'Pass flags directly without `--`.',
      );
    }
    const eqIdx = arg.indexOf('=');
    const flagName = arg.startsWith('-') ? (eqIdx === -1 ? arg : arg.slice(0, eqIdx)) : arg;

    if (flagName === '--session') {
      const value = eqIdx !== -1 ? arg.slice('--session='.length) : rawArgs[++i];
      if (!value || !SAFE_SESSION_NAME.test(value)) {
        return refusal(
          'STIM_BAD_ARG',
          `Invalid --session value ${JSON.stringify(value ?? '')}.`,
          'Use a session name with 1-64 letters, digits, dots, underscores, or hyphens.',
        );
      }
      requestedSession = value;
      continue;
    }

    if (flagName === '--platform') {
      const value = eqIdx !== -1 ? arg.slice('--platform='.length) : rawArgs[++i];
      const normalized = value === 'apple' ? 'ios' : value;
      if (normalized !== target.platform) {
        return refusal(
          'STIM_BAD_ARG',
          `Refused --platform ${value ?? ''}: this hosted session targets ${target.platform}.`,
          `Leave out --platform or pass --platform ${target.platform}.`,
        );
      }
      continue;
    }

    if (flagName === '--surface') {
      const value = eqIdx !== -1 ? arg.slice('--surface='.length) : rawArgs[++i];
      if (target.platform !== 'macos' || value !== 'app') {
        return refusal(
          'STIM_BAD_ARG',
          target.platform === 'macos'
            ? `Refused --surface ${value ?? ''}: hosted macOS sessions allow only --surface app.`
            : `Refused --surface: hosted ${target.platform} sessions do not accept --surface.`,
          'Leave out --surface.',
        );
      }
      continue;
    }

    if (HOSTED_REFUSED_FLAGS.has(flagName)) {
      return refusal(
        'STIM_BAD_ARG',
        `Refused flag ${flagName}: it is not allowed on a hosted device.`,
        `Remove ${flagName} and retry.`,
      );
    }
    if (/^-[A-Za-z]{2,}$/.test(flagName)) {
      for (const ch of flagName.slice(1)) {
        if (HOSTED_REFUSED_SHORT_LETTERS.has(ch)) {
          return refusal(
            'STIM_BAD_ARG',
            `Refused flag -${ch} in ${flagName}: it is not allowed on a hosted device.`,
            `Remove -${ch} and retry.`,
          );
        }
      }
    }

    if (flagName === '--app' || flagName === '--target-app') {
      const value = eqIdx !== -1 ? arg.slice(eqIdx + 1) : rawArgs[++i];
      if (value === undefined) {
        return refusal('STIM_BAD_ARG', `${flagName} needs a value.`, `Pass an app bundle id after ${flagName}.`);
      }
      appFlags.push(value);
      cleaned.push(flagName, value);
      continue;
    }

    if (flagName === '--steps') {
      if (stepsValue !== undefined) {
        return refusal(
          'STIM_BAD_ARG',
          'Refused duplicate --steps flag: pass --steps only once.',
          'Combine steps into a single --steps JSON array.',
        );
      }
      const value = eqIdx !== -1 ? arg.slice('--steps='.length) : rawArgs[++i];
      if (value === undefined) {
        return refusal('STIM_BAD_ARG', '--steps needs an inline JSON array.', 'Pass inline JSON to --steps.');
      }
      stepsValue = value;
      cleaned.push('--steps', value);
      continue;
    }

    cleaned.push(arg);
  }

  const pos = rawPositionals(cleaned);
  const cmdAt = pos[0];
  if (cmdAt === undefined) {
    return refusal(
      'STIM_BAD_ARG',
      'Hosted agent-device requires a command name.',
      'Pass a command such as `stim agent-device snapshot -i`.',
    );
  }

  for (let i = 0; i < cmdAt; i++) {
    const leading = cleaned[i];
    if (leading === undefined || !HOSTED_LEADING_BOOLEAN_FLAGS.has(leading)) {
      return refusal(
        'STIM_BAD_ARG',
        `Refused leading flag ${JSON.stringify(leading ?? '')} before command: pass flags after the agent-device command name.`,
        'Put the command name first (for example `stim agent-device snapshot -i`).',
      );
    }
  }

  const rawCommand = cleaned[cmdAt];
  const command = normalizeAgentDeviceCommand(rawCommand);
  if (rawCommand === undefined || command === null) {
    return refusal(
      'STIM_BAD_ARG',
      'Hosted agent-device requires a command name.',
      'Pass a command such as `stim agent-device snapshot -i`.',
    );
  }
  if (command === 'close' && cleaned.includes('--shutdown')) {
    return refusal(
      'STIM_BAD_ARG',
      'Refused close --shutdown: Stim shuts the hosted device down.',
      'Use `stim stop` to stop the hosted session, or `stim agent-device close` without --shutdown.',
    );
  }

  const refusedReason = Object.hasOwn(REFUSED_DEVICE_COMMANDS, command) ? REFUSED_DEVICE_COMMANDS[command] : undefined;
  if (refusedReason) {
    return refusal(
      'STIM_BAD_ARG',
      `Refused ${command} on hosted device: ${refusedReason}`,
      command === 'logs'
        ? 'Run `stim logs` to read hosted app logs.'
        : command === 'shutdown'
          ? 'Run `stim stop` to stop the hosted session.'
          : 'Run a device-scoped interaction or inspection command instead.',
    );
  }

  if (!AGENT_DEVICE_COMMANDS.has(command) && pos.length > 1) {
    const later = pos.slice(1).find((idx) => {
      const token = normalizeAgentDeviceCommand(cleaned[idx]) ?? '';
      return Object.hasOwn(REFUSED_DEVICE_COMMANDS, token) || AGENT_DEVICE_COMMANDS.has(token);
    });
    if (later !== undefined) {
      return refusal(
        'STIM_BAD_ARG',
        `Refused unexpected leading token ${JSON.stringify(rawCommand)} before ${JSON.stringify(cleaned[later])}.`,
        'Pass the agent-device command name as the first positional argument.',
      );
    }
  }

  if (target.platform === 'macos' && !MACOS_HOSTED_ALLOWED_COMMANDS.has(command)) {
    return refusal(
      'STIM_BAD_ARG',
      `Refused ${command}: hosted macOS sessions allow only app-scoped UI commands (${[...MACOS_HOSTED_ALLOWED_COMMANDS].join(', ')}).`,
      'Run one of the allowed app-scoped commands.',
    );
  }

  const posArgs = pos.slice(1).flatMap((index) => {
    const value = cleaned[index];
    return value === undefined ? [] : [value];
  });
  const posError = validateHostedPositionals(target, command, posArgs, appFlags);
  if (posError) return { refusal: posError };

  if (command === 'batch') {
    if (!stepsValue) {
      return refusal(
        'STIM_BAD_ARG',
        'Refused batch: a hosted device requires inline --steps <json>; script files on the hosting Mac are refused.',
        'Pass inline JSON with --steps \'[{"command":"snapshot"}]\'.',
      );
    }
    const batchError = validateHostedBatch(target, stepsValue);
    if (batchError) return { refusal: batchError };
  }

  let execArgs = [...cleaned];
  if (target.platform === 'macos' && command === 'open' && posArgs.length === 0) {
    execArgs.splice(cmdAt + 1, 0, target.bundleId);
  }

  const plannedArtifact = planHostedArtifactOp(command, pos, posArgs, execArgs, options);
  if ('refusal' in plannedArtifact) return plannedArtifact;
  const { artifactOp } = plannedArtifact;

  const sessionName = requestedSession ?? DEFAULT_HOSTED_SESSION;
  const sessionless = SESSIONLESS_COMMANDS.has(command);
  const pinnedArgs =
    target.platform === 'ios'
      ? [...execArgs, '--platform', 'ios', '--udid', target.udid, ...(sessionless ? [] : ['--session', sessionName])]
      : target.platform === 'android'
        ? [
            ...execArgs,
            '--platform',
            'android',
            '--serial',
            target.serial,
            ...(sessionless ? [] : ['--session', sessionName]),
          ]
        : [
            ...execArgs,
            '--platform',
            'macos',
            ...(command === 'open' ? ['--surface', 'app'] : []),
            ...(sessionless ? [] : ['--session', sessionName]),
          ];

  const second = posArgs[0];
  return {
    command,
    target: TARGETED_COMMANDS.has(command) && second !== undefined && !second.startsWith('-') ? second : undefined,
    args: pinnedArgs,
    sessionName,
    artifactOp,
  };
}
