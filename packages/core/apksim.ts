import { createConnection } from 'node:net';
import type { InputKey, KeyModifier } from './protocol.ts';

export class ApkSimRejection extends Error {
  constructor() {
    super('APKSim rejected the request.');
  }
}

/** Resolve the owned socket afresh for each request. APKSim serves one connection at a time. */
export async function apkSimRequest(
  resolveSocket: () => Promise<string>,
  command: string,
  timeoutMs = 5000,
): Promise<Buffer> {
  const [response] = await apkSimRequests(resolveSocket, [command], timeoutMs);
  if (!response) throw new Error('Incomplete APKSim response.');
  return response;
}

/** Send one gesture over a single verified connection, in command order. */
export async function apkSimRequests(
  resolveSocket: () => Promise<string>,
  commands: readonly [string, ...string[]],
  timeoutMs = 5000,
): Promise<Buffer[]> {
  if (commands.some((command) => /[\r\n\0]/.test(command))) throw new Error('Invalid APKSim command.');
  const path = await resolveSocket();
  const socket = createConnection(path);
  const timeout = setTimeout(() => socket.destroy(new Error('APKSim request timed out.')), timeoutMs);
  try {
    socket.write(commands.join('\n') + '\n');
    const replies: Buffer[] = [];
    let header = '';
    let length: number | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of socket) {
      let data: Buffer = chunk;
      while (data.length) {
        if (length === undefined) {
          const end = data.indexOf(10);
          header += data.subarray(0, end < 0 ? data.length : end).toString('latin1');
          if (header.length > 4096) throw new Error('Invalid APKSim response.');
          if (end < 0) break;
          // APKSim errors can echo input text.
          if (header.startsWith('ERR')) throw new ApkSimRejection();
          if (!/^OK \d+$/.test(header)) throw new Error('Invalid APKSim response.');
          length = Number(header.slice(3));
          if (length > 64 * 1024 * 1024) throw new Error('APKSim response too large.');
          data = data.subarray(end + 1);
        }
        const part = data.subarray(0, length - size);
        chunks.push(part);
        size += part.length;
        if (size < length) break;
        replies.push(Buffer.concat(chunks, length));
        if (replies.length === commands.length) return replies;
        data = data.subarray(part.length);
        header = '';
        length = undefined;
        chunks.length = 0;
        size = 0;
      }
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
