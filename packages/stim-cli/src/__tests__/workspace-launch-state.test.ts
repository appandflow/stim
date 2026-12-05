import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { clearWorkspaceLaunchAsync, readWorkspaceLaunches, type WorkspaceLaunchRecord } from '../stimd/metro/state.ts';
import { siblingPlatformSlots } from '../engine/slot-launch.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { upsertProject } from '../workspace/config.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';

let stimHome: string;
let root: string;

beforeEach(() => {
  stimHome = mkdtempSync(join(tmpdir(), 'stim-test-'));
  root = mkdtempSync(join(tmpdir(), 'stim-project-'));
  process.env.STIM_HOME = stimHome;
});

afterEach(() => {
  rmSync(stimHome, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function launch(appId: string, deviceId: string): WorkspaceLaunchRecord {
  return {
    appId,
    deviceId,
    metroPort: 8082,
    release: false,
    launchedAt: '2026-09-04T12:00:00.000Z',
  };
}

test('invalid launch entries are ignored instead of becoming reload targets', () => {
  writeWorkspaceState(root, {
    launches: {
      ios: { appId: 'com.example.ios' },
      'android:invalid-runtime': { ...launch('native', 'emulator-5556'), metroPort: null, runtime: 'unknown' },
      'android:contradictory-runtime': { ...launch('native', 'emulator-5558'), runtime: 'process' },
      'android:shell-name-extra': { ...launch('native', 'emulator-5560'), launchExtras: { 'a;reboot': 'x' } },
      'ios:non-string-argument': { ...launch('native', 'U1'), launchArguments: ['-Flag', 1] },
      'ios:fractional-dev-server-port': { ...launch('native', 'U2'), devServer: { port: 80.5, path: '/client.js' } },
      'ios:relative-dev-server-path': { ...launch('native', 'U3'), devServer: { port: 8082, path: 'client.js' } },
      android: launch('com.example.android', 'emulator-5554'),
    },
  });

  expect(readWorkspaceLaunches(root)).toEqual({ android: launch('com.example.android', 'emulator-5554') });
});

test('a launch record keeps the plugin dev server it names, with or without a probe path', () => {
  const ios = { ...launch('dev.stim.fixture', 'U1'), devServer: { port: 8082, path: '/client.js' } };
  const android = { ...launch('dev.stim.fixture', 'emulator-5554'), devServer: { port: 8082 } };
  writeWorkspaceState(root, { launches: { ios, android } });

  expect(readWorkspaceLaunches(root)).toEqual({ ios, android });
});

test('a sibling whose device state cannot be read counts as running, so it can never lend its bundle', async () => {
  upsertProject(root, { deviceSlots: { tablet: { ios: { deviceUdid: 'TABLET', owned: true } } } });
  setExecutor({
    runFileAsync: async () => {
      throw new Error('simctl timed out');
    },
  });
  try {
    expect(await siblingPlatformSlots(root, 'ios')).toEqual(['tablet']);
  } finally {
    resetExecutor();
  }
});

test('sibling discovery leaves the event loop available while waiting for the device listing', async () => {
  upsertProject(root, { deviceSlots: { tablet: { ios: { deviceUdid: 'TABLET', owned: true } } } });
  let resolveListing!: (value: string) => void;
  const listing = new Promise<string>((resolve) => {
    resolveListing = resolve;
  });
  setExecutor({ runFileAsync: () => listing });
  try {
    let completed = false;
    const siblings = siblingPlatformSlots(root, 'ios').then((slots) => {
      completed = true;
      return slots;
    });
    await setImmediate();
    expect(completed).toBe(false);
    resolveListing(
      JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
            { udid: 'TABLET', name: 'stim-tablet', state: 'Booted', isAvailable: true },
          ],
        },
      }),
    );
    expect(await siblings).toEqual(['tablet']);
  } finally {
    resolveListing('{}');
    resetExecutor();
  }
});

test.each([
  ['cannot be read', '', ['second']],
  ['names another AVD', 'stim-other\nOK', []],
  ['names the sibling', 'stim-second\nOK', ['second']],
])('an Android sibling is judged from the running emulators when an AVD name %s', async (_case, avdName, siblings) => {
  upsertProject(root, { deviceSlots: { second: { android: { avdName: 'stim-second', owned: true } } } });
  setExecutor({
    runFileAsync: async () => 'List of devices attached\nemulator-5554\tdevice\n',
    runFileQuietAsync: async () => avdName,
  });
  try {
    expect(await siblingPlatformSlots(root, 'android')).toEqual(siblings);
  } finally {
    resetExecutor();
  }
});

test.each(['ios', 'android'] as const)('clearing %s preserves the other platform and other slots', async (platform) => {
  const launches = {
    ios: launch('ios', 'U1'),
    android: launch('android', 'emulator-5554'),
    'ios:tablet': launch('tablet', 'U2'),
    'android:tablet': launch('tablet', 'emulator-5556'),
  };
  writeWorkspaceState(root, { launches });
  await clearWorkspaceLaunchAsync(root, platform, 'tablet');
  const expected: Record<string, WorkspaceLaunchRecord> = { ...launches };
  delete expected[`${platform}:tablet`];
  expect(readWorkspaceLaunches(root)).toEqual(expected);
});
