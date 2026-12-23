import { apkSimDirectory } from '../apksim/state.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import assert from 'node:assert/strict';
import { lstatSync, realpathSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ambientContext } from '@stim-cli/core';
import { testContext } from './_context.ts';
import { runCli } from '../cli/define-op.ts';
import type { WorkspaceState } from '@stim-cli/core/state';
import { resolveBuild } from '../cache/build-cache.ts';
import { reviveDeps, reviveOp, reviveLines, runRevive, type ReviveDeps } from '../commands/revive.ts';
import { withDrainingCancellation } from '../engine/operation-state.ts';
import type { WorkspaceLaunchRecord } from '../stimd/metro/state.ts';
import type { ProjectRecord } from '../workspace/config.ts';

const CACHED = '/stim/build-cache/ios/f1-debug-sim-arm64/App.app';

const iosLaunch: WorkspaceLaunchRecord = {
  appId: 'com.example.app',
  deviceId: 'U1',
  metroPort: 8082,
  release: false,
  launchedAt: '2026-11-01T10:00:00.000Z',
  artifact: {
    configuration: 'Debug',
    fingerprint: 'f1',
    cacheKey: 'f1-debug-sim-arm64',
    cacheHit: false,
  },
};

const project: ProjectRecord = {
  metroPort: 8082,
  platforms: { ios: { deviceUdid: 'U1', deviceName: 'stim-app', owned: true } },
};

const idleState: WorkspaceState = {
  devServerStop: { reason: 'idle', at: '2026-11-01T10:30:00.000Z', idleMinutes: 15 },
};

const sim = (state: string) => ({ sim: { udid: 'U1', name: 'stim-app', state } }) as never;

function harness(overrides: Partial<ReviveDeps> = {}) {
  const calls: string[] = [];
  const runs: unknown[] = [];
  const deps: ReviveDeps = {
    findWorkspace: async () => '/project',
    getProject: () => project,
    readState: () => idleState,
    readLaunches: () => ({ ios: iosLaunch }),
    liveSupervisor: () => null,
    resolveIos: async () => sim('Shutdown'),
    resolveAndroid: async () => ({ notRunning: true }),
    appRunning: async () => true,
    resolveCachedApp: (_platform, key) => (key === 'f1-debug-sim-arm64' ? CACHED : null),
    startMetro: async () => {
      calls.push('metro');
      return { ok: true, port: 8082 };
    },
    run: async (platform, _root, request) => {
      calls.push(platform);
      runs.push(request);
      return { ok: true, deviceId: 'U1', deviceName: 'stim-app', launched: true };
    },
    detectProject: async () => ({ platforms: ['ios', 'android'], devServer: true }),
    resumeServices: async () => {
      calls.push('services');
      return [{ name: 'db', outcome: 'started', detail: 'my-db start' }];
    },
    ...overrides,
  };
  return { deps, calls, runs };
}

test('an idle-stopped workspace gets Metro, its simulator and the app it launched back, from the installed artifact', async () => {
  const { deps, calls, runs } = harness({
    readLaunches: () => ({
      ios: iosLaunch,
      'android:release': {
        ...iosLaunch,
        appId: 'com.example.release',
        avdName: 'stim-other',
        deviceId: 'emulator-5554',
        release: true,
        metroPort: null,
      },
    }),
  });
  const result = await runRevive({ root: '/project', note: () => {}, requestedDevice: 'U1', deps });
  assert(result.ok);
  expect(calls).toEqual(['metro', 'ios']);
  expect(runs).toEqual([
    {
      slot: 'default',
      configuration: 'Debug',
      recordedBuild: {
        appPath: CACHED,
        bundleId: 'com.example.app',
        builtAt: '',
        cache: { fingerprint: 'f1', key: 'f1-debug-sim-arm64', hit: 'local' },
      },
      installedApp: null,
      expectedDevice: 'U1',
    },
  ]);
  expect(result.facts.revived).toEqual({
    metro: { port: 8082, stoppedAt: '2026-11-01T10:30:00.000Z', reason: 'idle', restarted: true },
    devices: [
      {
        platform: 'ios',
        slot: 'default',
        deviceId: 'U1',
        deviceName: 'stim-app',
        rebooted: true,
        app: { bundleId: 'com.example.app', relaunched: true, launched: true },
      },
    ],
    services: [],
  });
  expect(reviveLines(result.facts, Date.parse('2026-11-02T00:32:00.000Z'))).toEqual([
    'Metro stopped idle 14h02m ago, restarted on port 8082.',
    'Simulator stim-app rebooted.',
    'com.example.app relaunched from cold on Simulator stim-app; in-app state is gone.',
  ]);
});

test('a revive that is the first use of a storage directory installs the app cached in it', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-test-')));
  const storage = join(scratch, 'disk', 'stim-storage');
  const cached = join(storage, 'build-cache', 'ios', 'f1-debug-sim-arm64', 'App.app');
  mkdirSync(cached, { recursive: true });
  writeFileSync(join(cached, 'App'), 'fixture');
  writeFileSync(join(storage, 'stim-storage.json'), '{}');
  writeFileSync(join(scratch, 'config.json'), JSON.stringify({ storage: { dir: join(scratch, 'disk') } }));
  vi.stubEnv('STIM_HOME', scratch);
  vi.stubEnv('STIM_BUILD_CACHE', undefined);
  try {
    const { resolveCachedApp } = reviveDeps(testContext({ home: scratch }));
    const { deps, runs } = harness({ resolveCachedApp });
    const result = await runRevive({ root: '/project', note: () => {}, requestedDevice: 'U1', deps });
    expect(result).toMatchObject({ ok: true });
    expect(runs).toMatchObject([{ recordedBuild: { appPath: cached } }]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a later build does not change what revive installs, and an evicted cache entry refuses', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'stim-test-'));
  try {
    mkdirSync(join(cache, 'ios', 'f1-debug-sim-arm64', 'App.app'), { recursive: true });
    mkdirSync(join(cache, 'ios', 'f2-debug-sim-arm64', 'App.app'), { recursive: true });
    const fromCache = (_platform: string, key: string) => resolveBuild('ios', key, cache);
    const recorded = harness({ resolveCachedApp: fromCache });
    const revived = await runRevive({ root: '/project', note: () => {}, deps: recorded.deps });
    assert(revived.ok);
    expect(recorded.runs).toMatchObject([
      { recordedBuild: { appPath: join(cache, 'ios', 'f1-debug-sim-arm64', 'App.app') } },
    ]);

    rmSync(join(cache, 'ios', 'f1-debug-sim-arm64'), { recursive: true });
    const evicted = harness({ resolveCachedApp: fromCache });
    const refused = await runRevive({ root: '/project', note: () => {}, deps: evicted.deps });
    assert(!refused.ok);
    expect(refused.error.code).toBe('STIM_NO_RECORDED_BUILD');
    expect(evicted.calls).toEqual([]);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test.each<[string, Partial<ReviveDeps>]>([
  ['was never started', { readState: () => ({}) }],
  [
    'was stopped on purpose',
    {
      readState: () => ({
        devServerStop: { reason: 'requested', at: '2026-11-01T10:30:00.000Z', by: 'stim stop', byPid: 7 },
      }),
    },
  ],
  ['was stopped idle, then stim stop released its port', { getProject: () => ({ ...project, metroPort: null }) }],
])('a workspace whose Metro %s refuses with STIM_NO_METRO and starts nothing', async (_name, overrides) => {
  const { deps, calls } = harness(overrides);
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(!result.ok);
  expect(result.error.code).toBe('STIM_NO_METRO');
  expect(calls).toEqual([]);
});

const serviceRecord = (state: 'running' | 'stopped', stoppedBy?: 'idle' | 'command') => ({
  kind: 'commands',
  cwd: '/project',
  env: {},
  ports: { db: 8900 },
  start: ['my-db', 'start'],
  stop: ['my-db', 'stop'],
  state,
  ...(stoppedBy ? { stoppedBy } : {}),
  at: '2026-11-01T10:31:00.000Z',
});

test.each<[string, WorkspaceState, string[]]>([
  [
    'the idle pass stopped one',
    { ...idleState, services: { db: serviceRecord('stopped', 'idle') } },
    ['services', 'metro', 'ios'],
  ],
  [
    'stim services stop stopped it',
    { ...idleState, services: { db: serviceRecord('stopped', 'command') } },
    ['metro', 'ios'],
  ],
  ['it still runs', { ...idleState, services: { db: serviceRecord('running') } }, ['metro', 'ios']],
  ['only a service was stopped idle', { services: { db: serviceRecord('stopped', 'idle') } }, ['services']],
])('revive starts services again, before Metro, only when %s', async (_name, state, expected) => {
  const { deps, calls } = harness({ readState: () => state });
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(result.ok);
  expect(calls).toEqual(expected);
  expect(result.facts.revived.services).toEqual(expected[0] === 'services' ? ['db'] : []);
});

test('a service that does not start again refuses with STIM_SERVICE_FAILED, naming it, before Metro starts', async () => {
  const { deps, calls } = harness({
    readState: () => ({ ...idleState, services: { db: serviceRecord('stopped', 'idle') } }),
    resumeServices: async () => [
      { name: 'db', outcome: 'failed', detail: 'start command my-db start exited with status 1' },
    ],
  });
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(!result.ok);
  expect(result.error).toMatchObject({ code: 'STIM_SERVICE_FAILED' });
  expect(result.error.message).toContain('db');
  expect(result.error.message).toContain('my-db start exited with status 1');
  expect(calls).toEqual([]);
});

test.each<[string, Partial<ReviveDeps>, string | null]>([
  [
    'the slot now records another simulator',
    { getProject: () => ({ ...project, platforms: { ios: { deviceUdid: 'U2', owned: true } } }) },
    null,
  ],
  ['the simulator was deleted', { resolveIos: async () => ({ missing: true }) }, null],
  [
    'the emulator is no longer Stim-owned',
    {
      getProject: () => ({ ...project, platforms: { android: { avdName: 'stim-app', owned: true } } }),
      readLaunches: () => ({ android: { ...iosLaunch, deviceId: 'emulator-5554', avdName: 'stim-app' } }),
      resolveAndroid: async () => ({ notOwned: true }),
    },
    null,
  ],
  [
    'the slot adopted another emulator since the launch',
    {
      getProject: () => ({ ...project, platforms: { android: { avdName: 'stim-parked', owned: true } } }),
      readLaunches: () => ({ android: { ...iosLaunch, deviceId: 'emulator-5554', avdName: 'stim-app' } }),
    },
    null,
  ],
  ['agent-device asks for a device the workspace did not launch on', {}, 'OTHER-SIM'],
])('refuses with STIM_DEVICE_LOST before starting anything when %s', async (_name, overrides, requestedDevice) => {
  const { deps, calls } = harness(overrides);
  const result = await runRevive({ root: '/project', note: () => {}, requestedDevice, deps });
  assert(!result.ok);
  expect(result.error.code).toBe('STIM_DEVICE_LOST');
  expect(calls).toEqual([]);
});

test('an unrecorded requested device names the phone run commands for that device', async () => {
  const { deps } = harness();
  const result = await runRevive({ root: '/project', note: () => {}, requestedDevice: 'OTHER-SIM', deps });
  assert(!result.ok);
  expect(result.error.remedy).toContain("stim ios --device 'OTHER-SIM'");
  expect(result.error.remedy).toContain("stim android --device 'OTHER-SIM'");
});

test.each<[string, string, Partial<ReviveDeps>, string]>([
  [
    'an emulator launch an older Stim recorded without its AVD name',
    'stim-avd',
    { readLaunches: () => ({ android: { ...iosLaunch, deviceId: 'emulator-5554', artifact: undefined } }) },
    '`stim android`',
  ],
  [
    'no launch recorded on its slot',
    'stim-avd',
    { getProject: () => ({ ...project, deviceSlots: { tablet: { android: { avdName: 'stim-avd', owned: true } } } }) },
    '`stim android --slot tablet`',
  ],
])(
  "run as agent-device's boot hook for its own device with %s, revive refuses with that slot's command",
  async (_name, requestedDevice, overrides, command) => {
    const { deps, calls } = harness({
      getProject: () => ({
        ...project,
        platforms: { ...project.platforms, android: { avdName: 'stim-avd', owned: true } },
      }),
      ...overrides,
    });
    const result = await runRevive({ root: '/project', note: () => {}, requestedDevice, deps });
    assert(!result.ok);
    expect(result.error.code).toBe('STIM_NO_RECORDED_BUILD');
    expect(result.error.remedy).toContain(command);
    expect(calls).toEqual([]);
  },
);

test.each<[string, string, Partial<ReviveDeps>, string]>([
  ['the simulator UDID', 'U1', { resolveAndroid: async () => ({ missing: true }) }, 'ios'],
  ["the stopped emulator's AVD name", 'stim-avd', { resolveIos: async () => ({ missing: true }) }, 'android'],
])(
  "run as agent-device's boot hook for %s, revive restores only that launch",
  async (_name, requestedDevice, overrides, revived) => {
    const { deps, calls } = harness({
      getProject: () => ({
        ...project,
        platforms: { ...project.platforms, android: { avdName: 'stim-avd', owned: true } },
      }),
      readLaunches: () => ({
        ios: iosLaunch,
        android: { ...iosLaunch, deviceId: 'emulator-5554', avdName: 'stim-avd' },
      }),
      ...overrides,
    });
    const result = await runRevive({ root: '/project', note: () => {}, requestedDevice, deps });
    assert(result.ok);
    expect(calls).toEqual(['metro', revived]);
  },
);

test.each<[string, Partial<ReviveDeps>, string]>([
  ['the cache entry the launch installed is gone', { resolveCachedApp: () => null }, 'stim ios --slot tablet'],
  [
    'the launch installed an app that was never cached',
    {
      readLaunches: () => ({
        'ios:tablet': { ...iosLaunch, artifact: { ...iosLaunch.artifact!, fingerprint: null, cacheKey: null } },
      }),
    },
    'stim ios --slot tablet',
  ],
  [
    'the launch records no installed app',
    { readLaunches: () => ({ 'ios:tablet': { ...iosLaunch, artifact: undefined } }) },
    'stim ios --slot tablet',
  ],
  [
    'an older Stim recorded the emulator launch without its AVD or app',
    { readLaunches: () => ({ 'android:tablet': { ...iosLaunch, deviceId: 'emulator-5554', artifact: undefined } }) },
    'stim android --slot tablet',
  ],
])('refuses with STIM_NO_RECORDED_BUILD naming the platform command when %s', async (_name, overrides, command) => {
  const { deps, calls } = harness({
    readLaunches: () => ({ 'ios:tablet': iosLaunch }),
    getProject: () => ({ ...project, deviceSlots: { tablet: project.platforms! } }),
    ...overrides,
  });
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(!result.ok);
  expect(result.error.code).toBe('STIM_NO_RECORDED_BUILD');
  expect(result.error.remedy).toContain(`\`${command}\``);
  expect(calls).toEqual([]);
});

const exactLaunch: WorkspaceLaunchRecord = {
  appId: 'com.example.exact',
  deviceId: 'U1',
  metroPort: null,
  release: false,
  runtime: 'process',
  launchedAt: '2026-11-01T10:00:00.000Z',
  artifact: { configuration: 'Debug', fingerprint: null, cacheKey: null, cacheHit: false },
};

const exactDeps: Partial<ReviveDeps> = {
  getProject: () => ({ ...project, metroPort: null }),
  readState: () => ({ deviceIdleShutdowns: { ios: { at: '2026-11-01T10:30:00.000Z', idleMinutes: 15 } } }),
  readLaunches: () => ({ ios: exactLaunch }),
  detectProject: async () => ({ platforms: ['ios'], devServer: false }),
};

test.each<[string, string | null]>([
  ['run by hand', null],
  ["run as agent-device's boot hook", 'U1'],
])(
  'a native-process launch whose simulator was shut down comes back from its installed app without Metro, %s',
  async (_name, requestedDevice) => {
    const { deps, calls, runs } = harness(exactDeps);
    const result = await runRevive({ root: '/project', note: () => {}, requestedDevice, deps });
    assert(result.ok);
    expect(calls).toEqual(['ios']);
    expect(runs).toEqual([
      {
        slot: 'default',
        configuration: 'Debug',
        recordedBuild: null,
        installedApp: { appId: 'com.example.exact', kind: 'process' },
        expectedDevice: 'U1',
      },
    ]);
    expect(result.facts.revived.metro).toEqual({ port: null, stoppedAt: null, reason: null, restarted: false });
    expect(reviveLines(result.facts, 0)).toEqual([
      'Simulator stim-app rebooted.',
      'com.example.exact relaunched from cold on Simulator stim-app; in-app state is gone.',
    ]);
  },
);

test.each([
  ['ios', 'embedded-js', 'U1'],
  ['android', 'embedded-js', 'stim-avd'],
  ['android', 'process', 'stim-avd'],
] as const)(
  '%s %s revive restores the installed app without starting an idle Metro',
  async (platform, kind, device) => {
    const { deps, calls, runs } = harness({
      getProject: () => ({
        ...project,
        platforms: { ...project.platforms, android: { avdName: 'stim-avd', owned: true } },
      }),
      readLaunches: () => ({
        [platform]: {
          ...iosLaunch,
          ...(platform === 'android' ? { avdName: device, deviceId: 'emulator-5554' } : {}),
          metroPort: null,
          release: kind === 'embedded-js',
          ...(kind === 'process' ? { runtime: 'process' as const } : {}),
          artifact: undefined,
        },
      }),
      resolveCachedApp: () => {
        throw new Error('installed-only revive checked the cache');
      },
    });
    const result = await runRevive({ root: '/project', note: () => {}, requestedDevice: device, deps });
    assert(result.ok);
    expect(calls).toEqual([platform]);
    expect(runs).toMatchObject([
      {
        recordedBuild: null,
        installedApp: { appId: iosLaunch.appId, kind },
        expectedDevice: device,
      },
    ]);
    expect(result.facts.revived.metro).toMatchObject({ port: null, restarted: false });
  },
);

test.each([
  [
    'ios',
    { launchArguments: ['-DevServerURL', 'http://localhost:8082'], devServer: { port: 8082, path: '/client.js' } },
    'U1',
  ],
  [
    'android',
    { launchExtras: { DevServerURL: 'http://localhost:8082' }, devServer: { port: 8082, path: '/client.js' } },
    'stim-avd',
  ],
] satisfies [
  'ios' | 'android',
  { launchArguments?: string[]; launchExtras?: Record<string, string>; devServer?: { port: number; path: string } },
  string,
][])(
  '%s revive relaunches a process launch with the launch data its record holds',
  async (platform, launch, device) => {
    const { deps, runs } = harness({
      getProject: () => ({
        ...project,
        platforms: { ...project.platforms, android: { avdName: 'stim-avd', owned: true } },
      }),
      readLaunches: () => ({
        [platform]: {
          ...exactLaunch,
          ...(platform === 'android' ? { avdName: device, deviceId: 'emulator-5554' } : {}),
          ...launch,
        },
      }),
    });
    const result = await runRevive({ root: '/project', note: () => {}, requestedDevice: device, deps });
    assert(result.ok);
    expect(runs).toMatchObject([{ installedApp: { appId: exactLaunch.appId, kind: 'process', ...launch } }]);
  },
);

test('a native-process app still running on its booted simulator is left as is', async () => {
  const { deps, calls } = harness({ ...exactDeps, resolveIos: async () => sim('Booted') });
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(result.ok);
  expect(calls).toEqual([]);
  expect(reviveLines(result.facts, 0)).toEqual([
    'com.example.exact is running on Simulator stim-app; left as is.',
    'Nothing to revive.',
  ]);
});

test.each<[string, Partial<ReviveDeps>, string]>([
  [
    'an app without Metro was stopped, which clears its launches',
    { ...exactDeps, readLaunches: () => ({}) },
    'STIM_NO_METRO',
  ],
  ['an app without Metro was never registered', { ...exactDeps, getProject: () => null }, 'STIM_NO_PROJECT'],
])('when %s, the refusal names stim ios, never stim start', async (_name, overrides, code) => {
  const { deps, calls } = harness(overrides);
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(!result.ok);
  expect(result.error.code).toBe(code);
  expect(result.error.remedy).toContain('`stim ios`');
  expect(result.error.remedy).not.toContain('stim start');
  expect(calls).toEqual([]);
});

test('a slot placed on a hosting Mac is left to its host', async () => {
  const { deps, calls } = harness({
    readState: () => ({ ...idleState, ios: { host: { machine: 'studio' } } }),
    resolveIos: async () => ({ missing: true }),
  });
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(result.ok);
  expect(calls).toEqual(['metro']);
  expect(result.facts.revived.devices).toEqual([]);
});

test('with Metro running, revive boots a shut-down device and leaves a running app alone', async () => {
  const live = { pid: 1, port: 8082, mode: 'expo', startedAt: null };
  const shutDown = harness({ liveSupervisor: () => live, readState: () => ({}) });
  const rebooted = await runRevive({ root: '/project', note: () => {}, deps: shutDown.deps });
  assert(rebooted.ok);
  expect(shutDown.calls).toEqual(['ios']);
  expect(rebooted.facts.revived.metro).toEqual({ port: 8082, stoppedAt: null, reason: null, restarted: false });

  const running = harness({ liveSupervisor: () => live, resolveIos: async () => sim('Booted') });
  const untouched = await runRevive({ root: '/project', note: () => {}, deps: running.deps });
  assert(untouched.ok);
  expect(running.calls).toEqual([]);
  expect(untouched.facts.revived.devices[0]).toMatchObject({ rebooted: false, app: { relaunched: false } });
  expect(reviveLines(untouched.facts, 0).at(-1)).toBe('Nothing to revive.');
});

describe('the command output', () => {
  let home: string;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-test-'));
    process.env.STIM_HOME = home;
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void out.push(String(line)));
    vi.spyOn(console, 'error').mockImplementation((line) => void err.push(String(line)));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  async function revive(args: string[], overrides: Partial<ReviveDeps>) {
    const { deps } = harness({ findWorkspace: async () => join(home, 'app'), ...overrides });
    await runCli(reviveOp(deps), args, { version: '0.0.0' });
  }

  test.each<[string, Partial<ReviveDeps>, number | undefined]>([
    ['the revived facts', {}, undefined],
    ['the refusal', { readState: () => ({}) }, 1],
  ])(
    '--json prints exactly one parseable line with %s, and the human lines on stderr',
    async (_name, overrides, code) => {
      await revive(['--json'], overrides);
      expect(out).toHaveLength(1);
      expect(JSON.parse(out[0]!)).toHaveProperty(code ? 'code' : 'revived');
      expect(err.length).toBeGreaterThan(0);
      expect(process.exitCode).toBe(code);
    },
  );

  test.each([
    ['', 'STIM_CANCELLED'],
    ['with unverified child cleanup', 'STIM_CLAIM_UNAVAILABLE'],
  ] as const)('Ctrl-C while a service starts again %s exits 130 with one %s payload', async (cleanup, code) => {
    await revive(['--json'], {
      readState: () => ({ ...idleState, services: { db: serviceRecord('stopped', 'idle') } }),
      resumeServices: () => {
        const context = ambientContext();
        return withDrainingCancellation(context, context?.signal, async () => {
          process.emit('SIGINT');
          if (cleanup)
            throw Object.assign(new Error('child cleanup cannot be verified'), {
              code: 'STIM_CLAIM_UNAVAILABLE',
              reportCleanup: true,
            });
          context?.signal.throwIfAborted();
          return [];
        });
      },
    });
    expect(process.exitCode).toBe(130);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0] ?? '')).toMatchObject({ code });
  });

  test('plain output leaves stdout empty', async () => {
    await revive([], {});
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('in-app state is gone');
  });
});

test('an idle-stopped Metro restarts without devices after the older launch is cleared', async () => {
  const { deps, calls } = harness({ readLaunches: () => ({}) });
  const result = await runRevive({ root: '/project', note: () => {}, deps });
  assert(result.ok);
  expect(calls).toEqual(['metro']);
  expect(result.facts.revived.devices).toEqual([]);
  expect(result.facts.revived.metro?.restarted).toBe(true);
});

test('APKSim revive requires the original installed package and never depends on a build cache hit', async ({
  onTestFinished,
}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'apk-revive-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const name = 'stim-012345abcdef';
  const directory = apkSimDirectory(name);
  const appId = 'dev.example';
  const deviceId = 'apksim:' + name;
  const folder = join(directory, 'data', 'app', appId + '-installed');
  mkdirSync(folder, { recursive: true });
  recordCreatedDevice('apksim', directory);
  const { deps, calls, runs } = harness({
    getProject: () => ({
      metroPort: 8082,
      apksim: { owned: true, name, directory, inode: lstatSync(directory).ino, appId },
    }),
    readLaunches: () => ({ android: { ...iosLaunch, deviceId, appId, artifact: undefined } }),
  });
  const revive = () => runRevive({ root: home, note: () => {}, deps });
  await expect(revive()).resolves.toMatchObject({ ok: false, error: { code: 'STIM_DEVICE_LOST' } });
  expect(calls).toEqual([]);
  const appPath = join(folder, 'base.apk');
  writeFileSync(appPath, 'apk');
  await expect(revive()).resolves.toMatchObject({ ok: true });
  expect(calls).toEqual(['metro', 'android']);
  expect(runs).toMatchObject([{ expectedDevice: deviceId, recordedBuild: { appPath, bundleId: appId } }]);
});
