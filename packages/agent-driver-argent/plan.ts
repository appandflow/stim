import { extname } from 'node:path';
import type { HostedAgentTarget } from '@stim-cli/agent-driver';

export interface ArgentWorkspaceDevice {
  platform: 'ios' | 'android' | 'macos' | 'web';
  slot: string;
  kind: 'owned' | 'physical' | 'hosted' | 'eas' | 'devicerouter';
  id: string | null;
  name: string | null;
  avdName?: string;
  bundleId?: string;
  machine?: string;
  session?: string;
  agent?: { driver: 'none'; setting: 'hosting.agentDriver' } | { driver: string; drivers?: string[]; command: string };
}

export interface ArgentRefusal {
  code: string;
  message: string;
  remedy: string;
}

export interface ArgentGesture {
  kind: 'tap' | 'swipe';
  from: { x: number; y: number };
  to?: { x: number; y: number };
  durationMs: number;
}

export interface ArgentPlan {
  device: ArgentWorkspaceDevice;
  tool: string;
  /** Arguments to pass after `argent run <tool>`, without Stim or device selection flags. */
  args: string[];
  /** Device IDs explicitly named by the caller, verified against the resolved device after any revive. */
  namedDeviceIds: string[];
  gesture: ArgentGesture | null;
}

export interface ArgentBuiltArgs {
  args: string[];
  deviceId: string;
}

export interface ArgentClientArtifact {
  kind: 'screenshot' | 'record-start' | 'record-stop';
  destPath: string | null;
  ext?: string;
}

export type HostedArgentArtifactOp =
  | { kind: 'screenshot'; tempPath: string; ext: string }
  | { kind: 'record-start'; ext: string }
  | { kind: 'record-stop'; ext: string };

export interface HostedArgentPlan {
  tool: string;
  args: string[];
  deviceId: string;
  gesture: ArgentGesture | null;
  artifactOp: HostedArgentArtifactOp | null;
}

/** Device-scoped UI, inspection, capture and app tools allowed through `stim argent`. */
export const ALLOWED_ARGENT_TOOLS: ReadonlySet<string> = new Set([
  'await-screen-idle',
  'await-ui-element',
  'button',
  'describe',
  'fill',
  'fold',
  'foreground-app',
  'gesture-custom',
  'gesture-drag',
  'gesture-hover',
  'gesture-pinch',
  'gesture-rotate',
  'gesture-scroll',
  'gesture-swipe',
  'gesture-tap',
  'keyboard',
  'launch-app',
  'open-url',
  'paste',
  'restart-app',
  'rotate',
  'screen-recording-start',
  'screen-recording-stop',
  'screenshot',
  'screenshot-diff',
  'shake',
  'terminate-app',
  'tv-remote',
  'ui-tree',
]);

/** Lifecycle and host-wide Argent tools refused with specific Stim remedies. */
export const REFUSED_ARGENT_TOOLS: Readonly<Record<string, string>> = {
  'boot-device':
    "Stim boots this workspace's devices itself, through admission. Run `stim revive` to boot it after an idle stop, or `stim ios|android` to boot it and launch the app.",
  'boot-electron':
    "Stim boots this workspace's devices itself. Run `stim web` or `stim ios|android` to start this workspace's app.",
  'boot-macos': "Stim launches this workspace's macOS app itself. Run `stim macos` instead (see `stim guide macos`).",
  'dismiss-update': 'Manage host-wide Argent updates outside `stim argent` when the user asks.',
  'list-devices':
    "Run `stim status --current --json` to inspect this workspace's devices; `stim argent` selects the workspace device itself.",
  'release-device':
    "Stim manages this workspace's devices and leases itself. Run `stim stop` or `stim device unlock` instead.",
  'stop-all-simulator-servers':
    "Stim shuts this workspace's devices and helpers down itself. Run `stim stop` to stop this workspace.",
  'stop-metro':
    "Stim owns this workspace's Metro server. Run `stim stop` to stop it, or `stim start --reset-cache` to restart it.",
  'stop-simulator-server':
    "Stim shuts this workspace's devices and helpers down itself. Run `stim stop` to stop this workspace.",
  'update-argent':
    'Do not update host-wide Argent from a workspace wrapper. Update `@swmansion/argent` directly when the user asks.',
};

const STIM_VALUE_FLAGS = ['--platform', '--slot'] as const;
type StimValueFlag = (typeof STIM_VALUE_FLAGS)[number];

const DEVICE_VALUE_FLAGS = [
  '--udid',
  '--device-id',
  '--device_id',
  '--deviceId',
  '--device',
  '-d',
  '--serial',
] as const;
const DEVICE_JSON_FLAGS = [
  '--udid-json',
  '--device-id-json',
  '--device_id-json',
  '--deviceId-json',
  '--device-json',
  '--serial-json',
] as const;
const FOREIGN_SERVER_FLAGS = ['--tools-url', '--server-url', '--argent-home', '--home-dir'] as const;
const ARGS_DEVICE_KEYS = ['udid', 'device_id', 'deviceId', 'device', 'serial'] as const;
const GESTURE_VALUE_KEYS = new Set(['x', 'y', 'fromX', 'fromY', 'toX', 'toY', 'x2', 'y2', 'durationMs']);

// Boolean flags on allowed Argent tools (`packages/tool-server/src/tools/*`), which only consume
// boolean literals (`true`/`false`/`1`/`0`) per Argent's `flag-parser.ts`.
const TOOL_BOOLEAN_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  describe: new Set(['raw']),
  'gesture-drag': new Set(['momentum']),
  'gesture-hover': new Set(['leave']),
  'gesture-swipe': new Set(['momentum']),
  keyboard: new Set(['clear']),
  'screen-recording-start': new Set(['trimStatic', 'showTouches']),
  screenshot: new Set(['includeImageInContext']),
  'screenshot-diff': new Set(['captureBaseline', 'captureCurrent']),
};

const KIND_ORDER: ArgentWorkspaceDevice['kind'][] = ['physical', 'hosted', 'eas', 'devicerouter', 'owned'];
const DEFAULT_SWIPE_DURATION_MS = 300;
const TOOL_NAME_HINT =
  'describe, ui-tree, screenshot, gesture-tap, gesture-swipe, keyboard, button, paste, fill, open-url, launch-app, restart-app, screen-recording-start, screen-recording-stop';

function refusal(code: string, message: string, remedy: string): { refusal: ArgentRefusal } {
  return { refusal: { code, message, remedy } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedCoord(value: unknown): number | null {
  const num =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(num) && num >= 0 && num <= 1 ? num : null;
}

function nonNegativeNumber(value: unknown): number | null {
  const num =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function matchFlag<T extends string>(arg: string, names: readonly T[]): { flag: T; inline?: string } | null {
  for (const name of names) {
    if (arg === name) return { flag: name };
    if (arg.startsWith(`${name}=`)) return { flag: name, inline: arg.slice(name.length + 1) };
  }
  return null;
}

function isBooleanLiteral(raw: string): boolean {
  const value = raw.trim().toLowerCase();
  return value === 'true' || value === 'false' || value === '1' || value === '0';
}

function recordGestureFlag(flagValues: Record<string, unknown>, rawKey: string, rawValue: string): void {
  if (rawKey.endsWith('-json')) {
    const key = rawKey.slice(0, -'-json'.length);
    if (!GESTURE_VALUE_KEYS.has(key)) return;
    try {
      const parsed: unknown = JSON.parse(rawValue);
      flagValues[key] = typeof parsed === 'number' ? parsed : undefined;
    } catch {
      flagValues[key] = undefined;
    }
    return;
  }
  if (GESTURE_VALUE_KEYS.has(rawKey)) flagValues[rawKey] = rawValue;
}

function parseDeviceJsonValue(flag: string, raw: string | undefined): { id: string } | { refusal: ArgentRefusal } {
  if (raw === undefined || raw === '') {
    return refusal(
      'STIM_BAD_ARG',
      `${flag} needs a value.`,
      "Leave it out: stim argent injects this workspace's device automatically.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refusal(
      'STIM_BAD_ARG',
      `${flag} is not valid JSON.`,
      'Leave out device selector flags: stim argent selects the workspace device itself.',
    );
  }
  if (typeof parsed !== 'string' || parsed.trim() === '') {
    return refusal(
      'STIM_BAD_ARG',
      `${flag} must name this workspace's device ID.`,
      'Leave out device selector flags: stim argent selects the workspace device itself.',
    );
  }
  return { id: parsed };
}

function foreignServerRefusal(flag: string): { refusal: ArgentRefusal } {
  return refusal(
    'STIM_BAD_ARG',
    `stim argent does not accept ${flag}: it talks only to this machine's local Argent tool-server.`,
    `Leave out ${flag}.`,
  );
}

function describe(device: ArgentWorkspaceDevice): string {
  if (device.platform === 'web') return 'owned Chrome page';
  if (device.platform === 'macos') {
    return device.kind === 'hosted' ? 'hosted macOS app' : `macOS app ${device.bundleId ?? device.id ?? ''}`.trim();
  }
  const what =
    device.kind === 'eas'
      ? 'EAS Simulator session'
      : device.kind === 'devicerouter'
        ? 'DeviceRouter session'
        : device.kind === 'hosted'
          ? `hosted ${device.platform === 'ios' ? 'iOS simulator' : 'Android emulator'}`
          : device.kind === 'physical'
            ? `${device.platform === 'ios' ? 'iPhone' : 'Android phone'} ${device.id ?? ''}`.trim()
            : `${device.platform === 'ios' ? 'simulator' : 'emulator'} ${device.id ?? device.avdName ?? ''}`.trim();
  return device.slot === 'default' ? what : `${what} (slot ${device.slot})`;
}

interface ParsedInvocation {
  tool: string | null;
  stimFlags: Partial<Record<StimValueFlag, string>>;
  rest: string[];
  namedDeviceIds: string[];
  rawPayload: Record<string, unknown>;
  rawPayloads: Record<string, unknown>[];
  flagValues: Record<string, unknown>;
  helpRequested: boolean;
}

type SplitEntry = { kind: 'passthrough'; args: string[] } | { kind: 'toolToken'; token: string };

// Mirrors Argent's `run.ts` (`splitOptions` before `flag-parser.ts`) so runner options (`--args`, `--out`, `--json`)
// are validated before tool flags, and tool flag values (e.g. `--text -h`, `--text "serial=12345"`) are never
// misclassified as help or device selectors.
function parseInvocation(argv: readonly string[]): ParsedInvocation | { refusal: ArgentRefusal } {
  const stimFlags: Partial<Record<StimValueFlag, string>> = {};
  const rest: string[] = [];
  const namedDeviceIds: string[] = [];
  let rawPayload: Record<string, unknown> = {};
  const rawPayloads: Record<string, unknown>[] = [];
  const flagValues: Record<string, unknown> = {};
  let helpRequested = false;

  let tool: string | null = null;
  let seenRun = false;
  let idx = 0;
  const preRest: string[] = [];

  while (idx < argv.length) {
    const arg = argv[idx];
    if (arg === undefined) {
      idx += 1;
      continue;
    }

    if (arg === '--') {
      return refusal(
        'STIM_BAD_ARG',
        'stim argent does not accept `--`.',
        'Pass tool flags directly after the tool name, or use `--flag=<value>` for values starting with `-`.',
      );
    }

    if (arg === '--help' || arg === '-h') {
      helpRequested = true;
      idx += 1;
      continue;
    }

    const foreignServer = matchFlag(arg, FOREIGN_SERVER_FLAGS);
    if (foreignServer) return foreignServerRefusal(foreignServer.flag);

    const stimFlag = matchFlag(arg, STIM_VALUE_FLAGS);
    if (stimFlag) {
      const value = stimFlag.inline !== undefined ? stimFlag.inline : argv[++idx];
      if (value === undefined || value === '') {
        return refusal('STIM_BAD_ARG', `${stimFlag.flag} needs a value.`, 'Pass the flag with its value.');
      }
      stimFlags[stimFlag.flag] = value;
      idx += 1;
      continue;
    }

    const deviceFlag = matchFlag(arg, DEVICE_VALUE_FLAGS);
    if (deviceFlag) {
      const value = deviceFlag.inline !== undefined ? deviceFlag.inline : argv[++idx];
      if (value === undefined || value === '') {
        return refusal(
          'STIM_BAD_ARG',
          `${deviceFlag.flag} needs a value.`,
          "Leave it out: stim argent injects this workspace's device automatically.",
        );
      }
      namedDeviceIds.push(value);
      idx += 1;
      continue;
    }

    const deviceJsonFlag = matchFlag(arg, DEVICE_JSON_FLAGS);
    if (deviceJsonFlag) {
      const raw = deviceJsonFlag.inline !== undefined ? deviceJsonFlag.inline : argv[++idx];
      const parsedDevice = parseDeviceJsonValue(deviceJsonFlag.flag, raw);
      if ('refusal' in parsedDevice) return parsedDevice;
      namedDeviceIds.push(parsedDevice.id);
      idx += 1;
      continue;
    }

    if (!arg.startsWith('-')) {
      if (arg === 'run' && !seenRun) {
        seenRun = true;
        idx += 1;
        continue;
      }
      tool = arg;
      idx += 1;
      break;
    }

    preRest.push(arg);
    idx += 1;
  }

  const afterTool = [...preRest, ...argv.slice(idx)];
  const splitEntries: SplitEntry[] = [];

  for (let i = 0; i < afterTool.length; i++) {
    const arg = afterTool[i];
    if (arg === undefined) continue;

    if (arg === '--') {
      return refusal(
        'STIM_BAD_ARG',
        'stim argent does not accept `--`.',
        'Pass tool flags directly after the tool name, or use `--flag=<value>` for values starting with `-`.',
      );
    }

    const foreignServer = matchFlag(arg, FOREIGN_SERVER_FLAGS);
    if (foreignServer) return foreignServerRefusal(foreignServer.flag);

    if (arg === '--json' || arg === '--capture') {
      splitEntries.push({ kind: 'passthrough', args: [arg] });
      continue;
    }

    if (arg.startsWith('--out=')) {
      splitEntries.push({ kind: 'passthrough', args: [arg] });
      continue;
    }
    if (arg === '--out') {
      const next = afterTool[i + 1];
      if (next === undefined) {
        splitEntries.push({ kind: 'passthrough', args: [arg] });
        continue;
      }
      if (next.startsWith('-')) {
        return refusal(
          'STIM_BAD_ARG',
          `--out needs a file path, not ${next}.`,
          `Pass a file path after --out, or use --out=${next} if the file name starts with \`-\`.`,
        );
      }
      splitEntries.push({ kind: 'passthrough', args: [arg, next] });
      i += 1;
      continue;
    }

    if (arg === '--args' || arg.startsWith('--args=')) {
      const inline = arg.startsWith('--args=') ? arg.slice('--args='.length) : undefined;
      const raw = inline !== undefined ? inline : afterTool[++i];
      if (raw === undefined || raw === '') {
        return refusal(
          'STIM_BAD_ARG',
          '--args needs a JSON object value.',
          "Pass --args '<json>' or individual flags.",
        );
      }
      if (raw === '-') {
        return refusal(
          'STIM_BAD_ARG',
          'stim argent does not accept `--args -` from stdin because it validates device selectors before running.',
          "Pass inline `--args '<json>'` or individual `--flag <value>` arguments instead.",
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return refusal('STIM_BAD_ARG', '--args is not valid JSON.', 'Pass a valid JSON object to --args.');
      }
      if (!isPlainObject(parsed)) {
        return refusal(
          'STIM_BAD_ARG',
          '--args must be a JSON object.',
          'Pass a JSON object such as --args \'{"x":0.5,"y":0.5}\'.',
        );
      }
      for (const key of ARGS_DEVICE_KEYS) {
        if (!Object.hasOwn(parsed, key)) continue;
        const val = parsed[key];
        if (typeof val !== 'string' || val.trim() === '') {
          return refusal(
            'STIM_BAD_ARG',
            `--args.${key} must name this workspace's device ID.`,
            "Leave device IDs out of --args: stim argent injects this workspace's device itself.",
          );
        }
        namedDeviceIds.push(val);
      }
      rawPayload = parsed;
      rawPayloads.push(parsed);
      splitEntries.push({ kind: 'passthrough', args: ['--args', raw] });
      continue;
    }

    splitEntries.push({ kind: 'toolToken', token: arg });
  }

  for (let i = 0; i < splitEntries.length; i++) {
    const entry = splitEntries[i];
    if (!entry) continue;
    if (entry.kind === 'passthrough') {
      rest.push(...entry.args);
      continue;
    }

    const arg = entry.token;
    if (arg === '--help' || arg === '-h') {
      helpRequested = true;
      continue;
    }

    const stimFlag = matchFlag(arg, STIM_VALUE_FLAGS);
    if (stimFlag) {
      let value = stimFlag.inline;
      if (value === undefined) {
        const nextEntry = splitEntries[i + 1];
        if (nextEntry?.kind === 'toolToken') {
          value = nextEntry.token;
          i += 1;
        }
      }
      if (value === undefined || value === '') {
        return refusal('STIM_BAD_ARG', `${stimFlag.flag} needs a value.`, 'Pass the flag with its value.');
      }
      stimFlags[stimFlag.flag] = value;
      continue;
    }

    const deviceFlag = matchFlag(arg, DEVICE_VALUE_FLAGS);
    if (deviceFlag) {
      let value = deviceFlag.inline;
      if (value === undefined) {
        const nextEntry = splitEntries[i + 1];
        if (nextEntry?.kind === 'toolToken') {
          value = nextEntry.token;
          i += 1;
        }
      }
      if (value === undefined || value === '') {
        return refusal(
          'STIM_BAD_ARG',
          `${deviceFlag.flag} needs a value.`,
          "Leave it out: stim argent injects this workspace's device automatically.",
        );
      }
      namedDeviceIds.push(value);
      continue;
    }

    const deviceJsonFlag = matchFlag(arg, DEVICE_JSON_FLAGS);
    if (deviceJsonFlag) {
      let raw = deviceJsonFlag.inline;
      if (raw === undefined) {
        const nextEntry = splitEntries[i + 1];
        if (nextEntry?.kind === 'toolToken') {
          raw = nextEntry.token;
          i += 1;
        }
      }
      const parsedDevice = parseDeviceJsonValue(deviceJsonFlag.flag, raw);
      if ('refusal' in parsedDevice) return parsedDevice;
      namedDeviceIds.push(parsedDevice.id);
      continue;
    }

    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        recordGestureFlag(flagValues, arg.slice(2, eq), arg.slice(eq + 1));
        rest.push(arg);
        continue;
      }
      const rawKey = arg.slice(2);
      if (rawKey.startsWith('no-')) {
        rest.push(arg);
        continue;
      }
      const isBooleanFlag =
        tool !== null && Object.hasOwn(TOOL_BOOLEAN_FLAGS, tool) && TOOL_BOOLEAN_FLAGS[tool]?.has(rawKey) === true;
      const nextEntry = splitEntries[i + 1];
      if (isBooleanFlag) {
        if (nextEntry?.kind === 'toolToken' && isBooleanLiteral(nextEntry.token)) {
          rest.push(arg, nextEntry.token);
          i += 1;
        } else {
          rest.push(arg);
        }
        continue;
      }
      if (nextEntry?.kind === 'toolToken' && !nextEntry.token.startsWith('--')) {
        recordGestureFlag(flagValues, rawKey, nextEntry.token);
        rest.push(arg, nextEntry.token);
        i += 1;
        continue;
      }
      rest.push(arg);
      continue;
    }

    rest.push(arg);
  }

  return { tool, stimFlags, rest, namedDeviceIds, rawPayload, rawPayloads, flagValues, helpRequested };
}

function checkToolSafety(tool: string): ArgentRefusal | null {
  const lifecycleRemedy = Object.hasOwn(REFUSED_ARGENT_TOOLS, tool) ? REFUSED_ARGENT_TOOLS[tool] : undefined;
  if (lifecycleRemedy !== undefined) {
    return {
      code: 'STIM_BAD_ARG',
      message: `stim argent does not run ${tool}: Stim owns the lifecycle of this workspace's devices and services.`,
      remedy: lifecycleRemedy,
    };
  }
  if (!ALLOWED_ARGENT_TOOLS.has(tool)) {
    return {
      code: 'STIM_BAD_ARG',
      message: `stim argent does not allow tool ${tool}: only device-scoped UI, inspection and app tools are allowed on this workspace's device.`,
      remedy: `Run an allowed device tool (${TOOL_NAME_HINT}) or see \`stim guide agent device\`.`,
    };
  }
  return null;
}

function extractGesture(
  tool: string,
  rawPayload: Record<string, unknown>,
  flagValues: Record<string, unknown>,
): ArgentGesture | null {
  const read = (key: string): unknown => (Object.hasOwn(flagValues, key) ? flagValues[key] : rawPayload[key]);

  if (tool === 'gesture-tap') {
    const x = normalizedCoord(read('x'));
    const y = normalizedCoord(read('y'));
    if (x === null || y === null) return null;
    return { kind: 'tap', from: { x, y }, durationMs: 0 };
  }

  if (tool === 'gesture-swipe' || tool === 'gesture-drag') {
    const fromX = normalizedCoord(read('fromX') ?? read('x'));
    const fromY = normalizedCoord(read('fromY') ?? read('y'));
    const toX = normalizedCoord(read('toX') ?? read('x2'));
    const toY = normalizedCoord(read('toY') ?? read('y2'));
    if (fromX === null || fromY === null || toX === null || toY === null) return null;
    const durationMs = nonNegativeNumber(read('durationMs')) ?? DEFAULT_SWIPE_DURATION_MS;
    return { kind: 'swipe', from: { x: fromX, y: fromY }, to: { x: toX, y: toY }, durationMs };
  }

  return null;
}

/**
 * Resolves no-workspace `--version` / `--help` invocations for `stim argent`.
 * Returns `{ args }` to pass directly to `argent`, `{ refusal }` when a refused tool is named,
 * or `null` when the invocation requires workspace device binding.
 */
export function argentHelpOrVersion(argv: readonly string[]): { args: string[] } | { refusal: ArgentRefusal } | null {
  const [first, second] = argv;
  if (first === '--version' || first === '-v' || first === '-V') return { args: ['--version'] };
  if (first === undefined || first === '--help' || first === '-h') return { args: ['run', '--help'] };
  if (first === 'run' && (second === '--help' || second === '-h')) return { args: ['run', '--help'] };
  if (!argv.includes('--help') && !argv.includes('-h')) return null;

  const parsed = parseInvocation(argv);
  if ('refusal' in parsed) return parsed;
  if (!parsed.helpRequested) return null;
  if (!parsed.tool) return { args: ['run', '--help'] };
  const unsafe = checkToolSafety(parsed.tool);
  if (unsafe) return { refusal: unsafe };
  return { args: ['run', parsed.tool, '--help'] };
}

/**
 * Validates an Argent tool invocation and picks this workspace's device.
 * Refuses lifecycle/host-wide tools, foreign device selectors, foreign server overrides,
 * and unsupported platforms (`macos`, `web`) with `STIM_BAD_ARG`.
 */
export function planArgent(
  devices: readonly ArgentWorkspaceDevice[],
  argv: readonly string[],
): ArgentPlan | { refusal: ArgentRefusal } {
  const parsed = parseInvocation(argv);
  if ('refusal' in parsed) return parsed;
  const { tool, stimFlags, rest, namedDeviceIds, rawPayload, flagValues } = parsed;

  if (!tool) {
    return refusal(
      'STIM_BAD_ARG',
      'stim argent requires an Argent tool name.',
      'Pass an allowed tool name, e.g. `stim argent describe` or `stim argent gesture-tap --x 0.5 --y 0.5`.',
    );
  }

  const unsafe = checkToolSafety(tool);
  if (unsafe) return { refusal: unsafe };

  const slot = stimFlags['--slot'] ?? 'default';
  const asked = stimFlags['--platform'];
  const platform = asked === 'apple' ? 'ios' : asked;
  if (platform === 'macos') {
    return refusal(
      'STIM_BAD_ARG',
      "stim argent drives this workspace's iOS and Android devices, not macOS apps (hosted macOS is not supported until Argent's macOS helper aligns with Stim's supervisor).",
      'Use `stim agent-device` for macOS apps (see `stim guide macos`).',
    );
  }
  if (platform === 'web') {
    return refusal(
      'STIM_BAD_ARG',
      "stim argent drives this workspace's iOS and Android devices, not web pages.",
      'Use `stim agent-device --platform web` for the owned Chrome page (see `stim guide web`).',
    );
  }
  if (platform !== undefined && platform !== 'ios' && platform !== 'android') {
    return refusal(
      'STIM_BAD_ARG',
      `stim argent drives this workspace's iOS and Android devices, not --platform ${asked}.`,
      'Pass --platform ios or --platform android, or leave it out.',
    );
  }

  const where = slot === 'default' ? '' : ` in slot ${slot}`;
  const mobileDevices = devices.filter((device) => device.platform === 'ios' || device.platform === 'android');
  const listed = mobileDevices.map(describe).join(', ') || 'none';
  const inSlot = mobileDevices.filter((device) => device.slot === slot);
  let candidates = platform ? inSlot.filter((device) => device.platform === platform) : inSlot;

  const uniqueNamed = [...new Set(namedDeviceIds)];
  if (uniqueNamed.length > 1) {
    return refusal(
      'STIM_BAD_ARG',
      `Conflicting device selectors (${uniqueNamed.join(', ')}) were passed to stim argent.`,
      'Leave out --udid and --device-id: stim argent selects the workspace device itself.',
    );
  }
  const named = uniqueNamed[0];
  if (named !== undefined) {
    const matched = candidates.filter((device) => device.id === named);
    if (matched.length > 0) {
      candidates = matched;
    } else {
      const unstartedOwned = candidates.filter((device) => device.kind === 'owned' && device.id === null);
      if (unstartedOwned.length > 0) {
        candidates = unstartedOwned;
      } else {
        return refusal(
          'STIM_BAD_ARG',
          `${named} is not a device of this workspace${where}; stim argent drives only its own devices (${listed}).`,
          'Leave out --udid and --device-id: stim argent selects the workspace device itself. Use --slot or --platform to pick another of its devices.',
        );
      }
    }
  }

  if (!candidates.length) {
    const hasOnlyMacos = !platform && devices.length > 0 && devices.every((device) => device.platform === 'macos');
    if (hasOnlyMacos) {
      return refusal(
        'STIM_BAD_ARG',
        "stim argent drives this workspace's iOS and Android devices, not macOS apps (hosted macOS is not supported until Argent's macOS helper aligns with Stim's supervisor).",
        'Use `stim agent-device` for macOS apps (see `stim guide macos`).',
      );
    }
    const hasOnlyWeb = devices.some((device) => device.platform === 'web');
    return refusal(
      'STIM_NO_DEVICE',
      `This workspace has no ${platform ? `${platform} ` : ''}iOS or Android device${where} for stim argent to drive (its devices: ${listed}).`,
      hasOnlyWeb && !platform
        ? 'Use `stim agent-device --platform web` for the owned Chrome page (see `stim guide web`), or run `stim ios|android` first.'
        : `Run \`stim ${platform ?? 'ios|android'}${slot === 'default' ? '' : ` --slot ${slot}`}\` first.`,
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
  if (!device) {
    return refusal('STIM_NO_DEVICE', 'This workspace has no device to drive.', 'Run `stim ios|android` first.');
  }

  if (device.kind === 'eas' || device.kind === 'devicerouter') {
    const label = device.kind === 'devicerouter' ? 'a DeviceRouter' : 'an EAS Simulator';
    return refusal(
      'STIM_NO_DEVICE',
      `stim argent drives local and Stim-hosted iOS and Android devices, not this workspace's ${describe(device)}.`,
      `Use \`stim agent-device\` to drive ${label} session (see \`stim guide agent device\`).`,
    );
  }

  return {
    device,
    tool,
    args: rest,
    namedDeviceIds: uniqueNamed,
    gesture: extractGesture(tool, rawPayload, flagValues),
  };
}

/**
 * Builds the final `argent run <tool> --udid <deviceId> ...` argv after any workspace revive.
 * Refuses when the owned device is not running or a caller-supplied device selector does not match.
 */
export function argentArgs(plan: ArgentPlan): ArgentBuiltArgs | { refusal: ArgentRefusal } {
  const { device } = plan;
  if (device.kind === 'eas' || device.kind === 'devicerouter') {
    const label = device.kind === 'devicerouter' ? 'a DeviceRouter' : 'an EAS Simulator';
    return refusal(
      'STIM_NO_DEVICE',
      `stim argent drives local and Stim-hosted iOS and Android devices, not this workspace's ${describe(device)}.`,
      `Use \`stim agent-device\` to drive ${label} session (see \`stim guide agent device\`).`,
    );
  }
  if (device.kind === 'hosted') {
    return refusal(
      'STIM_BAD_ARG',
      'Hosted stim argent invocations run over stim-server RPC, not local argentArgs.',
      'Route hosted invocations through device-host.agent.exec.',
    );
  }
  if (device.id === null) {
    return refusal(
      'STIM_NO_DEVICE',
      `This workspace's ${describe(device)} is not running.`,
      `Run \`stim ${device.platform}${device.slot === 'default' ? '' : ` --slot ${device.slot}`}\` to boot it and launch the app.`,
    );
  }
  const foreign = plan.namedDeviceIds.find((id) => id !== device.id);
  if (foreign !== undefined) {
    return refusal(
      'STIM_BAD_ARG',
      `${foreign} does not match this workspace's ${describe(device)}.`,
      "Leave out --udid and --device-id: stim argent injects this workspace's device itself.",
    );
  }
  return {
    args: ['run', plan.tool, '--udid', device.id, ...plan.args],
    deviceId: device.id,
  };
}

const OUTPUT_PATH_FLAGS = ['--out', '--output', '--outputPath', '--output-path'] as const;
const OUTPUT_JSON_KEYS = ['out', 'output', 'outputPath'] as const;
const HOSTED_REFUSED_ARGENT_BASE_FLAGS = [
  ...OUTPUT_PATH_FLAGS,
  '--baseline',
  '--baselinePath',
  '--baseline-path',
  '--currentPath',
  '--current-path',
  '--path',
  '--file',
] as const;
const HOSTED_REFUSED_ARGENT_FLAGS = [
  ...HOSTED_REFUSED_ARGENT_BASE_FLAGS,
  ...HOSTED_REFUSED_ARGENT_BASE_FLAGS.map((flag) => `${flag}-json`),
] as const;
const HOSTED_REFUSED_ARGENT_JSON_KEYS = [
  ...OUTPUT_JSON_KEYS,
  'baseline',
  'baselinePath',
  'currentPath',
  'path',
  'file',
] as const;
const SAFE_EXT = /^\.[A-Za-z0-9]{1,8}$/;

function safeExt(pathOrExt: string | undefined, fallback: string): string {
  if (!pathOrExt) return fallback;
  const ext = SAFE_EXT.test(pathOrExt) ? pathOrExt : extname(pathOrExt);
  return SAFE_EXT.test(ext) ? ext.toLowerCase() : fallback;
}

function agentDeviceStopCommand(agentSession?: string): string {
  return agentSession && agentSession !== 'stim-hosted'
    ? `stim agent-device record stop --session ${agentSession}`
    : 'stim agent-device record stop';
}

/**
 * Extracts local output artifact paths on the client side before sending `args` to `device-host.agent.exec`.
 */
export function prepareHostedArgentClientArgs(plan: ArgentPlan): {
  args: string[];
  artifact: ArgentClientArtifact | null;
} {
  const { tool } = plan;
  const parsedInvocation = parseInvocation([tool, ...plan.args]);
  const helpRequested = !('refusal' in parsedInvocation) && parsedInvocation.helpRequested;
  if (
    helpRequested ||
    (tool !== 'screenshot' && tool !== 'screen-recording-start' && tool !== 'screen-recording-stop')
  ) {
    return { args: [tool, ...plan.args], artifact: null };
  }

  const out: string[] = [];
  let destPath: string | null = null;
  for (let i = 0; i < plan.args.length; i++) {
    const arg = plan.args[i];
    if (arg === undefined) continue;
    const outputFlag = matchFlag(arg, OUTPUT_PATH_FLAGS);
    if (outputFlag) {
      const value = outputFlag.inline !== undefined ? outputFlag.inline : plan.args[++i];
      if (value) destPath = value;
      continue;
    }
    if (arg === '--args' || arg.startsWith('--args=')) {
      const inline = arg.startsWith('--args=') ? arg.slice('--args='.length) : undefined;
      const raw = inline !== undefined ? inline : plan.args[++i];
      if (raw !== undefined) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isPlainObject(parsed)) {
            const next = { ...parsed };
            let stripped = false;
            for (const key of OUTPUT_JSON_KEYS) {
              if (typeof next[key] === 'string' && next[key].trim() !== '') {
                destPath = next[key];
                delete next[key];
                stripped = true;
              }
            }
            if (stripped) {
              if (Object.keys(next).length > 0) out.push('--args', JSON.stringify(next));
              continue;
            }
          }
        } catch {}
        out.push('--args', raw);
      }
      continue;
    }
    out.push(arg);
  }

  if (tool === 'screenshot') {
    return {
      args: [tool, ...out],
      artifact: { kind: 'screenshot', destPath, ext: safeExt(destPath ?? undefined, '.png') },
    };
  }
  if (tool === 'screen-recording-start') {
    return {
      args: [tool, ...out],
      artifact: { kind: 'record-start', destPath, ext: safeExt(destPath ?? undefined, '.mp4') },
    };
  }
  return { args: [tool, ...out], artifact: { kind: 'record-stop', destPath } };
}

/**
 * Host-side validation and argument construction for `device-host.agent.exec` with `driver: 'argent'`.
 * Refuses macOS sessions, foreign device selectors, lifecycle/host-wide tools, and host file paths.
 */
export function planHostedArgent(
  target: HostedAgentTarget,
  rawArgs: readonly string[],
  options: {
    artifactPath: (kind: 'screenshot' | 'recording', ext: string) => string;
    artifactExt?: string;
    activeRecording?: { driver?: 'agent-device' | 'argent'; agentSession?: string; ext: string } | null;
    pendingRecording?: { driver?: 'agent-device' | 'argent'; agentSession?: string; ext: string } | null;
  },
): HostedArgentPlan | { refusal: ArgentRefusal } {
  if (target.platform === 'macos') {
    return refusal(
      'STIM_BAD_ARG',
      "Hosted argent is not supported on macOS until Argent's macOS helper aligns with Stim's supervisor.",
      'Use `stim agent-device` to drive hosted macOS apps.',
    );
  }
  const deviceId = target.platform === 'ios' ? target.udid : target.serial;

  const parsed = parseInvocation(rawArgs);
  if ('refusal' in parsed) return parsed;
  const { tool, stimFlags, rest, namedDeviceIds, rawPayload, rawPayloads, flagValues, helpRequested } = parsed;

  const askedPlatform = stimFlags['--platform'] === 'apple' ? 'ios' : stimFlags['--platform'];
  if (askedPlatform !== undefined && askedPlatform !== target.platform) {
    return refusal(
      'STIM_BAD_ARG',
      `Refused --platform ${stimFlags['--platform']}: this hosted session targets ${target.platform}.`,
      `Leave out --platform or pass --platform ${target.platform}.`,
    );
  }
  const foreign = namedDeviceIds.find((id) => id !== deviceId);
  if (foreign !== undefined) {
    return refusal(
      'STIM_BAD_ARG',
      `${foreign} is not the device of this hosted session.`,
      'Leave out --udid and --device-id: Stim injects the hosted device automatically.',
    );
  }
  if (!tool) {
    if (helpRequested) {
      return {
        tool: 'help',
        args: ['run', '--help'],
        deviceId,
        gesture: null,
        artifactOp: null,
      };
    }
    return refusal(
      'STIM_BAD_ARG',
      'stim argent requires an Argent tool name.',
      'Pass an allowed tool name, e.g. `stim argent describe` or `stim argent gesture-tap --x 0.5 --y 0.5`.',
    );
  }
  const unsafe = checkToolSafety(tool);
  if (unsafe) return { refusal: unsafe };
  if (tool === 'screenshot-diff') {
    return refusal(
      'STIM_BAD_ARG',
      'Refused screenshot-diff on a hosted device: it reads image paths on the hosting Mac.',
      'Capture screenshots with `stim argent screenshot --output <local-path>` and diff them locally.',
    );
  }

  for (const payload of rawPayloads) {
    for (const key of HOSTED_REFUSED_ARGENT_JSON_KEYS) {
      if (Object.hasOwn(payload, key)) {
        return refusal(
          'STIM_BAD_ARG',
          `Refused --args.${key}: host file paths are not allowed on a hosted device.`,
          'Use `stim argent screenshot --output <local-path>` or `stim argent screen-recording-start --output <local-path>` from the client.',
        );
      }
    }
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue;
    const refusedFlag = matchFlag(arg, HOSTED_REFUSED_ARGENT_FLAGS);
    if (refusedFlag) {
      return refusal(
        'STIM_BAD_ARG',
        `Refused ${refusedFlag.flag}: host file paths are not allowed on a hosted device.`,
        'Pass output paths only through `stim argent screenshot` or `stim argent screen-recording-start` on the client.',
      );
    }
  }

  if (helpRequested) {
    return {
      tool,
      args: ['run', tool, '--help'],
      deviceId,
      gesture: null,
      artifactOp: null,
    };
  }

  const finalRest = [...rest];
  let artifactOp: HostedArgentArtifactOp | null = null;
  if (tool === 'screenshot') {
    const ext = safeExt(options.artifactExt, '.png');
    const tempPath = options.artifactPath('screenshot', ext);
    finalRest.push('--out', tempPath);
    artifactOp = { kind: 'screenshot', tempPath, ext };
  } else if (tool === 'screen-recording-start') {
    if (options.activeRecording) {
      const activeDriver = options.activeRecording.driver ?? 'argent';
      return refusal(
        'STIM_BAD_ARG',
        activeDriver === 'argent'
          ? 'A hosted recording is already running for this session.'
          : `A hosted recording is already running for this session (via ${activeDriver}).`,
        activeDriver === 'agent-device'
          ? `Run \`${agentDeviceStopCommand(options.activeRecording.agentSession)}\` before starting a new recording.`
          : 'Run `stim argent screen-recording-stop` before starting a new recording.',
      );
    }
    const ext = safeExt(options.artifactExt, '.mp4');
    artifactOp = { kind: 'record-start', ext };
  } else if (tool === 'screen-recording-stop') {
    if (!options.activeRecording) {
      if (options.pendingRecording) {
        if (options.pendingRecording.driver && options.pendingRecording.driver !== 'argent') {
          return refusal(
            'STIM_BAD_ARG',
            `An unacknowledged hosted recording awaits download from ${options.pendingRecording.driver}, not argent.`,
            `Retry \`${agentDeviceStopCommand(options.pendingRecording.agentSession)}\` to download it.`,
          );
        }
        artifactOp = {
          kind: 'record-stop',
          ext: options.pendingRecording.ext,
        };
      } else {
        return refusal(
          'STIM_BAD_ARG',
          'No recording is currently running for this hosted session.',
          'Start one first with `stim argent screen-recording-start --output <local-path>`.',
        );
      }
    } else if (options.activeRecording.driver && options.activeRecording.driver !== 'argent') {
      return refusal(
        'STIM_BAD_ARG',
        `The active hosted recording was started with ${options.activeRecording.driver}, not argent.`,
        `Stop it with \`${agentDeviceStopCommand(options.activeRecording.agentSession)}\`.`,
      );
    } else {
      artifactOp = {
        kind: 'record-stop',
        ext: options.activeRecording.ext,
      };
    }
  }

  return {
    tool,
    args: ['run', tool, '--udid', deviceId, ...finalRest],
    deviceId,
    gesture: extractGesture(tool, rawPayload, flagValues),
    artifactOp,
  };
}
