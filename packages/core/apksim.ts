import { createConnection } from 'node:net';
import type { InputKey, KeyModifier } from './protocol.ts';

/** Resolve the owned socket afresh for each request. APKSim serves one connection at a time. */
export async function apkSimRequest(
  resolveSocket: () => Promise<string>,
  command: string,
  timeoutMs = 5000,
): Promise<Buffer> {
  if (/[\r\n\0]/.test(command)) throw new Error('Invalid APKSim command.');
  const path = await resolveSocket();
  const socket = createConnection(path);
  const timeout = setTimeout(() => socket.destroy(new Error('APKSim request timed out.')), timeoutMs);
  try {
    socket.write(command + '\n');
    let header = '';
    let length: number | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of socket) {
      let data: Buffer = chunk;
      if (length === undefined) {
        const end = data.indexOf(10);
        header += data.subarray(0, end < 0 ? data.length : end).toString('latin1');
        if (header.length > 4096) throw new Error('Invalid APKSim response.');
        if (end < 0) continue;
        // APKSim errors can echo input text.
        if (header.startsWith('ERR')) throw new Error('APKSim rejected the request.');
        if (!/^OK \d+$/.test(header)) throw new Error('Invalid APKSim response.');
        length = Number(header.slice(3));
        if (length > 64 * 1024 * 1024) throw new Error('APKSim response too large.');
        data = data.subarray(end + 1);
      }
      chunks.push(data);
      size += data.length;
      if (size >= length) return Buffer.concat(chunks, length);
    }
    throw new Error('Incomplete APKSim response.');
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

const keys: Partial<Record<InputKey, string>> = {
  left: 'DPAD_LEFT',
  right: 'DPAD_RIGHT',
  up: 'DPAD_UP',
  down: 'DPAD_DOWN',
  return: 'ENTER',
  backspace: 'DEL',
};
const modifiers = { command: 'CTRL', control: 'CTRL', shift: 'SHIFT', option: 'ALT' };

export function apkSimKey(key: InputKey, pressed: readonly KeyModifier[]): string | null {
  const mods = pressed.map((m) => modifiers[m]);
  if (mods.includes('CTRL') && ['c', 'x', 'v'].includes(key)) return null;
  return 'input key ' + [...new Set(mods), 'KEYCODE_' + (keys[key] ?? key.toUpperCase())].join('+');
}
