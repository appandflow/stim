import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { InputKey } from '@stim-cli/core/protocol';
import type { ApkSimRecord } from '@stim-cli/core/state';
import type { Action } from '../commands/device-viewer.ts';
import { recordWorkspaceUseAsync } from '../workspace/workspace-state.ts';
import { apkSimControl, apkSimDoubleTap } from './control.ts';
import { apkSimRemedy } from './runtime.ts';

const keys: Partial<Record<InputKey, string>> = {
  left: 'DPAD_LEFT',
  right: 'DPAD_RIGHT',
  up: 'DPAD_UP',
  down: 'DPAD_DOWN',
  return: 'ENTER',
  backspace: 'DEL',
};
const modifiers = { command: 'CTRL', control: 'CTRL', shift: 'SHIFT', option: 'ALT' };

function unsupported(message: string): never {
  throw Object.assign(new Error(message), { code: 'STIM_DEVICE_TOOL_UNSUPPORTED', remedy: apkSimRemedy });
}

export async function apkSimViewer(
  root: string,
  cwd: string,
  instance: ApkSimRecord,
  action: Action,
): Promise<
  | { path: string; width: number; height: number; format: 'png' }
  | { tool: string; platform: 'android'; slot: 'default' }
> {
  const send = (command: string) => apkSimControl(root, instance, command);
  await recordWorkspaceUseAsync(root);
  if (action.tool === 'screenshot') {
    const png = await send('screenshot');
    if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('APKSim did not return a PNG.');
    const path = action.path === undefined ? join(tmpdir(), `stim-${randomUUID()}.png`) : resolve(cwd, action.path);
    await writeFile(path, png, { mode: 0o600 });
    return { path, width: png.readUInt32BE(16), height: png.readUInt32BE(20), format: 'png' };
  }
  if (action.tool === 'type') {
    const ime = JSON.parse((await send('input ime')).toString());
    if (!Number(ime.editorInputType)) throw new Error('Click an editable field before typing in APKSim.');
    const reply = await send('input text ' + JSON.stringify(action.text));
    if (!reply.toString().trim().endsWith(' ok') || reply.includes('BaseInputConnection, no editor'))
      throw new Error('APKSim did not commit the text.');
  } else {
    let command: string;
    if (action.tool === 'key') {
      const mods = action.modifiers.map((m) => modifiers[m]);
      if (mods.includes('CTRL') && ['c', 'x', 'v'].includes(action.key)) unsupported('APKSim has no clipboard.');
      const key = keys[action.key] ?? action.key.toUpperCase();
      command = 'input key ' + [...new Set(mods), 'KEYCODE_' + key].join('+');
    } else {
      if (action.tool === 'click' && action.button !== 'left') unsupported('APKSim accepts taps only.');
      const { width, height, densityDpi } = JSON.parse((await send('display')).toString());
      const x = Math.round(action.x),
        y = Math.round(action.y);
      if (x >= width || y >= height) throw new Error('Outside the APKSim display. Run stim device screenshot again.');
      if (action.tool === 'scroll') {
        if (!action.deltaX && !action.deltaY) throw new Error('Pass a nonzero scroll delta.');
        // Android ViewConfiguration uses 64 dp per wheel tick.
        const tick = (64 * densityDpi) / 160;
        command = `input scroll ${x} ${y} ${-action.deltaY / tick} ${action.deltaX / tick}`;
      } else command = `input tap ${x} ${y}`;
    }
    const { stackingOrder }: { stackingOrder: { id: number; handled: number; finished: number }[] } = JSON.parse(
      (await send('input state')).toString(),
    );
    const replies =
      action.tool === 'click' && action.double ? await apkSimDoubleTap(root, instance, command) : [await send(command)];
    for (const reply of replies) {
      const match = /-> Window\{(\d+) .* finished handled=(\d+)\/(\d+)/.exec(reply.toString());
      const receiver = stackingOrder.find((w) => w.id === Number(match?.[1]));
      const handled = Number(match?.[2]);
      const finished = Number(match?.[3]);
      if (!receiver || !(action.tool === 'scroll' ? finished > receiver.finished : handled > receiver.handled))
        throw new Error(
          'The APKSim app did not handle this input. Check the focused view with stim device screenshot.',
        );
      receiver.handled = handled;
    }
  }
  return { tool: action.tool, platform: 'android', slot: 'default' };
}
