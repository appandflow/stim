import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agentDeviceBin from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { agentDeviceProblem, cachedProbe, parseScreenLockSettings } from '../src/device-host-state.ts';

describe('cachedProbe', () => {
  it('shares one run, keeps its answer for the TTL, then reads again', async () => {
    let runs = 0;
    const probe = cachedProbe(async () => ++runs, 5000);
    expect(await Promise.all([probe(), probe()])).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(await probe()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await probe()).toBe(2);
  });

  it('answers undefined after a second and gives the late answer to the next caller', async () => {
    let finish!: (value: string) => void;
    const probe = cachedProbe(() => new Promise<string>((resolve) => (finish = resolve)), 5000);
    const late = probe();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await late).toBeUndefined();
    finish('locked');
    await vi.advanceTimersByTimeAsync(0);
    expect(await probe()).toBe('locked');
  });

  it('keeps a failure as unknown until the TTL instead of running the command for every caller', async () => {
    let runs = 0;
    const probe = cachedProbe(async () => {
      runs++;
      throw new Error('osascript timed out');
    }, 5000);
    expect([await probe(), await probe()]).toEqual([undefined, undefined]);
    expect(runs).toBe(1);
  });
});

describe('parseScreenLockSettings', () => {
  const pmset = 'Currently in use:\n standby              0\n displaysleep         10 (display sleep prevented by x)\n';

  it('reads the types `defaults write` stores, and leaves unset values unknown', () => {
    expect(parseScreenLockSettings({ disableScreenLock: true, askForPassword: 0, idleTime: '300' }, pmset)).toEqual({
      disableScreenLock: true,
      askForPassword: false,
      idleTimeSeconds: 300,
      displaySleepMinutes: 10,
    });
    expect(parseScreenLockSettings({ disableScreenLock: null, askForPassword: null, idleTime: 'never' }, null)).toEqual(
      { disableScreenLock: null, askForPassword: null, idleTimeSeconds: null, displaySleepMinutes: null },
    );
  });
});

describe.skipIf(process.platform === 'win32')('agentDeviceProblem', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stim-host-state-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const problem = (setting: unknown, macos: number) =>
    agentDeviceProblem(setting, { HOME: dir, PATH: dir }, async () => macos);
  const install = (text: string) => {
    mkdirSync(join(dir, '.local', 'bin'), { recursive: true });
    const file = join(dir, '.local', 'bin', 'agent-device');
    writeFileSync(file, text);
    chmodSync(file, 0o755);
  };

  it('requires 0.21.37 from macOS 27, where an older one can capture the sharing indicator', async () => {
    install('#!/bin/sh\necho 0.21.36\n');
    expect(await problem('agent-device', 27)).toEqual({ problem: 'outdated', version: '0.21.36', required: '0.21.37' });
    expect(await problem('agent-device', 26)).toBeUndefined();
    install('#!/bin/sh\necho 0.21.37\n');
    expect(await problem('agent-device', 27)).toBeUndefined();
  });

  it('is missing where hosted commands need it, and unread where they use no agent-device', async () => {
    const resolve = vi.spyOn(agentDeviceBin, 'resolveAgentDevice').mockImplementation(() => {
      throw new Error('agent-device is not installed');
    });
    onTestFinished(() => resolve.mockRestore());
    expect(await problem('auto', 27)).toMatchObject({ problem: 'missing', required: '0.21.37' });
    expect(await problem(undefined, 27)).toBeUndefined();
    expect(await problem('argent', 27)).toBeUndefined();
  });

  it('names a command that finds no node on the service PATH', async () => {
    install('#!/bin/sh\nexec node "$0.mjs" "$@"\n');
    expect(await problem('agent-device', 27)).toMatchObject({ problem: 'no-node' });
  });
});
