import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEVICE_IDLE_SHUTDOWN_KEY, readDeviceIdleShutdowns, type DeviceActivity } from '@stim-cli/core/state';
import { clearDeviceIdleShutdown, idleShutdownDueMs, shutDownIdleDevices } from '../devices/idle-shutdown.ts';
import * as apkSim from '../apksim/state.ts';
import { teardownApkSim, teardownOwnedIosSim } from '../devices/teardown.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { upsertProject } from '../workspace/config.ts';

vi.mock('../devices/teardown.ts', () => ({
  teardownApkSim: vi.fn<typeof import('../devices/teardown.ts').teardownApkSim>(),
  teardownOwnedIosSim: vi.fn<typeof import('../devices/teardown.ts').teardownOwnedIosSim>(),
  teardownOwnedAvd: vi.fn<typeof import('../devices/teardown.ts').teardownOwnedAvd>(),
}));
vi.mock('../devices/ios.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/ios.ts')>()),
  listAllIosSimsAsync: async () =>
    ['MINE', 'OTHER'].map((udid) => ({
      udid,
      name: `stim-${udid}`,
      state: 'Booted',
      runtime: 'iOS 27.0',
      deviceTypeIdentifier: 'iPhone',
      available: true,
    })),
}));
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';

const NOW = Date.parse('2026-09-27T12:00:00.000Z');
const MINUTE = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const due = (activity: DeviceActivity, buildInProgress = false) =>
  idleShutdownDueMs(activity, {
    idleMs: 2 * MINUTE,
    now: NOW,
    buildInProgress,
  });

describe('idleShutdownDueMs', () => {
  test('a driver, a Stim or agent-device lock, or unreadable evidence keeps an old device up', () => {
    const old = at(5 * 3_600_000);
    const driven = (tool: string, basis: string): DeviceActivity => ({
      state: 'driven',
      driver: { tool, pid: null, since: old },
      lastActivityAt: old,
      basis: [basis],
    });
    expect(due(driven('agent-device', 'agent-device-lease'))).toBe(null);
    expect(due(driven('stim device lock', 'device-lock'))).toBe(null);
    expect(due(driven('maestro', 'driver-process'))).toBe(null);
    expect(
      due({
        state: 'unknown',
        lastActivityAt: old,
        basis: ['agent-device-claim'],
      }),
    ).toBe(null);
  });

  test('a build in the workspace keeps an old device up', () => {
    expect(
      due(
        {
          state: 'idle',
          lastActivityAt: at(5 * 3_600_000),
          basis: ['device-log'],
        },
        true,
      ),
    ).toBe(null);
  });

  test('on Windows, the missing ps probe alone does not keep a device up', () => {
    const activity: DeviceActivity = {
      state: 'unknown',
      lastActivityAt: at(5 * MINUTE),
      basis: ['driver-process'],
    };
    const opts = { idleMs: 2 * MINUTE, now: NOW, buildInProgress: false };
    expect(idleShutdownDueMs(activity, { ...opts, platform: 'win32' })).toBe(5 * MINUTE);
    expect(idleShutdownDueMs(activity, { ...opts, platform: 'darwin' })).toBe(null);
    expect(
      idleShutdownDueMs({ ...activity, basis: ['driver-process', 'instrumentation'] }, { ...opts, platform: 'win32' }),
    ).toBe(null);
  });
});

describe('clearDeviceIdleShutdown', () => {
  let stimHome: string;

  beforeEach(() => {
    stimHome = mkdtempSync(join(tmpdir(), 'stim-idle-shutdown-'));
    process.env.STIM_HOME = stimHome;
  });

  afterEach(() => {
    rmSync(stimHome, { recursive: true, force: true });
    delete process.env.STIM_HOME;
  });

  test('a run waits for a workspace state lock held by another process without blocking the event loop', async () => {
    const root = join(stimHome, 'app');
    writeWorkspaceState(root, { [DEVICE_IDLE_SHUTDOWN_KEY]: { ios: { at: at(0), idleMinutes: 30 } } });
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const { withWorkspaceStateLock } = await import(process.argv[1]);
          withWorkspaceStateLock(process.argv[2], () => {
            process.stdout.write('held');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
          });
        `,
        new URL('../workspace/workspace-state.ts', import.meta.url).href,
        root,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = once(holder, 'exit');
    try {
      await once(holder.stdout, 'data');
      let ticks = 0;
      const timer = setInterval(() => ticks++, 20);
      try {
        await clearDeviceIdleShutdown(root, 'ios');
      } finally {
        clearInterval(timer);
      }
      expect(ticks).toBeGreaterThan(5);
      expect(readDeviceIdleShutdowns(readWorkspaceState(root))).toEqual({});
    } finally {
      holder.kill('SIGKILL');
      await exited;
    }
  });
});

describe('shutDownIdleDevices', () => {
  let stimHome: string;
  let home: string | undefined;

  beforeEach(() => {
    stimHome = mkdtempSync(join(tmpdir(), 'stim-idle-sweep-'));
    process.env.STIM_HOME = stimHome;
    home = process.env.HOME;
    process.env.HOME = stimHome;
    setExecutor({ runFileQuietAsync: async () => '' } as never);
    vi.mocked(teardownOwnedIosSim).mockReset();
  });

  afterEach(() => {
    resetExecutor();
    process.env.HOME = home;
    rmSync(stimHome, { recursive: true, force: true });
    delete process.env.STIM_HOME;
  });

  function setup() {
    const mine = join(stimHome, 'mine');
    const other = join(stimHome, 'other');
    upsertProject(mine, { platforms: { ios: { deviceUdid: 'MINE', owned: true } } });
    upsertProject(other, { platforms: { ios: { deviceUdid: 'OTHER', owned: true } } });
    for (const root of [mine, other]) writeWorkspaceState(root, { lastUsedAt: at(10 * MINUTE) });
    return mine;
  }

  test('idle shutdown stops the APKSim engine and retains its sandbox', async ({ onTestFinished }) => {
    const root = join(stimHome, 'apk');
    const state = vi.spyOn(apkSim, 'apkSimState').mockReturnValue('running');
    onTestFinished(() => {
      state.mockRestore();
    });
    upsertProject(root, {
      apksim: { name: 'stim-012345abcdef', appId: 'dev.example', owned: true, directory: root, inode: 1 },
    });
    writeWorkspaceState(root, { lastUsedAt: at(10 * MINUTE) });
    vi.mocked(teardownApkSim).mockResolvedValue(true);
    expect(await shutDownIdleDevices(root, 2 * MINUTE, vi.fn(), NOW)).toBe(1);
    expect(teardownApkSim).toHaveBeenCalledWith(root, false, undefined);
    expect(readDeviceIdleShutdowns(readWorkspaceState(root))).toEqual({ android: { at: at(0), idleMinutes: 10 } });
  });

  test("shuts down only its own workspace's idle device, without deleting it, and records why", async () => {
    const mine = setup();
    vi.mocked(teardownOwnedIosSim).mockResolvedValue({ status: 'torn-down', label: 'stim-MINE' });
    const log: { event: string; msg: string }[] = [];
    expect(await shutDownIdleDevices(mine, 2 * MINUTE, (entry) => log.push(entry), NOW)).toBe(1);
    expect(vi.mocked(teardownOwnedIosSim).mock.calls).toEqual([['MINE', { label: 'stim-MINE', workspace: mine }]]);
    expect(readDeviceIdleShutdowns(readWorkspaceState(mine))).toEqual({ ios: { at: at(0), idleMinutes: 10 } });
    expect(log).toEqual([
      { level: 'info', event: 'device_idle_shutdown', msg: 'shut down simulator stim-MINE, idle 10m' },
    ]);
  });
});

test('idle shutdown records preserve a reclaim reason and accept legacy records without one', () => {
  const old = { at: at(0), idleMinutes: 30 };
  expect(
    readDeviceIdleShutdowns({
      deviceIdleShutdowns: {
        ios: old,
        android: { ...old, reason: 'reclaimed for a waiting run' },
        'ios:fold': { ...old, reason: 'idle' },
        'ios:unknown': { ...old, reason: 'future-reason' },
      },
    }),
  ).toEqual({
    ios: old,
    android: { ...old, reason: 'reclaimed for a waiting run' },
    'ios:fold': { ...old, reason: 'idle' },
    'ios:unknown': { ...old, reason: 'future-reason' },
  });
});
