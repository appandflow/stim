import { recordedApkSim } from '../apksim/control.ts';
import { apkSimViewer } from '../apksim/viewer.ts';
import { readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  INPUT_KEYS,
  KEY_MODIFIERS,
  MAX_INPUT_TEXT,
  PLATFORMS,
  type InputKey,
  type KeyModifier,
  type Platform,
  type FrameEvent,
} from '@stim-cli/core/protocol';
import { hostedDesktop, parseLinuxRecord, parseWindowsRecord } from '@stim-cli/core/state';
import { exitCli, processContext } from '../cli-operation.ts';
import { CliUsageError, defineOp, type Op } from '../cli/define-op.ts';
import { parseDeviceSlotOption } from '../devices/device-slots.ts';
import { getProject } from '../workspace/config.ts';
import { findProjectRoot, noProjectRefusal } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { liveWebRecord, readWebRecord } from '../web/state.ts';
import { workspaceDevices } from './workspace-device.ts';
import { withViewer, type Viewer } from '../device-viewer.ts';

export type Action =
  | { tool: 'screenshot'; path?: string }
  | { tool: 'click'; x: number; y: number; button: 'left' | 'right' | 'middle'; double: boolean }
  | { tool: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { tool: 'key'; key: InputKey; modifiers: KeyModifier[] }
  | { tool: 'type'; text: string };

const common = {
  platform: { flags: '--platform <platform>', description: PLATFORMS.join(', ') },
  slot: { flags: '--slot <name>', description: 'Use this workspace device slot', parse: parseDeviceSlotOption },
  json: { flags: '--json', description: 'print the result as JSON on stdout' },
} as const;

function number(value: string | undefined, name: string, min: number, max: number): number {
  const n = Number(value);
  if (!value?.trim() || !Number.isFinite(n) || n < min || n > max)
    throw new CliUsageError(`${name} must be a number from ${min} to ${max}.`);
  return n;
}

function pixels(x: string, y: string) {
  return { x: number(x, 'x', 0, Number.MAX_SAFE_INTEGER), y: number(y, 'y', 0, Number.MAX_SAFE_INTEGER) };
}

function selectPlatform(workspace: string, slot: string, apksim: boolean, requested?: string): Platform {
  if (requested !== undefined && !PLATFORMS.some((p) => p === requested))
    throw new CliUsageError(`Use --platform with one of ${PLATFORMS.join(', ')}.`);
  const state = readWorkspaceState(workspace);
  const available: Platform[] = workspaceDevices(getProject(workspace), state)
    .filter((d) => d.slot === slot && (d.kind === 'hosted' || (d.kind === 'owned' && (d.platform !== 'macos' || d.id))))
    .map((d) => d.platform);
  if (slot === 'default') {
    if (apksim && !available.includes('android')) available.push('android');
    const windows = parseWindowsRecord(state?.windows);
    if (windows?.host || windows?.app) available.push('windows');
    const linux = parseLinuxRecord(state?.linux);
    if (linux?.host || linux?.app) available.push('linux');
    if (liveWebRecord(readWebRecord(workspace))) available.push('web');
  }
  const chosen = requested === undefined ? available : available.filter((p) => p === requested);
  if (chosen.length === 1 && chosen[0]) return chosen[0];
  throw Object.assign(
    new Error(
      chosen.length
        ? `More than one target in slot ${slot}. Pass --platform with one of ${chosen.join(', ')}.`
        : `No owned ${requested ?? 'app or device'} in slot ${slot}. Run stim status and launch the target first.`,
    ),
    {
      code: 'STIM_DEVICE_TOOL_TARGET',
      remedy: 'Check stim status and select a running target with --platform and --slot.',
    },
  );
}

async function screenshot(frame: FrameEvent, file?: string) {
  const path = file === undefined ? join(tmpdir(), `stim-${randomUUID()}.jpg`) : file;
  await writeFile(path, Buffer.from(frame.data, 'base64'), { mode: 0o600 });
  return { path, width: frame.width, height: frame.height, format: 'jpeg' };
}

function inputFor(
  viewer: Viewer,
  platform: Platform,
  { width, height }: FrameEvent,
  action: Exclude<Action, { tool: 'screenshot' }>,
) {
  if (action.tool === 'type')
    return (session: string) => viewer.call('input.text', { session, text: action.text, confirm: true });
  if (action.tool === 'key')
    return (session: string) =>
      viewer.call('input.key', { session, key: action.key, modifiers: action.modifiers, confirm: true });
  if (action.x > width || action.y > height)
    throw new CliUsageError(
      `Coordinates are outside the current ${width}x${height} frame. Run stim device screenshot again.`,
    );
  const point = { x: action.x / width, y: action.y / height, confirm: true as const };
  if (action.tool === 'scroll')
    return (session: string) =>
      viewer.call('input.scroll', { session, ...point, deltaX: action.deltaX, deltaY: action.deltaY });
  return async (session: string) => {
    for (let click = 0; click < (action.double ? 2 : 1); click++) {
      for (const phase of ['down', 'up'] as const) {
        await viewer.call('input.touch', {
          session,
          ...point,
          phase,
          ...(action.button === 'left' ? {} : { mouseButton: action.button }),
          ...(click === 1 && hostedDesktop(platform) ? { clickCount: 2 as const } : {}),
        });
      }
    }
  };
}

async function run(options: { platform?: string; slot?: string; json?: boolean }, parse: () => Action) {
  const { cwd, output } = processContext('');
  try {
    const action = parse();
    const workspace = findProjectRoot(cwd);
    if (!workspace) throw noProjectRefusal(cwd);
    const slot = options.slot ?? 'default';
    const launch = slot === 'default' ? readWorkspaceLaunches(workspace).android : undefined;
    const apksim = !!launch?.deviceId.startsWith('apksim:');
    const platform = selectPlatform(workspace, slot, apksim, options.platform);
    const target = { workspace, platform, slot };
    const local = platform === 'android' && apksim;
    const instance = local ? getProject(workspace)?.apksim : undefined;
    if (local && (!launch || !recordedApkSim(instance, launch)))
      throw new Error('The recorded APKSim app changed. Run stim android.');
    if (
      !local &&
      !hostedDesktop(platform) &&
      (action.tool === 'scroll' || (action.tool === 'click' && action.button !== 'left'))
    )
      throw new CliUsageError('Scrolling and secondary mouse buttons require a Windows, Linux or macOS app.');
    const result = instance
      ? await apkSimViewer(workspace, cwd, instance, action)
      : await withViewer(target, async (viewer, frame) => {
          if (action.tool === 'screenshot')
            return screenshot(frame, action.path === undefined ? undefined : resolve(cwd, action.path));
          const sendInput = inputFor(viewer, platform, frame, action);
          const { session, mouseButtons } = await viewer.call('control.begin', target);
          try {
            if (action.tool === 'click' && action.button !== 'left' && !mouseButtons)
              throw new Error('Update Stim on the host to use right and middle clicks.');
            await sendInput(session);
          } finally {
            await viewer.call('control.end', { session }).catch(() => {});
          }
          return { tool: action.tool, platform, slot };
        });
    const line = options.json
      ? JSON.stringify(result)
      : 'path' in result
        ? `${result.path} (${result.width}x${result.height} ${result.format})`
        : `${result.tool} sent to ${platform} in slot ${slot}.`;
    output('stdout', `${line}\n`);
  } catch (cause) {
    const error = cause && typeof cause === 'object' && 'message' in cause ? cause : new Error(String(cause));
    const code =
      'code' in error && typeof error.code === 'string' && error.code.startsWith('STIM_')
        ? error.code
        : 'STIM_DEVICE_TOOL_FAILED';
    const remedy =
      'remedy' in error
        ? error.remedy
        : code === 'STIM_BAD_ARG'
          ? 'Check stim device --help.'
          : 'Check the running target with stim status.';
    output('stderr', `${code}: ${error.message}\n${remedy}\n`);
    if (options.json) output('stdout', JSON.stringify({ code, message: error.message, remedy }) + '\n');
    exitCli(1);
  }
}

export function deviceViewerOps(): Op[] {
  return [
    defineOp({
      name: 'screenshot',
      arguments: '[path]',
      description: 'Save one frame from the owned app or device.',
      options: common,
      run: ({ args: [path], options }) => run(options, () => ({ tool: 'screenshot', path })),
    }),
    defineOp({
      name: 'click',
      arguments: '<x> <y>',
      description: 'Click at screenshot pixel coordinates.',
      options: {
        ...common,
        button: { flags: '--button <button>', description: 'left (default), right or middle' },
        double: { flags: '--double', description: 'Click twice' },
      },
      run: ({ args: [x, y], options }) =>
        run(options, () => {
          const button = options.button ?? 'left';
          if (button !== 'left' && button !== 'right' && button !== 'middle')
            throw new CliUsageError('Use --button left, right or middle.');
          return { tool: 'click', ...pixels(x, y), button, double: !!options.double };
        }),
    }),
    defineOp({
      name: 'type',
      arguments: '<text>',
      description: 'Type into the focused field.',
      options: common,
      run: ({ args: [text], options }) =>
        run(options, () => {
          if (!text.length || text.length > MAX_INPUT_TEXT)
            throw new CliUsageError(`Pass 1 to ${MAX_INPUT_TEXT} characters.`);
          return { tool: 'type', text };
        }),
    }),
    defineOp({
      name: 'key',
      arguments: '<key>',
      description: `Press a key: ${INPUT_KEYS.join(', ')}.`,
      options: {
        ...common,
        modifiers: { flags: '--modifiers <list>', description: `Comma-separated: ${KEY_MODIFIERS.join(', ')}` },
      },
      run: ({ args: [key], options }) =>
        run(options, () => {
          const valid = INPUT_KEYS.find((k) => k === key);
          if (!valid) throw new CliUsageError('Unsupported key. See stim device key --help.');
          const modifiers: KeyModifier[] = [];
          for (const name of options.modifiers?.split(',') ?? []) {
            const modifier = KEY_MODIFIERS.find((m) => m === name.trim());
            if (!modifier || modifiers.includes(modifier))
              throw new CliUsageError(`Use each modifier once: ${KEY_MODIFIERS.join(', ')}.`);
            modifiers.push(modifier);
          }
          return { tool: 'key', key: valid, modifiers };
        }),
    }),
    defineOp({
      name: 'scroll',
      arguments: '<x> <y>',
      description: 'Scroll at screenshot pixel coordinates in a desktop app or APKSim.',
      options: {
        ...common,
        dx: { flags: '--dx <n>', description: 'Horizontal pixels (-1000 to 1000)', mandatory: true },
        dy: { flags: '--dy <n>', description: 'Vertical pixels (-1000 to 1000)', mandatory: true },
      },
      run: ({ args: [x, y], options }) =>
        run(options, () => ({
          tool: 'scroll',
          ...pixels(x, y),
          deltaX: number(options.dx, '--dx', -1000, 1000),
          deltaY: number(options.dy, '--dy', -1000, 1000),
        })),
    }),
  ];
}
