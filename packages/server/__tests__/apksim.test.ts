import { afterEach, expect, it, vi } from 'vitest';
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
    source.input({ input: 'text', text: 'a"\nb' }),
  ]);
  await vi.advanceTimersByTimeAsync(100);
  expect(received).toEqual(['screenshot']);
  finish(png);
  await sent;
  source.configure(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(received.slice(0, 6)).toEqual([
    'screenshot',
    'input down 0 1599',
    'input move 360 1599',
    'input up 719 1599',
    'input text ' + JSON.stringify('a"\nb'),
    'screenshot',
  ]);
  expect(received).toHaveLength(6);
  expect(frame).toHaveBeenCalled();
  await expect(source.input({ input: 'button', button: 'home' })).rejects.toThrow('APKSim input unavailable');
  await expect(source.input({ input: 'touch', phase: 'down', x: 0, y: 0, x2: 1, y2: 1 })).rejects.toThrow(
    'APKSim input unavailable',
  );
  await expect(source.input({ input: 'clipboard-get' })).rejects.toThrow('APKSim input unavailable');
  source.stop();
});
