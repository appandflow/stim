import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import { AGENT_DEVICE_RETIRE_MS, resolveAgentDevice } from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { LOG_ROTATE_BYTES, withDirLockTransaction, workspaceId } from '@stim-cli/core';
import {
  agentActionGesture,
  agentSnapshotFile,
  hostedNativeRecords,
  parseAgentSnapshot,
  parseHostedNativePlacement,
  readAgentSnapshot,
  readDeviceIdleShutdowns,
  readIdleStop,
  workspaceAgentDeviceDir,
  workspaceAgentDeviceWebDir,
  workspaceLogsDir,
  type WorkspaceState,
} from '@stim-cli/core/state';
import type { PresencePublishParams } from '@stim-cli/core/protocol';
import { phaseLine, quotedPath, refuseNoProject } from '../command-output.ts';
import { migrateWorkspaceAgentDeviceDir } from '../workspace/noindex-folders.ts';
import { hostedAgentSessionName } from '../hosted-names.ts';
import { resolveOwnedAvdSerialAsync } from '../devices/android.ts';
import { deviceSlotKey, parseDeviceSlotKey, projectDeviceSlots } from '../devices/device-slots.ts';
import { deviceLeasePath, leaseIsExpired, parseLease, parseWorkspaceLeases } from '../engine/device-lease.ts';
import { agentDeviceDaemon } from '../devices/activity.ts';
import { liveWebRecord, readWebRecord } from '../web/state.ts';
import { publishPresence } from '../daemon/client.ts';
import { getExecutor } from '../exec.ts';
import { androidAppProcess, iosAppProcess } from '../engine/app-install.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { daemonEnv, remoteProfilePath } from '../engine/agent-device.ts';
import { getSessionArgs, inspectSessionForTeardown, remoteDaemonFrom } from '../engine/eas-simulator.ts';
import { resolveEasCliBin } from '../engine/remote-cache.ts';
import { parseRemoteSession, readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { getProject, type ProjectRecord } from '../workspace/config.ts';
import { findCommandWorkspaceAsync } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { repoRootAsync } from '../workspace/worktree.ts';

type Platform = 'ios' | 'android';

/**
 * A device this workspace may drive: its owned simulator or emulator, a leased phone, a hosted session, or the page
 * of its owned Chrome.
 */
export interface WorkspaceDevice {
  platform: Platform | 'web';
  slot: string;
  kind: 'owned' | 'physical' | 'hosted' | 'eas';
  /** The UDID or serial; null for a hosted session, and for an owned emulator that is not running. */
  id: string | null;
  name: string | null;
  /** The owned emulator's AVD, which revive names it by. */
  avdName?: string;
  /** A hosted session's agent-device remote config; null when its host offers no agent control. */
  remoteConfig?: string | null;
  sessionId?: string;
  /** The owned Chrome's DevTools port, while the page is live. */
  cdpPort?: number;
}

export interface AgentDeviceRefusal {
  code: string;
  message: string;
  remedy: string;
}

export interface AgentDevicePlan {
  device: WorkspaceDevice;
  command: string | null;
  /** The element a targeted command acts on: its first positional. */
  target: string | undefined;
  /** The arguments agent-device gets: the agent's, without Stim's and agent-device's selection flags. */
  args: string[];
  /** The agent's own `--session`, if any. */
  session: string | undefined;
}

/** agent-device's device lifecycle commands; Stim boots devices only through admission. */
const REFUSED_COMMANDS: Record<string, string> = {
  boot: "Stim boots this workspace's devices itself, through admission. Run `stim revive` to boot it after an idle stop, or `stim ios|android` to boot it and launch the app.",
  shutdown:
    "Stim shuts this workspace's devices down itself. Run `stim stop` to stop the workspace and shut its device down, or `stim agent-device close` to end the session.",
};

/** agent-device 0.21.35's flags that take a separate value, so the value is neither the command nor its target. */
const AGENT_DEVICE_VALUE_FLAGS = new Set([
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
]);

/** agent-device flags that pick another daemon or config, which could reach a browser Stim did not bind. */
const WEB_DAEMON_FLAGS = ['--state-dir', '--daemon-base-url', '--config'];

/** Commands that select a device but take no `--session`. */
const SESSIONLESS_COMMANDS = new Set(['device']);

/** agent-device 0.21.35's command names (`agent-device help commands`). */
const AGENT_DEVICE_COMMANDS = new Set(
  (
    'action-button alert app-switcher apps appstate artifacts audio auth back batch boot capabilities cdp click ' +
    'clipboard close connect connection daemon debug device devices diff disconnect doctor events fill find focus fold gesture ' +
    'get hardware-button help home hover install install-from-source is keyboard logs longpress mcp metro network ' +
    'long-press open orientation perf plugins prepare press proxy push react-devtools react-native record reinstall replay ' +
    'screenshot scroll session settings shutdown snapshot swipe takeover tap telephony test trace trigger-app-event ' +
    'tv-remote type uninstall viewport wait web'
  ).split(' '),
);

/**
 * The positions of the positional arguments, past the values of agent-device's value flags. The command is the
 * first known command name among them, so a value of a flag agent-device adds later cannot pass for it; a command
 * this list does not know yet falls back to the first positional.
 */
function positionals(rest: readonly string[]): number[] {
  const found: number[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (AGENT_DEVICE_VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith('-')) found.push(i);
  }
  const known = found.findIndex((index) => AGENT_DEVICE_COMMANDS.has(rest[index] ?? ''));
  return known > 0 ? found.slice(known) : found;
}

/** Commands that take no device selection flags; agent-device refuses them with one. */
const UNSELECTED_COMMANDS = new Set([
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
const TARGETED_COMMANDS = new Set(['press', 'tap', 'click', 'fill', 'longpress', 'long-press', 'hover', 'focus']);

/** Commands agent-device records with a point. */
const POINT_COMMANDS = new Set([...TARGETED_COMMANDS, 'scroll', 'swipe']);

const VALUE_FLAGS = ['--platform', '--udid', '--serial', '--device', '--session', '--remote-config', '--slot'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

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

function refusal(code: string, message: string, remedy: string): { refusal: AgentDeviceRefusal } {
  return { refusal: { code, message, remedy } };
}

function describe(device: WorkspaceDevice): string {
  if (device.platform === 'web') return 'owned Chrome page';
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

const KIND_ORDER: WorkspaceDevice['kind'][] = ['physical', 'hosted', 'eas', 'owned'];

/**
 * Picks this workspace's device for an agent-device command. `--slot` picks the slot, `--platform` the platform
 * when the slot has both; a phone the workspace leases is preferred to its hosted or owned device. A named UDID,
 * serial, device name or remote config must be one of the workspace's, and `boot` is refused.
 */
export function planAgentDevice(
  devices: readonly WorkspaceDevice[],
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
        ? REFUSED_COMMANDS.shutdown
        : REFUSED_COMMANDS[command];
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
  if (platform !== undefined && platform !== 'ios' && platform !== 'android' && platform !== 'web') {
    return refusal(
      'STIM_BAD_ARG',
      `stim agent-device drives this workspace's iOS and Android devices and its owned Chrome page, not --platform ${asked}.`,
      'Pass --platform ios, android or web, or leave it out.',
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
      platform === 'web' && slot !== 'default'
        ? 'Leave out --slot: the owned Chrome page belongs to the default slot.'
        : `Run \`stim ${platform ?? 'ios|android|web'}${slot === 'default' ? '' : ` --slot ${slot}`}\` first.`,
    );
  }
  if (new Set(candidates.map((device) => device.platform)).size > 1) {
    return refusal(
      'STIM_BAD_ARG',
      `This workspace has both an iOS and an Android device${where}.`,
      'Pass --platform ios or --platform android.',
    );
  }
  const [device] = candidates.toSorted((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  if (!device)
    return refusal('STIM_NO_DEVICE', 'This workspace has no device to drive.', 'Run `stim ios|android` first.');
  const config = flags['--remote-config'];
  if (config !== undefined && (!['hosted', 'eas'].includes(device.kind) || config !== device.remoteConfig)) {
    return refusal(
      'STIM_BAD_ARG',
      `${config} is not the agent-device remote config of this workspace's device.`,
      "Leave out --remote-config: stim agent-device passes the remote session's config itself.",
    );
  }
  const second = rest[next];
  return {
    device,
    command,
    target:
      command && TARGETED_COMMANDS.has(command) && second !== undefined && !second.startsWith('-') ? second : undefined,
    args: rest,
    session: flags['--session'],
  };
}

/**
 * The session name when the agent names none. A hosted session's name carries the workspace id because agent-device
 * keeps one saved remote connection per name for the whole machine; a local device's sessions live in the workspace's
 * own state directory.
 */
function defaultSessionName(root: string, device: WorkspaceDevice): string {
  if (device.platform === 'web') return `stim-${device.slot}-web-${workspaceId(root).slice(0, 8)}`;
  return device.kind === 'hosted'
    ? hostedAgentSessionName(root, device.platform, device.slot)
    : `stim-${device.slot}-${device.platform}`;
}

/**
 * The full agent-device arguments for a plan: the selection for a local device or the hosted session's remote config,
 * with `stim-<slot>-<platform>` (`-<workspace id>` for a hosted session) as the session when the agent names none.
 * Refuses a device that is not running.
 */
export function agentDeviceArgs(
  plan: AgentDevicePlan,
  root: string,
): { args: string[]; session: string | null } | { refusal: AgentDeviceRefusal } {
  const { device } = plan;
  if (device.kind === 'eas') {
    return {
      args: [
        ...plan.args,
        ...(plan.session ? ['--session', plan.session] : []),
        '--remote-config',
        remoteProfilePath(root),
      ],
      session: null,
    };
  }
  const sessionless = plan.command !== null && SESSIONLESS_COMMANDS.has(plan.command);
  const name = plan.session ?? defaultSessionName(root, device);
  if (device.platform === 'web') {
    if (device.id === null) {
      return refusal(
        'STIM_NO_DEVICE',
        "This workspace's owned Chrome is not running.",
        'Run `stim web` to open the page in it.',
      );
    }
    const routed = plan.args.find((arg) => WEB_DAEMON_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
    if (routed) {
      return refusal(
        'STIM_BAD_ARG',
        `stim agent-device runs web commands on this workspace's own agent-device daemon, not one picked with ${routed.split('=')[0]}.`,
        `Leave out ${routed.split('=')[0]}.`,
      );
    }
    return { args: [...plan.args, '--platform', 'web', ...(sessionless ? [] : ['--session', name])], session: null };
  }
  if (device.kind === 'hosted') {
    if (!device.remoteConfig) {
      return refusal(
        'STIM_NO_DEVICE',
        `The host of this workspace's ${describe(device)} offers no agent control.`,
        'On the hosting Mac, set `hosting.agentDriver` to `agent-device` and install agent-device 0.21.30 or later, then rerun `stim ios|android --remote <machine>`.',
      );
    }
    return {
      args: [...plan.args, ...(sessionless ? [] : ['--session', name]), '--remote-config', device.remoteConfig],
      session: null,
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
      const remoteConfig = 'remoteConfig' in placement.agent ? placement.agent.remoteConfig : null;
      const local = devices.filter((device) => device.platform === platform && device.slot === slot);
      for (const device of local) devices.splice(devices.indexOf(device), 1);
      devices.push({ platform, slot, kind: 'hosted', id: null, name: null, remoteConfig });
    }
  }
  const remote = parseRemoteSession(state);
  if (remote?.platform) {
    const index = devices.findIndex((device) => device.platform === remote.platform && device.slot === 'default');
    if (index !== -1) devices.splice(index, 1);
    devices.push({
      platform: remote.platform,
      slot: 'default',
      kind: 'eas',
      id: null,
      name: null,
      sessionId: remote.sessionId,
    });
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
  device: WorkspaceDevice,
): boolean {
  if (device.kind !== 'owned' || device.platform === 'web') return false;
  if (readIdleStop(state) && typeof project?.metroPort === 'number') return true;
  return deviceSlotKey(device.platform, device.slot) in readDeviceIdleShutdowns(state);
}

async function resolveDevices(root: string, project: ProjectRecord | null, state: WorkspaceState | null) {
  const devices = workspaceDevices(project, state);
  for (const device of devices) if (device.kind === 'eas') device.remoteConfig = remoteProfilePath(root);
  const launches = readWorkspaceLaunches(root);
  for (const device of devices) {
    if (device.platform !== 'android' || device.kind !== 'owned' || !device.avdName) continue;
    const recorded = launches[deviceSlotKey('android', device.slot)]?.deviceId;
    const resolved = await resolveOwnedAvdSerialAsync(device.avdName, recorded ? { preferredSerial: recorded } : {});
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

interface EventsCursor {
  [path: string]: number;
}

function eventsFiles(sessionsDir: string): string[] {
  try {
    return readdirSync(sessionsDir).map((name) => join(sessionsDir, name, 'events.ndjson'));
  } catch {
    return [];
  }
}

function sizeOf(path: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    return fstatSync(fd).size;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function eventsCursor(sessionsDir: string): EventsCursor {
  return Object.fromEntries(eventsFiles(sessionsDir).map((path) => [path, sizeOf(path)]));
}

/** The `action.recorded` details agent-device appended for `session` since `cursor`. */
export function recordedSince(
  sessionsDir: string,
  cursor: EventsCursor,
  session: string,
): { command: string; details: unknown }[] {
  const found: { command: string; details: unknown }[] = [];
  for (const path of eventsFiles(sessionsDir)) {
    const start = cursor[path] ?? 0;
    const size = sizeOf(path);
    if (size <= start) continue;
    let fd: number | undefined;
    let text = '';
    try {
      fd = openSync(path, 'r');
      const buffer = Buffer.alloc(size - start);
      text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, start));
    } catch {
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    for (const line of text.split('\n')) {
      let event: { kind?: unknown; session?: unknown; command?: unknown; details?: unknown };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.kind === 'action.recorded' && event.session === session && typeof event.command === 'string')
        found.push({ command: event.command, details: event.details });
    }
  }
  return found;
}

function writeSnapshot(root: string, session: string, text: string): void {
  const tree = parseAgentSnapshot(text);
  if (!tree) return;
  const file = agentSnapshotFile(root, session);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(tree));
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
  }
}

const MIN_VERSION = [0, 21, 30] as const;
/** agent-device 0.21.47 is the first release whose web backend Stim verified attaching through AGENT_BROWSER_CDP. */
const WEB_MIN_VERSION = [0, 21, 47] as const;
const RECORD_WAIT_MS = 300;
const PUBLISH_TIMEOUT_MS = 1500;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;

function agentDeviceVersion(script: string | undefined, command: string): string | null {
  const file = script ? join(dirname(script), '..', 'package.json') : null;
  if (file) {
    try {
      const version = JSON.parse(readFileSync(file, 'utf8'))?.version;
      if (typeof version === 'string') return version;
    } catch {}
  }
  return getExecutor().runFileQuiet(command, ['--version'], { timeoutMs: 10_000 });
}

function versionAtLeast(version: string | null, wanted: readonly [number, number, number] = MIN_VERSION): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  const [wantMajor, wantMinor, wantPatch] = wanted;
  if (major !== wantMajor) return Number(major) > wantMajor;
  if (minor !== wantMinor) return Number(minor) > wantMinor;
  return Number(patch) >= wantPatch;
}

function refuse(found: AgentDeviceRefusal, json: boolean, exitCode = 1): void {
  if (json) console.log(JSON.stringify(found));
  console.error(chalk.red(phaseLine('error', `${found.code}: ${found.message}`)));
  console.error(phaseLine('remedy', found.remedy));
  process.exitCode = exitCode;
}

function publish(params: PresencePublishParams): Promise<void> {
  return publishPresence(params, PUBLISH_TIMEOUT_MS).catch(() => undefined);
}

/** The terminal already sends SIGINT to agent-device, in the same foreground process group; Stim only outlives it. */
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/;

async function runAgentDevice(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  let invocation: { command: string; args: string[] };
  try {
    invocation = resolveAgentDevice(process.env);
  } catch (error) {
    return refuse(
      {
        code: 'STIM_NO_DEVICE',
        message: (error instanceof Error ? error.message : String(error)).replace(/ on the hosting Mac/g, ''),
        remedy: 'npm install --global --prefix "$HOME/.local" agent-device',
      },
      json,
    );
  }
  const found = agentDeviceVersion(invocation.args[0], invocation.command);
  if (!versionAtLeast(found)) {
    return refuse(
      {
        code: 'STIM_NO_DEVICE',
        message: `stim agent-device needs agent-device ${MIN_VERSION.join('.')} or later; found ${found?.trim() || 'no readable version'}.`,
        remedy: 'npm install --global --prefix "$HOME/.local" agent-device@latest',
      },
      json,
    );
  }
  if (needsNoWorkspace(argv)) return execute(invocation, argv, null, null);
  const root = await findCommandWorkspaceAsync(process.cwd(), repoRootAsync, (line) => console.error(line));
  if (!root) return refuseNoProject({ json });
  migrateWorkspaceAgentDeviceDir(root);
  const unselected = unselectedArgs(argv);
  if (unselected) {
    if (unselected[positionals(unselected)[0] ?? -1] !== 'web') return execute(invocation, unselected, null, root);
    if (!versionAtLeast(found, WEB_MIN_VERSION)) return refuse(webVersionRefusal(found), json);
    const dir = workspaceAgentDeviceWebDir(root);
    if (unselected.includes('setup') && !canSetUpWeb(invocation)) {
      return refuse(
        {
          code: 'STIM_NO_DEVICE',
          message: `agent-device web setup needs Node 24 or later; Stim runs agent-device on Node ${process.versions.node}.`,
          remedy: webSetupRemedy(invocation, dir),
        },
        json,
      );
    }
    return execute(invocation, unselected, null, root, { AGENT_DEVICE_STATE_DIR: dir });
  }
  let project = getProject(root);
  let state = readWorkspaceState(root);
  let plan = planAgentDevice(await resolveDevices(root, project, state), argv);
  if ('refusal' in plan) return refuse(plan.refusal, json);
  if (needsRevive(project, state, plan.device)) {
    const failed = await revive(root, plan.device);
    if (failed) return refuse(failed.refusal, json, failed.exitCode);
    project = getProject(root);
    state = readWorkspaceState(root);
    plan = planAgentDevice(await resolveDevices(root, project, state), argv);
    if ('refusal' in plan) return refuse(plan.refusal, json);
  }
  const built = agentDeviceArgs(plan, root);
  if ('refusal' in built) return refuse(built.refusal, json);
  const { cdpPort } = plan.device;
  if (plan.device.platform === 'web' && cdpPort !== undefined) {
    if (!versionAtLeast(found, WEB_MIN_VERSION)) return refuse(webVersionRefusal(found), json);
    const dir = workspaceAgentDeviceWebDir(root);
    const owned = await verifyOwnedChrome(root, cdpPort);
    if ('refusal' in owned) return refuse(owned.refusal, json);
    const failed = await bindWebDaemon(invocation, dir, owned.endpoint);
    if (failed) return refuse(failed, json);
    return execute(invocation, argv, { plan, ...built }, root, {
      AGENT_DEVICE_STATE_DIR: dir,
      AGENT_DEVICE_CONFIG: join(dir, WEB_CONFIG_FILE),
      AGENT_BROWSER_CDP: owned.endpoint,
    });
  }
  await execute(invocation, argv, { plan, ...built }, root);
}

function webVersionRefusal(found: string | null): AgentDeviceRefusal {
  return {
    code: 'STIM_NO_DEVICE',
    message: `stim agent-device drives the owned Chrome page with agent-device ${WEB_MIN_VERSION.join('.')} or later; found ${found?.trim() || 'no readable version'}.`,
    remedy: 'npm install --global --prefix "$HOME/.local" agent-device@latest',
  };
}

/** agent-device refuses web setup below Node 24 (agent-device 0.21.47), and Stim runs a script agent-device on its own Node. */
function canSetUpWeb(invocation: { command: string }): boolean {
  return invocation.command !== process.execPath || Number(process.versions.node.split('.')[0]) >= 24;
}

function webSetupRemedy(invocation: { command: string; args: string[] }, dir: string): string {
  if (canSetUpWeb(invocation)) return 'Run `stim agent-device web setup` once, then run the command again.';
  return `With Node 24 or later as node on PATH, run once: node ${quotedPath(invocation.args[0] ?? invocation.command)} web setup --state-dir ${quotedPath(dir)}`;
}

const WEB_ENDPOINT_FILE = 'stim-cdp-endpoint';
/** An explicit agent-device config replaces the user and project configs, whose stateDir or daemonBaseUrl would pick another daemon. */
const WEB_CONFIG_FILE = 'stim-config.json';

/** agent-device writes manifest.json into `<state dir>/tools/agent-browser/<version>` once its web setup finished. */
function webBackendInstalled(dir: string): boolean {
  const tools = join(dir, 'tools', 'agent-browser');
  try {
    return readdirSync(tools).some((version) => existsSync(join(tools, version, 'manifest.json')));
  } catch {
    return false;
  }
}

/** Restarts the web daemon when it was started for another browser endpoint, since agent-browser reads it at daemon start. */
async function bindWebDaemon(
  invocation: { command: string; args: string[] },
  dir: string,
  endpoint: string,
): Promise<AgentDeviceRefusal | null> {
  if (!webBackendInstalled(dir)) {
    return {
      code: 'STIM_NO_DEVICE',
      message: "agent-device's web backend is not set up for this workspace.",
      remedy: webSetupRemedy(invocation, dir),
    };
  }
  const file = join(dir, WEB_ENDPOINT_FILE);
  const config = join(dir, WEB_CONFIG_FILE);
  writeFileSync(`${config}.${process.pid}.tmp`, '{}\n');
  renameSync(`${config}.${process.pid}.tmp`, config);
  return withDirLockTransaction(
    `${file}.lock`,
    async (): Promise<AgentDeviceRefusal | null> => {
      let bound: string | null = null;
      try {
        bound = readFileSync(file, 'utf8').trim();
      } catch {}
      if (bound === endpoint) return null;
      if (!['none', 'dead'].includes(agentDeviceDaemon(dir)) || existsSync(join(dir, 'daemon.lock'))) {
        try {
          await getExecutor().runFileAsync(
            invocation.command,
            [...invocation.args, 'daemon', 'stop', '--state-dir', dir],
            {
              timeoutMs: AGENT_DEVICE_RETIRE_MS + 20_000,
              env: { AGENT_DEVICE_CONFIG: join(dir, WEB_CONFIG_FILE) },
              omitEnv: ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'],
            },
          );
        } catch (error) {
          return {
            code: 'STIM_NO_DEVICE',
            message: `The agent-device daemon of this workspace's web commands could not be stopped: ${error instanceof Error ? error.message : String(error)}`,
            remedy: `Run \`stim agent-device daemon stop --state-dir ${quotedPath(dir)} --clean\`, then run the command again.`,
          };
        }
      }
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, `${endpoint}\n`);
      renameSync(temporary, file);
      return null;
    },
    { waitMs: AGENT_DEVICE_RETIRE_MS + 30_000 },
  ).catch((error: unknown) => ({
    code: 'STIM_NO_DEVICE',
    message: `The agent-device daemon of this workspace's web commands could not be bound: ${error instanceof Error ? error.message : String(error)}`,
    remedy: 'Run the command again once the other stim agent-device command finishes.',
  }));
}

// @ref LLP 0013#agents-drive-the-owned-page-through-agent-device -- agent-device reaches only the owned Chrome
/**
 * The browser WebSocket endpoint of the workspace's owned Chrome, verified by its process, with the recorded page as its
 * only tab: agent-device's web backend (agent-browser 0.39.0) attaches a new session to another tab when one is open.
 * The endpoint names one Chrome launch, so a browser that later takes the port never answers it.
 */
async function verifyOwnedChrome(
  root: string,
  port: number,
): Promise<{ endpoint: string } | { refusal: AgentDeviceRefusal }> {
  const live = liveWebRecord(readWebRecord(root));
  let pages: string[] = [];
  let endpoint = '';
  try {
    if (live?.cdpPort !== port || !live.chromeProcess) throw new Error('the web record changed');
    const { openOwnedBrowser } = await import('../web/cdp.ts');
    const { cdp, url } = await openOwnedBrowser(port, live.chromeProcess.pid);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      pages = (Array.isArray(targetInfos) ? targetInfos : [])
        .filter((target) => target?.type === 'page')
        .map((target) => String(target.targetId));
      endpoint = url;
    } finally {
      cdp.close();
    }
  } catch {}
  if (!live || !pages.includes(live.targetId)) {
    return {
      refusal: {
        code: 'STIM_NO_DEVICE',
        message: "This workspace's owned Chrome is not running.",
        remedy: 'Run `stim web` to open the page in it.',
      },
    };
  }
  if (pages.length > 1) {
    return {
      refusal: {
        code: 'STIM_NO_DEVICE',
        message: `The owned Chrome has ${pages.length - 1} more tab${pages.length > 2 ? 's' : ''} open beside the page, and agent-device could act on one of them.`,
        remedy: 'Run `stim stop --slot web`, then `stim web`, to reopen the page alone.',
      },
    };
  }
  return { endpoint };
}

async function revive(
  root: string,
  device: WorkspaceDevice,
): Promise<{ refusal: AgentDeviceRefusal; exitCode: number } | null> {
  console.error(
    `stim agent-device: reviving this workspace's ${device.platform === 'ios' ? 'simulator' : 'emulator'} after its idle stop.`,
  );
  try {
    const { runOperation } = await import('../run-operation.ts');
    const entered = await runOperation({ caller: 'cli', command: 'revive', plan: false, cwd: root, env: process.env });
    if ('refusal' in entered) return { refusal: entered.refusal, exitCode: 1 };
  } catch {}
  const { reviveInProcess, reviveLines } = await import('./revive.ts');
  const { result, interrupted } = await reviveInProcess(root, {
    note: (line) => console.error(line),
    requestedDevice: device.platform === 'ios' ? device.id : (device.avdName ?? null),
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
        message: 'stim agent-device was interrupted after the revive, so agent-device did not run.',
        remedy: 'Run the stim agent-device command again.',
      },
      exitCode: interrupted,
    };
  for (const line of reviveLines(result.facts, Date.now())) console.error(line);
  return null;
}

interface Run {
  plan: AgentDevicePlan;
  args: string[];
  session: string | null;
}

const SESSION_LOST =
  /Error \(SESSION_NOT_FOUND\)|"code":\s*"SESSION_NOT_FOUND"|requires an active app session on the target device|No active proxy device lease for this session/;

function lostSession(exit: AgentDeviceExit): boolean {
  const text = `${exit.stdout}${exit.stderr}`;
  return exit.signal === null && exit.code !== 0 && SESSION_LOST.test(text) && !NO_AGENT_CONTROL.test(text);
}

const NO_AGENT_CONTROL = /has no agent control for this hosted session/;

/** Single-action commands that did nothing when they answered that the session was gone, so running them again is safe. */
const REOPENABLE_COMMANDS = new Set(
  'snapshot screenshot press tap click scroll swipe longpress long-press type fill back home get is find wait hover focus'.split(
    ' ',
  ),
);

/**
 * The `open` that starts the session again with the app the workspace last launched on this device: for a hosted
 * session, and for an owned simulator or emulator, where `stim ios|android` launches the app without opening an
 * agent-device session. Null when the command is not reopenable, no launch on this device is recorded, or the agent
 * points agent-device at another state directory or daemon.
 */
function sessionReopen(
  root: string,
  plan: AgentDevicePlan,
  args: readonly string[],
): { appId: string; args: string[] } | null {
  const { device } = plan;
  if (!plan.command || !REOPENABLE_COMMANDS.has(plan.command) || args.includes('--text-stdin')) return null;
  const launch = readWorkspaceLaunches(root)[deviceSlotKey(device.platform, device.slot)];
  if (!launch?.appId) return null;
  const session = plan.session ?? defaultSessionName(root, device);
  const { appId } = launch;
  if (device.kind === 'hosted' && device.remoteConfig)
    return { appId, args: ['open', appId, '--session', session, '--remote-config', device.remoteConfig] };
  const otherDaemon =
    args.some((arg) => /^--(state-dir|daemon-base-url|config)(=|$)/.test(arg)) ||
    Boolean(process.env.AGENT_DEVICE_DAEMON_BASE_URL || process.env.AGENT_DEVICE_CONFIG);
  if (device.kind === 'owned' && device.id !== null && launch.deviceId === device.id && !otherDaemon)
    return {
      appId,
      args: [
        'open',
        appId,
        '--platform',
        device.platform,
        device.platform === 'ios' ? '--udid' : '--serial',
        device.id,
        '--session',
        session,
      ],
    };
  return null;
}

/**
 * Whether the app runs on the owned device. `open` would boot a simulator that is shut down and cold start a stopped
 * app without its recorded launch arguments, so a local session is opened again only for a running app.
 */
async function launchedAppRunning(device: WorkspaceDevice, appId: string): Promise<boolean> {
  if (device.id === null) return false;
  const probe =
    device.platform === 'ios' ? await iosAppProcess(device.id, appId) : await androidAppProcess(device.id, appId);
  return probe.state === 'running';
}

interface AgentDeviceExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** What agent-device printed, when the run was captured instead of passed through. */
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * Runs agent-device with this terminal's stdin. `tee` also hands its stdout to `onStdout`; `capture` keeps both
 * streams instead of passing them through.
 */
async function spawnAgentDevice(
  invocation: { command: string; args: string[] },
  args: string[],
  env: NodeJS.ProcessEnv,
  mode: { tee?: boolean; capture?: boolean } = {},
  onStdout: (chunk: Buffer) => void = () => {},
): Promise<AgentDeviceExit> {
  const child = getExecutor().spawn(invocation.command, [...invocation.args, ...args], {
    stdio: ['inherit', mode.tee || mode.capture ? 'pipe' : 'inherit', mode.capture ? 'pipe' : 'inherit'],
    env,
  });
  const handlers = [
    ...FORWARDED_SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const),
    ['SIGINT', () => {}] as const,
  ];
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  if (mode.tee && child.stdout) {
    process.stdout.on('error', () => {});
    child.stdout.pipe(process.stdout, { end: false });
    child.stdout.on('data', onStdout);
  }
  if (mode.capture) {
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  }
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', (error) => {
      console.error(chalk.red(phaseLine('error', `agent-device could not start: ${error.message}`)));
      resolve({ code: 127, signal: null });
    });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  for (const [signal, handler] of handlers) process.off(signal, handler);
  return { ...exit, stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
}

function writeHostedAgentLog(
  hosted: { root: string; device: WorkspaceDevice; command: string },
  exit: AgentDeviceExit,
  slot: string | undefined,
): void {
  const directory = workspaceLogsDir(hosted.root);
  if (!AGENT_DEVICE_COMMANDS.has(hosted.command) || !existsSync(directory)) return;
  const failed = exit.code !== 0 || exit.signal !== null;
  const writer = createNdjsonWriter(join(directory, 'hosted-agent.ndjson'), { maxBytes: LOG_ROTATE_BYTES });
  writer.write({
    src: 'agent',
    level: failed ? 'error' : 'info',
    event: failed ? 'agent_failed' : 'agent_action',
    msg: `${hosted.device.kind === 'eas' ? 'EAS' : 'Hosted'} agent-device ${hosted.command} ${failed ? 'failed' : 'finished'}`,
    command: hosted.command,
    platform: hosted.device.platform,
    ...(slot === undefined ? {} : { slot }),
  });
  writer.close();
}

async function execute(
  invocation: { command: string; args: string[] },
  argv: string[],
  run: Run | null,
  root: string | null,
  web?: Record<string, string>,
): Promise<void> {
  const remote = run && ['hosted', 'eas'].includes(run.plan.device.kind);
  const local = root !== null && !remote;
  if (local) migrateWorkspaceAgentDeviceDir(root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(local ? { AGENT_DEVICE_STATE_DIR: workspaceAgentDeviceDir(root) } : {}),
  };
  if (web) {
    for (const key of Object.keys(env)) if (key.startsWith('AGENT_BROWSER_')) delete env[key];
    delete env.AGENT_DEVICE_DAEMON_BASE_URL;
    delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    Object.assign(env, web);
  }
  if (root && run?.plan.device.kind === 'eas') {
    const device = run.plan.device;
    const sessionId = device.sessionId ?? '';
    const cli = resolveEasCliBin(root);
    if (!cli)
      return refuse(
        {
          code: 'STIM_NO_DEVICE',
          message: 'EAS Simulator requires eas-cli.',
          remedy: 'Install eas-cli: npm install --global eas-cli',
        },
        argv.includes('--json'),
      );
    try {
      const stdout = await getExecutor().runFileAsync(cli.file, getSessionArgs(sessionId), {
        cwd: root,
        timeoutMs: 30_000,
        omitEnv: ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'],
      });
      const inspection = inspectSessionForTeardown(stdout, sessionId);
      if (inspection.action !== 'stop' || !['NEW', 'IN_PROGRESS'].includes(inspection.status)) throw new Error();
      const daemon = remoteDaemonFrom(JSON.parse(stdout).remoteConfig);
      if (!daemon) throw new Error();
      Object.assign(env, daemonEnv(daemon));
    } catch {
      return refuse(
        {
          code: 'STIM_NO_DEVICE',
          message: 'The recorded EAS Simulator session is unavailable or ended.',
          remedy: `Run \`stim ${device.platform} --remote eas\` to launch a session.`,
        },
        argv.includes('--json'),
      );
    }
  }
  const sessionsDir = root ? join(workspaceAgentDeviceDir(root), 'sessions') : null;
  const command = run?.plan.command ?? null;
  const tracked =
    local && root && run?.session && sessionsDir && command && COMMAND_NAME.test(command)
      ? { root, session: run.session, sessionsDir, command, device: run.plan.device }
      : null;
  const cursor = tracked ? eventsCursor(tracked.sessionsDir) : {};
  const hosted =
    root && remote && command && COMMAND_NAME.test(command) ? { root, device: run.plan.device, command } : null;
  const shown = tracked ?? hosted;
  const platform = shown?.device.platform;
  const target: Omit<PresencePublishParams, 'command' | 'phase'> | null =
    shown && platform && platform !== 'web'
      ? {
          workspace: shown.root,
          platform,
          ...(shown.device.slot === 'default' ? {} : { slot: shown.device.slot }),
          ...(shown.device.kind === 'physical' ? { physical: true } : {}),
        }
      : null;
  const started = target && command ? publish({ ...target, command, phase: 'start' }) : null;
  const tee = Boolean(tracked) && command === 'snapshot' && argv.includes('--json') && !process.stdout.isTTY;
  const args = run?.args ?? argv;
  const reopenRoot = hosted?.root ?? tracked?.root;
  const reopen = run && reopenRoot ? sessionReopen(reopenRoot, run.plan, args) : null;
  const chunks: Buffer[] = [];
  let bytes = 0;
  const onStdout = (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= MAX_SNAPSHOT_BYTES) chunks.push(chunk);
  };
  let exit = await spawnAgentDevice(invocation, args, env, { tee: tee && !reopen, capture: reopen !== null }, onStdout);
  if (reopen && run && lostSession(exit) && (hosted || (await launchedAppRunning(run.plan.device, reopen.appId)))) {
    console.error(
      phaseLine(
        'agent-device',
        hosted
          ? `the host no longer holds this agent-device session; opening ${reopen.appId} again to retry the command; take a fresh snapshot before more gestures`
          : `no agent-device session is open on this device; opening ${reopen.appId}, which this workspace launched, and running the command again`,
      ),
    );
    // A stim stop between the probe and this open can start the app again; the window is short, and the open does
    // not take the native-run claim that stop waits on.
    const opened = await spawnAgentDevice(
      invocation,
      reopen.args,
      { ...env, AGENT_DEVICE_RELAUNCH: 'false' },
      { capture: true },
    );
    if (opened.code === 0) exit = await spawnAgentDevice(invocation, args, env, { capture: true });
    else exit = opened.signal === null ? { ...exit, stderr: Buffer.concat([exit.stderr, opened.stderr]) } : opened;
  }
  if (reopen) {
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    process.stdout.write(exit.stdout);
    process.stderr.write(exit.stderr);
    if (tee) onStdout(exit.stdout);
  }
  process.exitCode = exit.signal ? 128 + (constants.signals[exit.signal] ?? 0) : (exit.code ?? 1);
  if (hosted && target) {
    writeHostedAgentLog(hosted, exit, target.slot);
    await started;
    return publish({ ...target, command: hosted.command, phase: 'end' });
  }
  if (!tracked || !target || !run) return;
  if (tee && bytes <= MAX_SNAPSHOT_BYTES)
    writeSnapshot(tracked.root, tracked.session, Buffer.concat(chunks).toString('utf8'));
  let records = recordedSince(tracked.sessionsDir, cursor, tracked.session);
  if (!records.length && exit.code === 0 && POINT_COMMANDS.has(tracked.command)) {
    await new Promise((resolve) => setTimeout(resolve, RECORD_WAIT_MS));
    records = recordedSince(tracked.sessionsDir, cursor, tracked.session);
  }
  const tree = records.length ? readAgentSnapshot(tracked.root, tracked.session) : null;
  const ended = records.flatMap(({ command: recorded, details }) => {
    if (!COMMAND_NAME.test(recorded)) return [];
    const gesture = agentActionGesture(
      details,
      tree,
      recorded === tracked.command || records.length === 1 ? run.plan.target : undefined,
    );
    return gesture ? [{ command: recorded, gesture }] : [];
  });
  await started;
  if (!ended.length) await publish({ ...target, command: tracked.command, phase: 'end' });
  for (const { command: recorded, gesture } of ended)
    await publish({ ...target, command: recorded, phase: 'end', gesture });
}

const agentDevice: Op = defineOp({
  name: 'agent-device',
  arguments: '[args...]',
  description:
    "Run agent-device on this workspace's device: Stim passes the platform, device, session and state directory, revives an idle workspace first, and shows each action to stim-server viewers. Arguments are agent-device's own.",
  passThrough: true,
  run: async ({ args }) => {
    await runAgentDevice([...args]);
  },
});

export default agentDevice;
