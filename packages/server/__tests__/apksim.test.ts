import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureProcessIdentity } from '@stim-cli/core/process-identity';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as core from '@stim-cli/core';
import * as state from '@stim-cli/core/state';
import { ApkSimSource } from '../src/apksim.ts';

afterEach(() => vi.restoreAllMocks());

it('finishes an in-flight capture, prioritizes queued input, coalesces moves and stops capturing on detach', async () => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47);
  png.writeUInt32BE(720, 16);
  png.writeUInt32BE(1600, 20);
  let finish: (png: Buffer) => void = () => {
    throw new Error('Capture not started.');
  };
  const pending = new Promise<Buffer>((resolve) => {
    finish = resolve;
  });
  const received: string[] = [];
  vi.spyOn(state, 'getProject').mockReturnValue(null);
  vi.spyOn(core, 'apkSimRequest').mockImplementation(async (_resolve, command) => {
    received.push(command);
    if (command === 'input key KEYCODE_TAB') await new Promise((resolve) => setTimeout(resolve, 40));
    return command === 'screenshot' ? pending : Buffer.alloc(0);
  });
  const frame = vi.fn<(png: Buffer) => void>();
  const source = new ApkSimSource(
    { root: '/app', pid: 23, appId: 'dev.app' },
    'apksim:stim-012345abcdef',
    async () => 23,
    frame,
    () => {
      throw new Error('unexpected failure');
    },
  );
  source.configure(30);
  const touch = (phase: 'down' | 'move' | 'up', x: number) => source.input({ input: 'touch', phase, x, y: 1 });
  const sent = Promise.all([
    touch('down', 0),
    touch('move', 0.1),
    touch('move', 0.5),
    touch('up', 1),
    source.input({ input: 'text', text: 'a"\b\t\nb' }),
    source.input({ input: 'button', button: 'back' }),
  ]);
  await vi.advanceTimersByTimeAsync(100);
  expect(received).toEqual(['screenshot']);
  finish(png);
  await vi.advanceTimersByTimeAsync(41);
  await sent;
  source.configure(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(received).toEqual([
    'screenshot',
    'input down 0 1599',
    'screenshot',
    'input move 360 1599',
    'input up 719 1599',
    'input text ' + JSON.stringify('a"'),
    'input key KEYCODE_DEL',
    'input key KEYCODE_TAB',
    'screenshot',
    'input key KEYCODE_ENTER',
    'input text "b"',
    'input key BACK',
  ]);
  expect(frame).toHaveBeenCalled();
  await expect(source.input({ input: 'button', button: 'home' })).rejects.toThrow('APKSim input unavailable');
  await expect(source.input({ input: 'touch', phase: 'down', x: 0, y: 0, x2: 1, y2: 1 })).rejects.toThrow(
    'APKSim input unavailable',
  );
  await expect(source.input({ input: 'clipboard-get' })).rejects.toThrow('APKSim input unavailable');
  source.stop();
});

it.each([
  [60, 27],
  [120, 15],
])('keeps capturing during a %i Hz drag', async (hz, inputMs) => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47);
  png.writeUInt32BE(720, 16);
  png.writeUInt32BE(1600, 20);
  const received: string[] = [];
  vi.spyOn(state, 'getProject').mockReturnValue(null);
  vi.spyOn(core, 'apkSimRequest').mockImplementation(async (_resolve, command) => {
    received.push(command);
    await new Promise((resolve) => setTimeout(resolve, command === 'screenshot' ? 30 : inputMs));
    return png;
  });
  const frame = vi.fn<() => void>();
  const source = new ApkSimSource(
    { root: '/app', pid: 23, appId: 'dev.app' },
    'apksim:stim-012345abcdef',
    async () => 23,
    frame,
    vi.fn<() => void>(),
  );
  source.configure(30);
  const touch = (phase: 'down' | 'move' | 'up', x: number) => source.input({ input: 'touch', phase, x, y: 0 });
  const sent = [touch('down', 0)];
  for (let second = 0; second < 2; second++) {
    for (let i = 1; i <= hz; i++) {
      await vi.advanceTimersByTimeAsync(1000 / hz);
      sent.push(touch('move', (second * hz + i) / (2 * hz)));
    }
    expect(frame.mock.calls.length).toBeGreaterThan(10);
    frame.mockClear();
  }
  sent.push(touch('up', 1));
  await vi.advanceTimersByTimeAsync(250);
  await Promise.all(sent);
  source.stop();
  const inputs = received.filter((command) => command !== 'screenshot');
  expect(inputs[0]).toBe('input down 0 0');
  expect(inputs.slice(-2)).toEqual(['input move 719 0', 'input up 719 0']);
});

it.skipIf(process.platform === 'win32').each(['engine', 'socket', 'disconnect'])(
  'ends input on engine or socket loss (%s)',
  async (replacement) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'apk-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('STIM_HOME', home);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const name = 'stim-012345abcdef';
    const directory = state.apkSimDirectory(name);
    const path = state.apkSimSocket(name);
    mkdirSync(directory, { recursive: true });
    const pid = process.pid;
    const identity = captureProcessIdentity(pid);
    if (!identity.ok) throw new Error(identity.reason);
    const engine = { pid, processToken: identity.token };
    const apksim = {
      owned: true,
      name,
      directory,
      inode: lstatSync(directory).ino,
      appId: 'dev.app',
      supervisor: engine,
      engine,
    };
    const save = () => writeFileSync(state.getConfigPath(), JSON.stringify({ projects: { [home]: { apksim } } }));
    save();
    writeFileSync(state.createdDevicesFile(), JSON.stringify({ apksim: [directory] }));
    const commands: string[] = [];
    const listen = async () => {
      const server = createServer((socket) =>
        socket.once('data', (bytes) => {
          commands.push(bytes.toString());
          if (replacement === 'disconnect' && commands.length > 1) socket.destroy();
          else socket.end('OK 0\n');
        }),
      );
      server.listen(path);
      onTestFinished(() => {
        server.close();
      });
      await once(server, 'listening');
    };
    await listen();
    const failed = vi.fn<() => void>();
    const source = new ApkSimSource(
      { root: home, pid, appId: apksim.appId },
      'apksim:' + name,
      async () => pid,
      vi.fn<() => void>(),
      failed,
    );
    const back = () => source.input({ input: 'button', button: 'back' });
    await back();
    if (replacement === 'engine') {
      apksim.engine = { ...engine, pid: pid + 1 };
      save();
    } else if (replacement === 'socket') {
      renameSync(path, path + '.old');
      await listen();
    }
    await expect(back()).rejects.toThrow('APKSim input failed');
    expect(failed).toHaveBeenCalledOnce();
    expect(commands).toEqual(Array(replacement === 'disconnect' ? 2 : 1).fill('input key BACK\n'));
  },
);
