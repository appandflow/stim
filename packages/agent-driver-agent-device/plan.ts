import { extname } from 'node:path';
import type { HostedAgentTarget } from '@stim-cli/agent-driver';
import { isJsonObject, REFUSED_DEVICE_COMMANDS } from './device-policy.ts';

export { REFUSED_DEVICE_COMMANDS } from './device-policy.ts';

export interface AgentDeviceWorkspaceDevice {
  platform: 'ios' | 'android' | 'macos' | 'web';
  slot: string;
  kind: 'owned' | 'physical' | 'hosted' | 'eas';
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

export interface HostedAgentDeviceArtifactOp {
  kind: 'screenshot' | 'record-start' | 'record-stop';
  tempPath: string;
  ext: string;
}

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
  '--depth',
  '-d',
  '--scope',
  '-s',
  '--count',
  '--interval-ms',
  '--hold-ms',
  '--jitter-px',
  '--settle-quiet',
  '--state-dir',
  '--pick',
  '--daemon-base-url',
  '--surface',
  '--out',
  '--steps',
  '--app',
  '--button',
]);

/** agent-device flags that pick another daemon or config, which could reach a device Stim did not bind. */
const ISOLATED_DAEMON_FLAGS = ['--state-dir', '--daemon-base-url', '--daemon-auth-token', '--config'] as const;

/** Commands that select a device but take no `--session`. */
export const SESSIONLESS_COMMANDS: ReadonlySet<string> = new Set(['device']);

/** agent-device 0.21.35's command names (`agent-device help commands`). */
export const AGENT_DEVICE_COMMANDS: ReadonlySet<string> = new Set(
  (
    'action-button alert app-switcher apps appstate artifacts audio auth back batch boot capabilities cdp click ' +
    'clipboard close connect connection daemon debug device devices diff disconnect doctor events fill find focus fold gesture ' +
    'get hardware-button help home hover install install-from-source is keyboard logs longpress mcp metro network ' +
    'long-press open orientation perf plugins prepare press proxy push react-devtools react-native record reinstall replay ' +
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
  '--config',
  '--out',
  '--save-script',
  '--baseline',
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
  '--metro-host',
  '--metro-port',
  '--os',
  '--image-tag',
  '--physical',
  '--device-mode',
  '--device-baseline',
  '--record',
  '--record-as',
  '--fullscreen',
  '--template',
  '--provider-session',
  '--text-stdin',
  '--install-source',
  '--metro-project-root',
  '--metro-runtime-file',
  '--developer-dir',
]);

/** Batch step JSON keys refused on hosted devices (mirrors REFUSED_DEVICE_INPUTS + selection keys). */
const HOSTED_REFUSED_STEP_KEYS: ReadonlySet<string> = new Set([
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
  'metroRuntimeFile',
  'iosXctestrunFile',
  'iosXctestDerivedDataPath',
  'iosXctestEnvDir',
  'developerDir',
  'artifact',
  'dsym',
  'reportJunit',
  'metroHost',
  'metroPort',
  'surface',
  'osVersion',
  'imageTag',
  'physical',
  'deviceMode',
  'deviceBaseline',
  'record',
  'recordAs',
  'screenshotFullscreen',
  'perfTemplate',
  'providerSessionId',
  'udid',
  'serial',
  'device',
  'platform',
  'remoteConfig',
  'stateDir',
  'daemonBaseUrl',
  'daemonAuthToken',
  'config',
]);

const VALUE_FLAGS = ['--platform', '--udid', '--serial', '--device', '--session', '--remote-config', '--slot'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

const KIND_ORDER: AgentDeviceWorkspaceDevice['kind'][] = ['physical', 'hosted', 'eas', 'owned'];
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
  const ext = pathOrExt.startsWith('.') ? pathOrExt : extname(pathOrExt);
  return SAFE_EXT.test(ext) ? ext.toLowerCase() : fallback;
}

/**
 * The positions of the positional arguments, past the values of agent-device's value flags. The command is the
 * first known command name among them, so a value of a flag agent-device adds later cannot pass for it; a command
 * this list does not know yet falls back to the first positional.
 */
export function positionals(rest: readonly string[]): number[] {
  const found: number[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (AGENT_DEVICE_VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith('-')) found.push(i);
  }
  const known = found.findIndex((index) => AGENT_DEVICE_COMMANDS.has(rest[index] ?? ''));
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

/** Enforces that `open`/`close` on a macOS app targets only the workspace's isolated `bundleId`. */
function enforceMacosAppScope(
  args: readonly string[],
  command: string | null,
  bundleId: string | undefined,
): { args: string[] } | { refusal: AgentDeviceRefusal } {
  if (!bundleId || (command !== 'open' && command !== 'close')) return { args: [...args] };
  const pos = positionals(args);
  const cmdAt = pos[0];
  if (cmdAt === undefined) return { args: [...args] };
  const extraPos = pos.slice(1);
  if (extraPos.length === 0) {
    if (command === 'open') {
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
      `stim agent-device ${command} on this workspace's macOS app targets only ${bundleId}, not ${appArg ?? 'another app'}.`,
      `Leave out the app argument or pass ${bundleId}.`,
    );
  }
  return { args: [...args] };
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
  const command = rest[at] ?? null;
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
        : "Leave out --remote-config: stim agent-device passes the remote session's config itself.",
    );
  }
  let finalArgs = rest;
  if (device.platform === 'macos') {
    const surfaced = enforceMacosSurface(finalArgs);
    if ('refusal' in surfaced) return surfaced;
    const scoped = enforceMacosAppScope(surfaced.args, command, device.bundleId);
    if ('refusal' in scoped) return scoped;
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
      args: [...plan.args, '--platform', 'macos', '--surface', 'app', ...(sessionless ? [] : ['--session', name])],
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

/**
 * Extracts any local output artifact path on the client side before forwarding `args` over `device-host.agent.exec`.
 * The local path never travels to the hosting Mac; only `artifactExt` is forwarded so the host writes into its own
 * session-private temp directory and returns the artifact bytes.
 */
export function prepareHostedAgentDeviceClientArgs(plan: AgentDevicePlan): {
  args: string[];
  artifact: AgentDeviceClientArtifact | null;
} {
  const command = plan.command?.trim().toLowerCase() ?? null;
  const baseArgs = [...plan.args, ...(plan.session ? ['--session', plan.session] : [])];
  if (command !== 'screenshot' && command !== 'record') return { args: baseArgs, artifact: null };

  const out: string[] = [];
  let destPath: string | null = null;
  for (let i = 0; i < baseArgs.length; i++) {
    const arg = baseArgs[i];
    if (arg === undefined) continue;
    if (arg === '--out') {
      const next = baseArgs[i + 1];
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
  if (cmdAt === undefined) return { args: out, artifact: null };

  if (command === 'screenshot') {
    const pathIdx = pos[1];
    if (pathIdx !== undefined) {
      destPath = out[pathIdx] ?? destPath;
      out.splice(pathIdx, 1);
    }
    const ext = safeArtifactExt(destPath ?? undefined, '.png');
    return { args: out, artifact: { kind: 'screenshot', destPath, ext } };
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
    return { args: out, artifact: { kind: 'record-start', destPath, ext } };
  }
  if (action === 'stop') {
    return { args: out, artifact: { kind: 'record-stop', destPath } };
  }
  return { args: out, artifact: null };
}

function validateHostedPositionals(
  target: HostedAgentTarget,
  command: string,
  posArgs: readonly string[],
  appFlag: string | undefined,
): AgentDeviceRefusal | null {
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
    if ((setting === 'clear-app-state' && !posArgs.slice(1).every(validAppId)) || (appFlag && !validAppId(appFlag))) {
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
    const stepCommand = step.command.trim().toLowerCase();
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
    for (const key of Object.keys(step)) {
      if (HOSTED_REFUSED_STEP_KEYS.has(key)) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step ${stepCommand}: key ${key} is not allowed on a hosted device.`,
          remedy: `Remove ${key} from the batch step.`,
        };
      }
      if (stepCommand === 'close' && key === 'shutdown') {
        return {
          code: 'STIM_BAD_ARG',
          message: 'Refused batch step close --shutdown: Stim owns hosted device shutdown.',
          remedy: 'Use `stim stop` to stop the hosted session.',
        };
      }
    }
    if (step.flags !== undefined) {
      if (!isJsonObject(step.flags)) {
        return {
          code: 'STIM_BAD_ARG',
          message: `Refused batch step ${stepCommand}: flags must be an object.`,
          remedy: 'Check the flags object in --steps.',
        };
      }
      for (const key of Object.keys(step.flags)) {
        if (HOSTED_REFUSED_STEP_KEYS.has(key)) {
          return {
            code: 'STIM_BAD_ARG',
            message: `Refused batch step ${stepCommand}: flag ${key} is not allowed on a hosted device.`,
            remedy: `Remove ${key} from the batch step.`,
          };
        }
        if (stepCommand === 'close' && key === 'shutdown') {
          return {
            code: 'STIM_BAD_ARG',
            message: 'Refused batch step close --shutdown: Stim owns hosted device shutdown.',
            remedy: 'Use `stim stop` to stop the hosted session.',
          };
        }
      }
    }
    const stepPositionals = Array.isArray(step.positionals) ? step.positionals.map((entry) => String(entry)) : [];
    const stepApp = isJsonObject(step.flags) && typeof step.flags.app === 'string' ? step.flags.app : undefined;
    const posError = validateHostedPositionals(target, stepCommand, stepPositionals, stepApp);
    if (posError) return posError;
  }
  return null;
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
    activeRecording?: { tempPath: string; ext: string } | null;
  },
): HostedAgentDevicePlan | { refusal: AgentDeviceRefusal } {
  const cleaned: string[] = [];
  let requestedSession: string | undefined;
  let appFlag: string | undefined;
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
    const flagName = arg.startsWith('--') ? arg.slice(0, arg.includes('=') ? arg.indexOf('=') : arg.length) : arg;

    if (flagName === '--session') {
      const value = arg.includes('=') ? arg.slice('--session='.length) : rawArgs[++i];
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
      const value = arg.includes('=') ? arg.slice('--platform='.length) : rawArgs[++i];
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
      const value = arg.includes('=') ? arg.slice('--surface='.length) : rawArgs[++i];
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

    if (flagName === '--app') {
      const value = arg.includes('=') ? arg.slice('--app='.length) : rawArgs[++i];
      if (value === undefined) {
        return refusal('STIM_BAD_ARG', '--app needs a value.', 'Pass an app bundle id after --app.');
      }
      appFlag = value;
      cleaned.push('--app', value);
      continue;
    }

    if (flagName === '--steps') {
      const value = arg.includes('=') ? arg.slice('--steps='.length) : rawArgs[++i];
      if (value === undefined) {
        return refusal('STIM_BAD_ARG', '--steps needs an inline JSON array.', 'Pass inline JSON to --steps.');
      }
      stepsValue = value;
      cleaned.push('--steps', value);
      continue;
    }

    cleaned.push(arg);
  }

  const pos = positionals(cleaned);
  const cmdAt = pos[0];
  if (cmdAt === undefined) {
    return refusal(
      'STIM_BAD_ARG',
      'Hosted agent-device requires a command name.',
      'Pass a command such as `stim agent-device snapshot -i`.',
    );
  }

  const rawCommand = cleaned[cmdAt];
  if (rawCommand === undefined) {
    return refusal(
      'STIM_BAD_ARG',
      'Hosted agent-device requires a command name.',
      'Pass a command such as `stim agent-device snapshot -i`.',
    );
  }
  const command = rawCommand.trim().toLowerCase();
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
  const posError = validateHostedPositionals(target, command, posArgs, appFlag);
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

  let artifactOp: HostedAgentDeviceArtifactOp | null = null;
  if (command === 'screenshot') {
    if (posArgs.length > 0) {
      return refusal(
        'STIM_BAD_ARG',
        'Refused screenshot host output path: the hosting Mac writes screenshots only in this session temp area and returns them over RPC.',
        'Use `stim agent-device screenshot <local-path>` from the client so Stim transfers the image automatically.',
      );
    }
    const ext = safeArtifactExt(options.artifactExt, '.png');
    const tempPath = options.artifactPath('screenshot', ext);
    execArgs.splice(cmdAt + 1, 0, tempPath);
    artifactOp = { kind: 'screenshot', tempPath, ext };
  } else if (command === 'record') {
    const [action, extra] = posArgs;
    if ((action !== 'start' && action !== 'stop') || posArgs.length > 1 || extra !== undefined) {
      return refusal(
        'STIM_BAD_ARG',
        'Refused record: hosted sessions allow only `record start` and `record stop` without a host output path.',
        'Run `stim agent-device record start <local-path>` and `stim agent-device record stop`.',
      );
    }
    if (action === 'start') {
      if (options.activeRecording) {
        return refusal(
          'STIM_BAD_ARG',
          'A hosted recording is already running for this session.',
          'Run `stim agent-device record stop` before starting a new recording.',
        );
      }
      const ext = safeArtifactExt(options.artifactExt, '.mp4');
      const tempPath = options.artifactPath('recording', ext);
      const startAt = pos[1];
      if (startAt !== undefined) execArgs.splice(startAt + 1, 0, tempPath);
      artifactOp = { kind: 'record-start', tempPath, ext };
    } else {
      if (!options.activeRecording) {
        return refusal(
          'STIM_BAD_ARG',
          'No recording is currently running for this hosted session.',
          'Start one first with `stim agent-device record start <local-path>`.',
        );
      }
      artifactOp = {
        kind: 'record-stop',
        tempPath: options.activeRecording.tempPath,
        ext: options.activeRecording.ext,
      };
    }
  }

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
        : [...execArgs, '--platform', 'macos', '--surface', 'app', ...(sessionless ? [] : ['--session', sessionName])];

  const second = posArgs[0];
  return {
    command,
    target: TARGETED_COMMANDS.has(command) && second !== undefined && !second.startsWith('-') ? second : undefined,
    args: pinnedArgs,
    sessionName,
    artifactOp,
  };
}
