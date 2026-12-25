import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';
import * as helperState from '@stim-cli/core/state';
import { isRpcEvent } from '@stim-cli/core/receive-protocol';
import { writeHostedNative } from '../workspace/placement-state.ts';
import type { ApkSimRecord, HostedIosPlacement, HostedAndroidPlacement } from '@stim-cli/core/state';
import * as hostedClient from '../device-host/hosted-client.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';
import { writeWorkspaceLaunchAsync } from '../stimd/metro/state.ts';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { availableParallelism, loadavg, tmpdir } from 'os';
import { dirname, join } from 'path';
import { daemonSnapshotFile } from '@stim-cli/core/state';
import { createServer } from 'http';
import { type ExecOptions, getExecutor, setExecutor, resetExecutor } from '../exec.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { admissionLimits, saveConfig, loadConfig, type ProjectRecord } from '../workspace/config.ts';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert';
import { EventEmitter, once } from 'node:events';
import { captureProcessToken } from '../process-identity.ts';
import { makeConfig } from './_factories.ts';
import { holdDaemonClaim, serveStimdSocket } from './_stimd-socket.ts';
import service from '../commands/service.ts';
import statusOp, { readVolumes, runStatusWatch } from '../commands/status.ts';
import { runCli } from '../cli/define-op.ts';
import type { NdjsonRecord } from '../ndjson.ts';
import {
  ensureWorkspaceStorage,
  workspaceLogsDir,
  workspaceAgentDeviceDir,
  workspaceStateFile,
} from '../workspace/paths.ts';
import { deviceLeasePath, deviceLocksDir } from '../engine/device-lease.ts';
import { findProjectRoot } from '../workspace/project.ts';
import { recordEasSessionClaim } from '../engine/eas-session-ledger.ts';
import { startBuildProgress } from '../engine/build-progress.ts';
import { recordRunStats } from '../engine/stats.ts';
import { releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { quotedPath } from '@stim-cli/core';
import { listAllIosSimsAsync, type IosSimRecord } from '../devices/ios.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';

const writeHostedIos = (root: string, slot: string, host: HostedIosPlacement | null): void =>
  writeHostedNative(root, slot, host, 'ios');
const writeHostedAndroid = (root: string, slot: string, host: HostedAndroidPlacement | null): void =>
  writeHostedNative(root, slot, host, 'android');

let tmpHome: string;
const realExecutor = getExecutor();

const initialCwd = process.cwd();

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'stim-test-'));
  process.env.STIM_HOME = tmpHome;
  for (const udid of ['PARKED-1', 'UDID-ABC', 'UDID-DEF', 'UDID-GONE', 'stim-parked']) recordCreatedDevice('ios', udid);
  for (const name of ['stim-agent-1', 'stim-app', 'stim-projA']) recordCreatedDevice('android', name);
  const cwd = join(tmpHome, 'cwd-project');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), '{}');
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);

  const listJson = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
        {
          udid: 'UDID-ABC',
          name: 'stim-projA',
          state: 'Shutdown',
          isAvailable: true,
          deviceTypeIdentifier: 'iphone-17',
        },
      ],
    },
  });
  setExecutor({
    runFile(_file, args = []) {
      const cmd = args.join(' ');
      if (cmd.includes('simctl list devices --json')) return listJson;
      return '';
    },
    async runFileAsync(_file, args = []) {
      if (args.join(' ').includes('simctl list devices --json')) return listJson;
      return '';
    },
    runFileQuiet: () => null,
    spawn() {
      throw new Error('spawn should not be called from status');
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(initialCwd);
  resetExecutor();
  rmSync(tmpHome, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

async function runStatus(platform: NodeJS.Platform = 'darwin', args: string[] = []) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg) => logs.push(msg);
  try {
    await runCli(statusOp, args, { version: '9.9.9' });
  } finally {
    console.log = originalLog;
  }
  return logs;
}

test('status tags owned devices and leaves unowned devices untagged', async () => {
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        '/proj/a': {
          label: 'agent-1',
          metroPort: 8083,
          platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } },
        },
        '/proj/b': {
          label: 'agent-2',
          metroPort: 8084,
          platforms: { android: { avdName: 'Pixel_6_API_34', consolePort: 5556 } },
        },
      },
    }),
  );

  const logs = await runStatus();

  const iosLine = logs.find((l) => /ios:/.test(l));
  expect(iosLine).toBeTruthy();
  expect(iosLine).toMatch(/\(owned\)/);

  const androidLine = logs.find((l) => /android:/.test(l));
  expect(androidLine).toBeTruthy();
  expect(androidLine).not.toMatch(/\(owned\)/);
});

test('status says nothing extra for a project that has only a Metro port', async () => {
  const project = join(tmpHome, 'proj-a');
  mkdirSync(project);
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        [project]: {
          label: 'agent-1',
          metroPort: 8083,
          platforms: {},
        },
      },
    }),
  );

  const logs = await runStatus();

  expect(logs.some((l) => /!/.test(l))).toBe(false);
});

test('status --json marks the workspace it runs in as current, and --current shows only that workspace', async () => {
  const here = realpathSync(process.cwd());
  writeFileSync(join(here, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.80.0' } }));
  const other = join(tmpHome, 'proj-other');
  mkdirSync(other);
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        [other]: { label: 'other', metroPort: 8084, platforms: {} },
        [here]: { label: 'here', metroPort: 8083, platforms: {} },
      },
    }),
  );

  const all = await runStatusJson();
  expect(all.environments.map((env: { path: string; current?: true }) => [env.path, env.current])).toEqual([
    [other, undefined],
    [here, true],
  ]);

  const [line] = await runStatus('darwin', ['--json', '--current']);
  assert(line);
  const narrowed = JSON.parse(line);
  expect(narrowed.environments.map((env: { path: string }) => env.path)).toEqual([here]);
  expect(narrowed).not.toHaveProperty('archived');
  expect(narrowed.capacity.liveCount).toBe(all.capacity.liveCount);

  const text = (await runStatus('darwin', ['--current'])).join('\n');
  expect(text).toContain(`(${here})`);
  expect(text).not.toContain(`(${other})`);
});

test('status --current refuses with STIM_NO_PROJECT in an app no workspace is registered for', async () => {
  writeFileSync(join(process.cwd(), 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.80.0' } }));
  const other = join(tmpHome, 'proj-other');
  mkdirSync(other);
  saveConfig(makeConfig({ version: 2, projects: { [other]: { label: 'other', metroPort: 8084, platforms: {} } } }));
  const errors: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((msg) => void errors.push(String(msg)));

  const logs = await runStatus('darwin', ['--json', '--current']);

  expect(logs.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ code: 'STIM_NO_PROJECT', remedy: expect.stringContaining('drop --current') }),
  ]);
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
});

test('each workspace says its stage and how long it has been in it, and the idle stage names stim revive only after an idle stop', async () => {
  const project = join(tmpHome, 'proj-idle');
  const revivable = join(tmpHome, 'proj-revivable');
  const dormant = join(tmpHome, 'proj-dormant');
  const stopped = join(tmpHome, 'proj-stopped');
  for (const dir of [project, revivable, dormant, stopped]) mkdirSync(dir);
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        [project]: { label: 'idle', metroPort: 8083, platforms: {} },
        [revivable]: { label: 'revivable', metroPort: 8086, platforms: {} },
        [dormant]: { label: 'dormant', metroPort: 8084, platforms: {} },
        [stopped]: { label: 'stopped', metroPort: 8085, platforms: {} },
      },
    }),
  );
  const idleStage = {
    at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    idleMinutes: 15,
    freedBytes: 1024,
  };
  writeWorkspaceState(project, { idleStage: { ...idleStage, freedPartial: true } });
  writeWorkspaceState(revivable, { idleStage, devServerStop: { reason: 'idle', at: idleStage.at, idleMinutes: 15 } });
  writeWorkspaceState(dormant, {
    dormantStage: {
      at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      dormantDays: 3,
      deletedDevices: [],
      archived: false,
    },
  });

  const lines = await runStatus();
  const text = lines.join('\n');
  const stages = lines.filter((line) => line.includes('stage: idle'));
  expect(stages).toHaveLength(2);
  expect(stages.filter((line) => line.includes('freed at least 1K'))).toHaveLength(1);
  expect(
    stages.filter((line) => /stage: idle for 2h\b.*`stim ios` or `stim android` resumes it/.test(line)),
  ).toHaveLength(1);
  expect(stages.filter((line) => line.includes('`stim revive` resumes it'))).toHaveLength(1);
  expect(text).toMatch(/stage: dormant for 72h\b/);
  expect(text).toContain('stage: stopped');
  expect(text).not.toContain('[idle]');
});

test.each([
  ['expo', { 'package.json': { dependencies: { expo: '*' } }, 'app.json': { expo: { name: 'app' } } }, 'app: ? (expo)'],
  [
    'exact',
    { 'package.json': { name: 'shop' }, 'app.json': { app: { id: 'com.example.shop' } }, 'exact.mjs': '' },
    'project: Exact (plugin @stim-cli/plugin-exact)',
  ],
])('status detects the %s framework of an app registered only through a named port', async (kind, files, line) => {
  const app = join(tmpHome, `${kind}-app`);
  mkdirSync(app);
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(app, name), typeof body === 'string' ? body : JSON.stringify(body));
  installKnownPlugin('exact');
  saveConfig({
    ...makeConfig({ version: 2, projects: { [app]: { metroPort: null, platforms: {}, ports: { web: 8900 } } } }),
    plugins: ['exact'],
  });

  const logs = await runStatus();

  expect(logs).toContainEqual(expect.stringContaining(line));
});

const GODOT_ANDROID = { android: { build: { debug: ['godot', '{output}'], output: 'apk' } } };

test.each([
  ['no build', 1, {}, null],
  ['an iOS module', 2, { module: 'plugin.mjs', targets: { ios: {} } }, 'com.example.game'],
  ['an iOS module and an Android build', 2, { module: 'plugin.mjs', targets: { ios: {}, ...GODOT_ANDROID } }, null],
])(
  'status names the project type of a plugin that declares %s for a registered folder',
  async (_, kind, declared, bundleId) => {
    const game = join(tmpHome, 'game');
    const plugin = join(tmpHome, 'stim-plugin-godot');
    const sentinel = join(tmpHome, 'module-imported');
    mkdirSync(game);
    mkdirSync(plugin);
    writeFileSync(join(game, 'project.godot'), '');
    writeFileSync(
      join(plugin, 'plugin.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'imported');\n`,
    );
    writeFileSync(
      join(plugin, 'package.json'),
      JSON.stringify({
        name: 'stim-plugin-godot',
        stimPlugin: {
          kinds: { project: kind },
          project: { id: 'godot', name: 'Godot', markers: ['project.godot'], ...declared },
        },
      }),
    );
    saveConfig({
      ...makeConfig({
        version: 2,
        projects: { [game]: { metroPort: null, platforms: {}, ...(bundleId && { bundleId }) } },
      }),
      plugins: [plugin],
    });

    const logs = await runStatus();
    const [json] = await runStatus('darwin', ['--json']);

    expect(JSON.parse(json ?? '').environments).toHaveLength(1);

    const line = logs
      .flatMap((each) => each.split('\n'))
      .find((each) => each.includes('project: Godot (plugin stim-plugin-godot)'));
    expect(line?.trim()).toBe(`project: Godot (plugin stim-plugin-godot)${bundleId ? `, app: ${bundleId}` : ''}`);
    expect(logs.join('\n')).not.toContain('(bare)');
    expect(existsSync(sentinel)).toBe(false);
  },
);

test.each([
  ['different package names', 'stim-plugin-recognize', 'stim-plugin-godot'],
  ['the same package name', 'stim-plugin-same', 'stim-plugin-same'],
])(
  'status names a recognition-only plugin with %s that matches the folder before an iOS plugin',
  async (_, recognizePackage, iosPackage) => {
    const game = join(tmpHome, 'game');
    const sentinel = join(tmpHome, 'module-imported');
    mkdirSync(game);
    writeFileSync(join(game, 'project.godot'), '');
    const plugins = [
      ['recognize', recognizePackage, 1, { id: 'recognize', name: 'Recognize' }],
      ['ios', iosPackage, 2, { id: 'godot', name: 'Godot', module: 'plugin.mjs', targets: { ios: {} } }],
    ] as const;
    for (const [dir, name, kind, project] of plugins) {
      mkdirSync(join(tmpHome, dir));
      writeFileSync(
        join(tmpHome, dir, 'plugin.mjs'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'imported');\n`,
      );
      writeFileSync(
        join(tmpHome, dir, 'package.json'),
        JSON.stringify({
          name,
          stimPlugin: { kinds: { project: kind }, project: { markers: ['project.godot'], ...project } },
        }),
      );
    }
    saveConfig({
      ...makeConfig({ version: 2, projects: { [game]: { metroPort: null, platforms: {} } } }),
      plugins: plugins.map(([dir]) => join(tmpHome, dir)),
    });

    const logs = await runStatus();

    expect(logs).toContainEqual(expect.stringContaining(`project: Recognize (plugin ${recognizePackage})`));
    expect(logs.join('\n')).not.toContain('Godot');
    expect(existsSync(sentinel)).toBe(false);
  },
);

test.each([
  [
    'a React Native folder that also holds the markers of an iOS and Android plugin',
    { 'package.json': JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }) },
    2,
    { module: 'plugin.mjs', targets: { ios: {}, ...GODOT_ANDROID } },
    'app: ? (bare)',
  ],
])('status shows the app line for %s', async (_, files, kind, declared, line) => {
  const app = join(tmpHome, 'app');
  const plugin = join(tmpHome, 'stim-plugin-godot');
  mkdirSync(app);
  mkdirSync(plugin);
  for (const [name, body] of Object.entries({ ...files, 'project.godot': '' })) writeFileSync(join(app, name), body);
  writeFileSync(join(plugin, 'plugin.mjs'), '');
  writeFileSync(
    join(plugin, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-godot',
      stimPlugin: {
        kinds: { project: kind },
        project: { id: 'godot', name: 'Godot', markers: ['project.godot'], ...declared },
      },
    }),
  );
  saveConfig({
    ...makeConfig({ version: 2, projects: { [app]: { metroPort: null, platforms: {} } } }),
    plugins: [plugin],
  });

  const logs = await runStatus();

  expect(logs).toContainEqual(expect.stringContaining(line));
  expect(logs.join('\n')).not.toContain('(plugin ');
});

test('status reports simctl as unreadable instead of warning that every sim is gone', async () => {
  setExecutor({
    runFile(_file, args = []) {
      const cmd = args.join(' ');
      if (cmd.includes('simctl list devices --json')) throw new Error('xcrun: simctl not found');
      return '';
    },
    async runFileAsync(_file, args = []) {
      if (args.join(' ').includes('simctl list devices --json')) throw new Error('xcrun: simctl not found');
      return '';
    },
    runFileQuiet: () => null,
    spawn() {
      throw new Error('spawn should not be called from status');
    },
  });
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        '/proj/a': { label: 'agent-1', platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } } },
        '/proj/b': { label: 'agent-2', platforms: { ios: { deviceUdid: 'UDID-DEF', owned: true } } },
      },
    }),
  );

  const logs = await runStatus();

  expect(logs.some((l) => /no longer exists/.test(l))).toBe(false);
  const simctlLine = logs.find((l) => /simctl could not be read/.test(l));
  expect(simctlLine).toBeTruthy();
  expect(simctlLine).toMatch(/simctl not found/);
  expect(logs.some((l) => /ios:.*unknown/.test(l))).toBeTruthy();
});

test('status off macOS never runs simctl and reports no simctl problem', async () => {
  const simctlCalls: string[] = [];
  const record = (args: string[] = []) => {
    if (args.includes('simctl')) simctlCalls.push(args.join(' '));
  };
  setExecutor({
    runFile(_file, args = []) {
      record(args);
      return '';
    },
    async runFileAsync(_file, args = []) {
      record(args);
      return '';
    },
    runFileQuiet: (_file, args = []) => {
      record(args);
      return null;
    },
    spawn(_file, args = []) {
      record(args);
      throw new Error('spawn should not be called from status');
    },
  });
  saveConfig(makeConfig({ version: 2, projects: { '/proj/a': { label: 'agent-1', platforms: {} } } }));

  const logs = await runStatus('linux');
  const json = await runStatusJson('linux');

  expect(simctlCalls).toEqual([]);
  expect(logs.some((l) => /simctl could not be read/.test(l))).toBe(false);
  expect(json.simctlAvailable).toBe(true);
});

test('plain status shows the load and a set cap even with no projects registered', async () => {
  saveConfig(makeConfig({ concurrency: { maxBuilds: 2 } }));
  const logs = await runStatus();
  expect(logs.some((l) => /No projects registered/.test(l))).toBe(true);
  expect(logs.some((l) => /load [\d.]+\/core \(busy at 2\)/.test(l))).toBe(true);
  expect(logs.some((l) => /builds 0\/2 \(concurrency\.maxBuilds\)/.test(l))).toBe(true);
});

test.skipIf(process.platform !== 'darwin')(
  'device slot usage is unknown when simctl fails, and counts no simulators when simctl is absent, as admission does',
  async () => {
    const usageWhen = async (failure: Error) => {
      setExecutor({
        runFile: () => '',
        async runFileAsync(_file, args = []) {
          if (args.join(' ').includes('simctl list devices --json')) throw failure;
          return '';
        },
        runFileQuiet: () => null,
        spawn() {
          throw new Error('spawn should not be called from status');
        },
      });
      return (await runStatusJson()).capacity.devices;
    };
    saveConfig(makeConfig({ concurrency: { maxDevices: 2 } }));

    expect(await usageWhen(new Error('simctl timed out'))).toMatchObject({
      max: 2,
      inUse: null,
      unknown: expect.stringContaining('simctl timed out'),
    });
    expect(await usageWhen(Object.assign(new Error('spawn xcrun ENOENT'), { code: 'ENOENT' }))).toEqual({
      max: 2,
      inUse: 0,
      holders: [],
    });
  },
);

test('status still warns about a recorded sim missing from a readable listing', async () => {
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        '/proj/a': { label: 'agent-1', platforms: { ios: { deviceUdid: 'UDID-GONE', owned: true } } },
      },
    }),
  );

  const logs = await runStatus();

  expect(logs.some((l) => /recorded sim UDID-GONE no longer exists/.test(l))).toBeTruthy();
});

test('status reports a parked device when no projects remain', async () => {
  process.env.STIM_POOL_IOS_PARKED_MAX = '3';
  saveConfig(
    makeConfig({
      parked: {
        ios: [
          {
            udid: 'PARKED-1',
            name: 'stim-parked (iPhone 17 26.5) park',
            deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
            runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
            parkedAt: '2026-09-03T00:00:00.000Z',
            simslimManaged: false,
          },
        ],
      },
    }),
  );

  try {
    const logs = await runStatus();
    expect(logs).toContain('pool: 1 parked iOS simulator (max 3)');
  } finally {
    delete process.env.STIM_POOL_IOS_PARKED_MAX;
  }
});

test('status says a stimd that holds the claim and did not answer, in the text and in --json', async () => {
  holdDaemonClaim();
  await serveStimdSocket(null);

  const logs = await runStatus(process.platform);
  expect(logs.find((line) => line.startsWith('Daemon'))).toContain(`pid ${process.pid}), did not answer within 3 s`);
  expect(logs.join('\n')).not.toContain('still does not answer');
  expect((await runStatusJson(process.platform)).daemon.unanswered).toEqual({ pid: process.pid, waitedMs: 3000 });
}, 20_000);

test('status prints the end command for a stimd that did not answer and ticked over three intervals ago', async () => {
  holdDaemonClaim();
  await serveStimdSocket(null);
  mkdirSync(dirname(daemonSnapshotFile()), { recursive: true });
  const old = new Date(Date.now() - 600_000).toISOString();
  writeFileSync(
    daemonSnapshotFile(),
    JSON.stringify({ version: 1, pid: process.pid, startedAt: old, tickAt: old, intervalMs: 1 }),
  );

  const logs = await runStatus(process.platform);
  expect(logs.join('\n')).toContain(`end stimd pid ${process.pid} with`);
}, 20_000);

test('status --watch paints before the probe of a silent stimd ends, then says it once', async () => {
  setExecutor({
    ...getExecutor(),
    spawn() {
      return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true });
    },
  });
  holdDaemonClaim();
  await serveStimdSocket(null);
  const emitted: { at: number; unanswered: unknown }[] = [];
  const started = Date.now();
  const watch = runStatusWatch({
    json: true,
    emit: (text) => emitted.push({ at: Date.now() - started, unanswered: JSON.parse(text).daemon.unanswered }),
    failed: (message) => {
      throw new Error(message);
    },
  });
  onTestFinished(() => watch.stop());
  await vi.waitFor(() => expect(emitted.length).toBeGreaterThan(0), { timeout: 2000, interval: 20 });
  expect(emitted[0]?.unanswered).toBeUndefined();
  expect(emitted[0]?.at).toBeLessThan(3000);
  await vi.waitFor(() => expect(emitted.at(-1)?.unanswered).toEqual({ pid: process.pid, waitedMs: 3000 }), {
    timeout: 8000,
    interval: 50,
  });
  expect(emitted.filter((entry) => entry.unanswered !== undefined)).toHaveLength(1);
}, 20_000);

test('status says nothing new about a stimd that answers', async () => {
  holdDaemonClaim();
  await serveStimdSocket('{"op":"hello"}');

  const logs = await runStatus(process.platform);
  expect(logs.find((line) => line.startsWith('Daemon'))).toContain(`running since`);
  expect((await runStatusJson(process.platform)).daemon).not.toHaveProperty('unanswered');
});

async function runStatusJson(platform: NodeJS.Platform = 'darwin') {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg) => logs.push(msg);
  try {
    await runCli(statusOp, ['--json'], { version: '9.9.9' });
  } finally {
    console.log = originalLog;
  }
  expect(logs.length).toBe(1);
  const [line] = logs;
  assert(line);
  expect(line).not.toContain('\n');
  return JSON.parse(line);
}

function setBootedSims(ps: string | null, calls: string[] = [], state = 'Booted', footprints: string | null = null) {
  const listJson = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': ['UDID-ABC', 'UDID-DEF'].map((udid) => ({
        udid,
        name: `stim-${udid}`,
        state,
        isAvailable: true,
        deviceTypeIdentifier: 'iphone-17',
      })),
    },
  });
  setExecutor({
    runFile: (_file, args = []) => (args.join(' ').includes('simctl list devices --json') ? listJson : ''),
    runFileAsync: async (file, args = []) => {
      if (file === 'xcrun' && args[0] === 'swiftc') {
        calls.push('swiftc');
        writeFileSync(args[args.indexOf('-o') + 1]!, '');
      }
      return args.join(' ').includes('simctl list devices --json') ? listJson : '';
    },
    runFileQuiet: (file) => {
      calls.push(file.includes('stim-footprint-') ? 'stim-footprint' : file);
      if (file === 'ps') return ps;
      if (footprints === null) return null;
      if (file === 'xcode-select') return '/Applications/Xcode.app/Contents/Developer';
      return file.includes('stim-footprint-') ? footprints : null;
    },
    spawn() {
      throw new Error('spawn should not be called from status');
    },
  });
}

const START = 'Sat Sep 26 15:33:49 2026';
const simPlist = (udid: string) =>
  `/Users/me/Library/Developer/CoreSimulator/Devices/${udid}/data/var/run/launchd_bootstrap.plist`;
const TWO_SIMS_PS = [
  `  10     1  51200  9.0 ${START} /Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/XPCServices/com.apple.CoreSimulator.CoreSimulatorService.xpc/Contents/MacOS/com.apple.CoreSimulator.CoreSimulatorService`,
  ` 100     1  10240  0.0 ${START} launchd_sim ${simPlist('UDID-ABC')}`,
  ` 101   100 512000  5.0 ${START} /runtime/SpringBoard`,
  ` 110     1  10240  0.0 ${START} launchd_sim ${simPlist('UDID-DEF')}`,
  ` 111   110 204800  1.0 ${START} /runtime/SpringBoard`,
].join('\n');

function saveTwoSimProjects() {
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        '/proj/a': { label: 'agent-1', platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } } },
        '/proj/b': { label: 'agent-2', platforms: { ios: { deviceUdid: 'UDID-DEF', owned: true } } },
      },
    }),
  );
}

test('status --json sets memoryMb from the footprint helper, compiling it once into STIM_HOME', async () => {
  const MB = 1024 * 1024;
  const calls: string[] = [];
  setBootedSims(TWO_SIMS_PS, calls, 'Booted', [`100 ${4 * MB}`, `101 ${96 * MB}`, `111 ${50 * MB}`].join('\n'));
  saveTwoSimProjects();

  const payload = await runStatusJson();

  expect(payload.machine.memorySource).toBe('footprint');
  expect(
    payload.environments.map((e: { memoryMb: number; memorySource: string }) => [e.memoryMb, e.memorySource]),
  ).toEqual([
    [100, 'footprint'],
    [60, 'footprint'],
  ]);
  expect(payload.capacity.committedMb).toBe(160);
  await runStatusJson();
  expect(calls.filter((call) => call === 'swiftc')).toHaveLength(1);
  expect(calls.filter((call) => call === 'stim-footprint')).toHaveLength(2);
});

test('status --json reports the machine load against server.maxLoadPerCore, and slot usage under set and derived caps', async () => {
  saveConfig(makeConfig({ concurrency: { maxBuilds: 2 }, server: { maxLoadPerCore: 1.5 } }));
  const cpus = availableParallelism();
  const before = (loadavg()[1] ?? 0) / cpus;
  const { capacity } = await runStatusJson();
  const after = (loadavg()[1] ?? 0) / cpus;

  expect(capacity.load).toMatchObject({ cpus, busyAt: 1.5, limit: null });
  expect(capacity.load.loadPerCore).toBeGreaterThanOrEqual(Math.floor(Math.min(before, after) * 10) / 10);
  expect(capacity.load.loadPerCore).toBeLessThanOrEqual(Math.ceil(Math.max(before, after) * 10) / 10);
  expect(capacity.load.state).toBe(capacity.load.loadPerCore >= 1.5 ? 'busy' : 'free');
  expect(capacity.builds).toEqual({ max: 2, inUse: 0, holders: [] });
  expect(capacity.devices).toEqual({ max: admissionLimits().maxDevices, inUse: 0, holders: [] });
  const plain = (await runStatus()).join('\n');
  expect(plain).toContain('builds 0/2 (concurrency.maxBuilds)');
  expect(plain).toContain(
    `devices 0/${admissionLimits().maxDevices} (derived; set concurrency.maxDevices to override)`,
  );
});

test('without the helper, owners carry RSS and environments keep the estimate', async () => {
  setBootedSims(TWO_SIMS_PS);
  saveTwoSimProjects();

  const payload = await runStatusJson();

  expect(payload.machine.memorySource).toBe('rss');
  expect(payload.environments.map((e: { memoryMb: number }) => e.memoryMb)).toEqual([1500, 1500]);
  expect(payload.environments.map((e: { memorySource: string }) => e.memorySource)).toEqual(['estimate', 'estimate']);
  expect(
    payload.machine.owners.map(
      (o: { name: string; workspace: string | null; residentMb: number; cpuPercent: number }) => [
        o.name,
        o.workspace,
        o.residentMb,
        o.cpuPercent,
      ],
    ),
  ).toEqual([
    ['stim-UDID-ABC', '/proj/a', 510, 5],
    ['stim-UDID-DEF', '/proj/b', 210, 1],
    ['CoreSimulator services', null, 50, 9],
  ]);
});

test('an unreadable process table leaves machine null, and an idle machine reads no process table', async () => {
  setBootedSims(null);
  saveConfig(
    makeConfig({
      version: 2,
      projects: { '/proj/a': { label: 'agent-1', platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } } } },
    }),
  );
  expect((await runStatusJson()).machine).toBeNull();

  const calls: string[] = [];
  setBootedSims('', calls, 'Shutdown');
  const idle = await runStatusJson();
  expect(idle.environments[0].live).toBe(false);
  expect(idle.machine).toBeNull();
  expect(calls).not.toContain('ps');
});

function writeLogs(root: string, records: NdjsonRecord[]) {
  mkdirSync(workspaceLogsDir(root), { recursive: true });
  writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function writeState(
  root: string,
  supervisor: { pid: number; processToken?: string | null; port: number; mode: string; startedAt: number },
) {
  ensureWorkspaceStorage(root);
  writeFileSync(workspaceStateFile(root), JSON.stringify({ supervisor }));
}

test('status reports a supervisor whose port answers as this project as healthy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  const server = createServer((_req, res) => res.end('packager-status:running'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const listenerPid = 999999901;
    setExecutor({
      async runFileAsync(file, args = []) {
        const cmd = [file, ...args].join(' ');
        if (cmd.includes(`-iTCP:${port} `)) return `p${listenerPid}\nf12\nn127.0.0.1:${port}`;
        if (cmd.includes(`-p ${listenerPid} -d cwd -Fn`)) return `p${listenerPid}\nfcwd\nn${root}`;
        throw new Error(`unexpected ${cmd}`);
      },
      runFileQuiet: () => null,
      spawn() {
        throw new Error('spawn should not be called from status');
      },
    });
    writeState(root, {
      pid: process.pid,
      processToken: captureProcessToken(process.pid),
      port,
      mode: 'bare-inproc',
      startedAt: 1700000000000,
    });
    writeLogs(root, [
      { ts: 1, src: 'metro', level: 'error', msg: 'before the marker' },
      { ts: 2, src: 'metro', level: 'info', msg: 'bundle built', marker: true },
      { ts: 3, src: 'metro', level: 'error', msg: 'after the marker' },
    ]);
    saveConfig(
      makeConfig({
        version: 2,
        projects: {
          [root]: {
            label: 'agent-1',
            metroPort: port,
            supervisor: {
              pid: process.pid,
              processToken: captureProcessToken(process.pid)!,
              port,
              startedAt: '1700000000000',
            },
            platforms: {},
          },
        },
      }),
    );

    const payload = await runStatusJson(process.platform);
    const env = payload.environments[0];
    expect(env.supervisor).toEqual({
      pid: process.pid,
      mode: 'bare-inproc',
      startedAt: 1700000000000,
      healthy: true,
    });
    expect(env.logs.errorsSinceMarker).toBe(1);
    expect(env.logs.dir).toBe(workspaceLogsDir(root));
    expect(env.warnings).toEqual([]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('status warns about interrupted APKSim supervision only when the supervisor is gone', async () => {
  const identify = (pid: number | undefined) => {
    assert(pid);
    const processToken = captureProcessToken(pid);
    assert(processToken);
    return { pid, processToken };
  };
  const alive = identify(process.pid);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  onTestFinished(() => {
    child.kill('SIGKILL');
  });
  const gone = identify(child.pid);
  const closed = once(child, 'exit');
  child.kill('SIGKILL');
  await closed;
  const read = async (record: Pick<ApkSimRecord, 'supervisor' | 'engine'>) => {
    const apksim = {
      owned: true as const,
      name: 'stim-012345abcdef',
      directory: '/sandbox',
      inode: 1,
      appId: 'dev.fixture',
    };
    saveConfig(makeConfig({ version: 2, projects: { '/proj/apksim': { apksim: { ...apksim, ...record } } } }));
    const [environment] = (await runStatusJson(process.platform)).environments;
    return { live: environment.live, warnings: environment.warnings.filter((text: string) => /APKSim/.test(text)) };
  };

  expect(await read({ supervisor: alive })).toEqual({ live: true, warnings: [] });
  expect(await read({ supervisor: alive, engine: alive })).toEqual({ live: true, warnings: [] });
  expect(await read({ supervisor: alive, engine: gone })).toEqual({ live: true, warnings: [] });
  expect(await read({ supervisor: gone, engine: alive })).toEqual({
    live: true,
    warnings: [expect.stringContaining('stim stop')],
  });
});

test('status counts a device-only noise storm as zero errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  try {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    const storm = [];
    for (let i = 0; i < 3004; i += 1) {
      storm.push({
        ts: 1700000000000 + i,
        src: 'device',
        level: 'error',
        proc: 'MyApp',
        msg: `nw_socket_handle_socket_event [C${i}:1] Socket SO_ERROR [54: Connection reset by peer]`,
      });
    }
    writeFileSync(join(workspaceLogsDir(root), 'device.ndjson'), storm.map((r) => JSON.stringify(r)).join('\n') + '\n');
    saveConfig(
      makeConfig({
        version: 2,
        projects: { [root]: { label: 'agent-1', metroPort: 8099, platforms: {} } },
      }),
    );

    const payload = await runStatusJson();
    expect(payload.environments[0].logs.errorsSinceMarker).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('status reports the recorded tailscale Metro URL as tailnet-only', async () => {
  const root = join(tmpHome, 'tailnet-project');
  mkdirSync(root);
  writeFileSync(join(root, 'package.json'), '{}');
  saveConfig(makeConfig({ projects: { [root]: { label: 'tailnet', metroPort: 8083, platforms: {} } } }));
  writeWorkspaceState(root, {
    metroTunnel: {
      kind: 'managed',
      provider: 'tailscale',
      pid: process.pid,
      processToken: 'linux:100',
      url: 'https://host.tail123.ts.net:8083',
      port: 8083,
      startedAt: 'T',
    },
  });
  const payload = await runStatusJson();
  expect(payload.environments[0].metro.tunnel).toEqual({
    provider: 'tailscale',
    url: 'https://host.tail123.ts.net:8083',
  });
  expect((await runStatus()).join('\n')).toContain('tunnel: tailscale (tailnet-only) https://host.tail123.ts.net:8083');
});

test('status drops a supervisor record whose process is gone and reports it vanished', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  try {
    writeState(root, { pid: 999999, port: 8083, mode: 'expo-child', startedAt: 5 });
    saveConfig(
      makeConfig({
        version: 2,
        projects: {
          [root]: { label: 'agent-1', metroPort: 8083, supervisor: { pid: 999999, port: 8083 }, platforms: {} },
        },
      }),
    );

    const logs = await runStatus();
    expect(logs.some((l) => /^\s*supervisor:/.test(l))).toBe(false);
    expect(logs.some((l) => /not running; supervisor pid 999999 is gone and recorded no cause/.test(l))).toBe(true);

    const payload = await runStatusJson();
    expect(payload.environments[0]).toMatchObject({
      supervisor: null,
      metro: { running: false, lastStop: { reason: 'vanished', pid: 999999, startedAt: null } },
      warnings: [],
      issues: [],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a workspace with no supervisor and no logs reports both as null', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  try {
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', platforms: {} } } }));
    const payload = await runStatusJson();
    expect(payload.environments[0].supervisor).toBe(null);
    expect(payload.environments[0].logs).toBe(null);
    expect(payload.environments[0].agentDevice?.stateDir).toBe(workspaceAgentDeviceDir(root));
    expect(existsSync(workspaceAgentDeviceDir(root))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('status checks each workspace binary independently for installation and automatic driver selection', async () => {
  const first = join(tmpHome, 'first');
  const second = join(tmpHome, 'second');
  for (const root of [first, second]) {
    mkdirSync(root);
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ agentDeviceBin: 'cli.mjs' }));
  }
  writeFileSync(join(first, 'cli.mjs'), '');
  saveConfig(makeConfig({ projects: { [first]: { platforms: {} }, [second]: { platforms: {} } } }));
  vi.stubEnv('STIM_AGENT_DEVICE_BIN', undefined);
  setExecutor({
    ...getExecutor(),
    findExecutable: (name) => (name === 'argent' || name === 'agent-device' ? join(tmpHome, name) : null),
  });
  const { environments } = await runStatusJson();
  expect(environments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: first,
        agentDevice: expect.objectContaining({ installed: true }),
        agentDriver: { setting: 'auto', resolved: 'agent-device' },
      }),
      expect.objectContaining({
        path: second,
        agentDevice: expect.objectContaining({ installed: false }),
        agentDriver: { setting: 'auto', resolved: 'argent' },
      }),
    ]),
  );
});

test('agentDevice.installed follows PATH and the fixed home install after its cache expires', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const bin = join(tmpHome, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    vi.stubEnv('HOME', tmpHome);
    vi.stubEnv('STIM_AGENT_DEVICE_BIN', join(bin, 'missing-agent-device'));
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', platforms: {} } } }));
    const lookup = vi.fn<(name: string) => string | null>();
    setExecutor({ ...getExecutor(), findExecutable: lookup });
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z'));
    lookup.mockReturnValue('/usr/local/bin/agent-device');
    expect((await runStatusJson()).environments[0].agentDevice?.installed).toBe(true);
    lookup.mockReturnValue(null);
    vi.setSystemTime(new Date('2031-01-01T00:00:10Z'));
    expect((await runStatusJson()).environments[0].agentDevice?.installed).toBe(true);
    vi.stubEnv('STIM_AGENT_DEVICE_BIN', undefined);
    writeFileSync(join(bin, 'agent-device'), '', { mode: 0o755 });
    vi.setSystemTime(new Date('2031-01-01T00:00:31Z'));
    expect((await runStatusJson()).environments[0].agentDevice?.installed).toBe(true);
    vi.stubEnv('STIM_AGENT_DEVICE_BIN', join(bin, 'missing-agent-device'));
    vi.setSystemTime(new Date('2031-01-01T00:01:02Z'));
    expect((await runStatusJson()).environments[0].agentDevice?.installed).toBe(true);
    rmSync(join(bin, 'agent-device'));
    vi.setSystemTime(new Date('2031-01-01T00:01:33Z'));
    expect((await runStatusJson()).environments[0].agentDevice?.installed).toBe(false);
    expect(lookup.mock.calls.filter(([name]) => name === 'agent-device')).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});

test('argent.installed follows the argent executable on PATH, apart from agent-device, and agentDriver resolves from both', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  mockFixedAgentDeviceMissing();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', platforms: {} } } }));
    const lookup = vi.fn<(name: string) => string | null>((name) =>
      name === 'argent' ? '/usr/local/bin/argent' : null,
    );
    setExecutor({ ...getExecutor(), findExecutable: lookup });
    vi.setSystemTime(new Date('2032-01-01T00:00:00Z'));
    const [environment] = (await runStatusJson()).environments;
    expect(environment.argent).toEqual({ installed: true });
    expect(environment.agentDevice?.installed).toBe(false);
    expect(environment.agentDriver).toEqual({ setting: 'auto', resolved: 'argent' });
    saveConfig({
      ...makeConfig({
        projects: { [root]: { label: 'agent-1', platforms: {}, settings: { agentDriver: 'agent-device' } } },
      }),
      agentDriver: 'argent',
    });
    expect((await runStatusJson()).environments[0].agentDriver).toEqual({
      setting: 'agent-device',
      resolved: 'agent-device',
    });
    vi.stubEnv('STIM_AGENT_DRIVER', 'argent');
    expect((await runStatusJson()).environments[0].agentDriver).toEqual({ setting: 'argent', resolved: 'argent' });
  } finally {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});

test('status counts project-local Argent for auto agentDriver while keeping argent.installed PATH-only and ignoring PATH-only agent-device', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-local-argent-'));
  mockFixedAgentDeviceMissing();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    mkdirSync(join(root, 'node_modules', '@swmansion', 'argent'), { recursive: true });
    writeFileSync(
      join(root, 'node_modules', '@swmansion', 'argent', 'package.json'),
      JSON.stringify({ name: '@swmansion/argent' }),
    );
    vi.stubEnv('STIM_AGENT_DEVICE_BIN', join(root, 'missing-agent-device'));
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-local', platforms: {} } } }));
    const lookup = vi.fn<(name: string) => string | null>((name) =>
      name === 'agent-device' ? '/usr/local/bin/agent-device' : null,
    );
    setExecutor({ ...getExecutor(), findExecutable: lookup });
    vi.setSystemTime(new Date('2032-02-01T00:00:00Z'));
    const [environment] = (await runStatusJson()).environments;
    expect(environment.argent).toEqual({ installed: false });
    expect(environment.agentDriver).toEqual({ setting: 'auto', resolved: 'argent' });
  } finally {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the printed lines name the supervisor and the error count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  try {
    writeState(root, {
      pid: process.pid,
      processToken: captureProcessToken(process.pid),
      port: 8083,
      mode: 'expo-child',
      startedAt: 5,
    });
    writeLogs(root, [{ ts: 3, src: 'metro', level: 'error', msg: 'boom' }]);
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', metroPort: 8083, platforms: {} } } }));

    const logs = await runStatus(process.platform);
    expect(logs.some((l) => new RegExp(`supervisor: pid ${process.pid}`).test(l))).toBeTruthy();
    expect(logs.some((l) => /1 error/.test(l))).toBeTruthy();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('status reports a recorded EAS session with its preview URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  const homeKeys = process.platform === 'win32' ? ['HOME', 'USERPROFILE'] : ['HOME'];
  const previousHome = homeKeys.map((key) => [key, process.env[key]] as const);
  for (const key of homeKeys) process.env[key] = tmpHome;
  try {
    ensureWorkspaceStorage(root);
    writeFileSync(
      workspaceStateFile(root),
      JSON.stringify({
        remoteDevice: {
          platform: 'ios',
          sessionId: 'drs_9',
          startedAt: '2026-09-24T00:00:00.000Z',
          webPreviewUrl: 'https://preview.example/9',
        },
      }),
    );
    await recordEasSessionClaim({
      sessionId: 'drs_9',
      name: 'stim-agent-1',
      platform: 'ios',
      workspaceRoot: root,
      workspaceHome: tmpHome,
      stateFile: workspaceStateFile(root),
    });
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', platforms: {} } } }));

    const payload = await runStatusJson();
    expect(payload.environments[0].live).toBe(true);
    expect(payload.environments[0].remoteDevices).toEqual([
      {
        platform: 'ios',
        backend: 'eas',
        sessionId: 'drs_9',
        state: 'claimed',
        startedAt: '2026-09-24T00:00:00.000Z',
        webPreviewUrl: 'https://preview.example/9',
      },
    ]);
    const logs = await runStatus();
    expect(logs).toContain('  remote ios: EAS session drs_9 billable -- watch: https://preview.example/9');
  } finally {
    for (const [key, value] of previousHome) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a label-only worktree root is flagged labelOnly in --json and relabelled in the human view', async () => {
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        '/wt/agent-1': { label: 'agent-1', worktreeRoot: true, platforms: {} },
        '/wt/agent-1/apps/mobile': {
          label: 'agent-1',
          bundleId: 'com.acme.app',
          metroPort: 8083,
          platforms: {},
        },
      },
    }),
  );

  const payload = await runStatusJson();
  expect(payload.environments.length).toBe(2);
  const rootEntry = payload.environments.find((e: { path: string }) => e.path === '/wt/agent-1');
  const appEntry = payload.environments.find((e: { path: string }) => e.path === '/wt/agent-1/apps/mobile');
  assert(rootEntry);
  assert(appEntry);
  expect(rootEntry.labelOnly).toBe(true);
  expect(rootEntry.platforms).toEqual([]);
  expect(appEntry.platforms).toEqual([]);
  expect('labelOnly' in appEntry).toBe(false);

  const logs = await runStatus();
  expect(logs.some((l) => /worktree root \(holds the label/.test(l))).toBeTruthy();
});

test('status reports detected platforms and the dev server before a run, including resolved project settings', async () => {
  const root = process.cwd();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '54' } }));
  writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { platforms: ['ios'] } }));
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ web: { url: 'http://localhost:5173' } }));
  saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'fresh', platforms: {} } } }));
  expect((await runStatusJson()).environments[0]).toMatchObject({ platforms: ['ios', 'web'], devServer: true });

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop' }));
  writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' } }));
  writeFileSync(join(root, 'exact.mjs'), '');
  expect((await runStatusJson()).environments[0]).toMatchObject({ platforms: ['web'], devServer: false });
  installKnownPlugin('exact');
  saveConfig({
    ...makeConfig({ version: 2, projects: { [root]: { label: 'fresh', platforms: {} } } }),
    plugins: ['exact'],
  });
  expect((await runStatusJson()).environments[0]).toMatchObject({ platforms: ['ios', 'web'], devServer: false });
});

test('status reports when doctor last ran per platform, and nothing before it has', async () => {
  const root = process.cwd();
  saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'fresh', platforms: {} } } }));
  expect((await runStatusJson()).environments[0].doctorRuns).toBeUndefined();
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        [root]: {
          label: 'fresh',
          platforms: {},
          doctorRuns: { ios: { at: '2026-10-09T12:00:00.000Z', version: '1' } },
        },
      },
    }),
  );
  expect((await runStatusJson()).environments[0].doctorRuns).toEqual({ ios: { at: '2026-10-09T12:00:00.000Z' } });
});

test('status reports for a linked worktree the newer doctor run of it and its main checkout', async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-test-doctor-')));
  try {
    const repo = join(base, 'repo');
    const main = join(repo, 'apps', 'mobile');
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, 'package.json'), '{}');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'init');
    git('worktree', 'add', '-q', '-b', 'feature', join(base, 'feature'));
    const worktree = join(base, 'feature', 'apps', 'mobile');
    const run = (at: string) => ({ at, version: '1' });
    saveConfig(
      makeConfig({
        version: 2,
        projects: {
          [main]: {
            label: 'main',
            platforms: {},
            doctorRuns: { ios: run('2026-10-09T12:00:00.000Z'), android: run('2026-10-01T12:00:00.000Z') },
          },
          [worktree]: { label: 'feature', platforms: {}, doctorRuns: { android: run('2026-10-05T12:00:00.000Z') } },
        },
      }),
    );
    const environment = (await runStatusJson()).environments.find((e: { path: string }) => e.path === worktree);
    expect(environment.doctorRuns).toEqual({
      ios: { at: '2026-10-09T12:00:00.000Z' },
      android: { at: '2026-10-05T12:00:00.000Z' },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a build and a dev server in a linked worktree are reported without running git', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-proj-')));
  const main = join(base, 'app');
  const root = join(base, 'linked');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  const claim = tryAcquireClaim({
    root: join(tmpHome, 'run.lock'),
    mode: 'exclusive',
    label: 'native-run lock',
  }).acquired;
  assert(claim);
  vi.spyOn(process, 'cwd').mockReturnValue(base);
  const commands: string[] = [];
  setExecutor({
    ...getExecutor(),
    runFileQuiet: (file) => {
      commands.push(file);
      return null;
    },
  });
  try {
    mkdirSync(main);
    writeFileSync(join(main, 'package.json'), '{}');
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'init');
    git('worktree', 'add', '-q', '-b', 'linked', root);
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', metroPort: 8083, platforms: {} } } }));
    recordRunStats(
      {
        platform: 'ios',
        projectKey: main,
        failed: false,
        cacheHit: false,
        waitedForBuild: false,
        durationMs: 60_000,
        phases: { compile: 50_000 },
      },
      Date.now(),
    );
    startBuildProgress({ root, platform: 'ios', slot: 'default', claim }).step('compile');
    const { build } = (await runStatusJson(process.platform)).environments[0];
    expect(build.expectedPhaseMs).toBe(50_000);
    expect(commands).not.toContain('git');
  } finally {
    releaseClaim(claim);
    rmSync(base, { recursive: true, force: true });
  }
});

test('a running build reports what its build tool is doing only while it compiles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-proj-'));
  const claim = tryAcquireClaim({
    root: join(tmpHome, 'run.lock'),
    mode: 'exclusive',
    label: 'native-run lock',
  }).acquired!;
  try {
    saveConfig(makeConfig({ version: 2, projects: { [root]: { label: 'agent-1', platforms: {} } } }));
    const progress = startBuildProgress({ root, platform: 'ios', slot: 'default', claim });
    progress.step('compile');
    progress.output({ src: 'build', level: 'debug', msg: 'note: Target dependency graph (3 targets)' });
    expect((await runStatusJson(process.platform)).environments[0].build).toMatchObject({
      state: 'running',
      phase: 'compile',
      outcome: 'cold',
      outcomeKnown: true,
      detail: { unit: 'targets', done: 0, total: 3 },
    });

    expect((await runStatus(process.platform)).join('\n')).toContain('stage: running');

    progress.step('install');
    expect((await runStatusJson(process.platform)).environments[0].build).toMatchObject({ phase: 'install' });
    expect((await runStatusJson(process.platform)).environments[0].build).not.toHaveProperty('detail');
    progress.clear();
  } finally {
    releaseClaim(claim);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a workspace a warm just prepared reports phase ready in --json and [ready] in the human view', async () => {
  const warmed = join(tmpHome, 'warmed');
  mkdirSync(warmed);
  saveConfig(makeConfig({ version: 2, projects: { [warmed]: { platforms: {} } } }));
  writeWorkspaceState(warmed, { warm: { phase: 'ready', at: new Date().toISOString() } });

  const payload = await runStatusJson();
  expect(payload.environments[0]).toMatchObject({ live: false, phase: 'ready' });
  expect(payload.environments[0]).not.toHaveProperty('pathMissing');
  expect((await runStatus()).some((line) => line.includes('warmed [ready]'))).toBe(true);
});

test('a workspace whose folder was deleted reports pathMissing and no ready phase, and stays registered', async () => {
  const gone = join(tmpHome, 'gone');
  mkdirSync(gone);
  saveConfig(makeConfig({ version: 2, projects: { [gone]: { platforms: {} } } }));
  writeWorkspaceState(gone, { warm: { phase: 'ready', at: new Date().toISOString() } });
  rmSync(gone, { recursive: true });

  const payload = await runStatusJson();
  expect(payload.environments[0]).toMatchObject({
    live: false,
    phase: 'idle',
    phaseSince: null,
    pathMissing: true,
    stage: { kind: 'stopped' },
  });
  const human = await runStatus();
  expect(human.some((line) => line.includes('gone [folder missing]'))).toBe(true);
  expect(human.some((line) => line.includes(`stim worktree remove ${quotedPath(gone)}`))).toBe(true);
  expect(Object.keys(loadConfig()?.projects ?? {})).toEqual([gone]);
});

test.skipIf(process.platform === 'win32')(
  'a workspace whose folder cannot be read is not reported as pathMissing',
  async () => {
    const parent = join(tmpHome, 'locked');
    const project = join(parent, 'app');
    mkdirSync(project, { recursive: true });
    saveConfig(makeConfig({ version: 2, projects: { [project]: { platforms: {} } } }));
    chmodSync(parent, 0);
    try {
      const payload = await runStatusJson();
      expect(payload.environments[0]).not.toHaveProperty('pathMissing');
    } finally {
      chmodSync(parent, 0o700);
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'a workspace on a volume that is not mounted is not reported as pathMissing',
  async () => {
    const unmounted = '/Volumes/StimTestVolumeThatDoesNotExist/app';
    saveConfig(makeConfig({ version: 2, projects: { [unmounted]: { platforms: {} } } }));

    const payload = await runStatusJson();
    expect(payload.environments[0]).not.toHaveProperty('pathMissing');
  },
);

test('a worktree root that is itself the app is not flagged labelOnly', async () => {
  saveConfig(
    makeConfig({
      version: 2,
      projects: {
        '/wt/agent-2': {
          label: 'agent-2',
          worktreeRoot: true,
          bundleId: 'com.acme.solo',
          metroPort: 8084,
          platforms: {},
        },
      },
    }),
  );

  const payload = await runStatusJson();
  expect(payload.environments.length).toBe(1);
  expect('labelOnly' in payload.environments[0]).toBe(false);
});

function dfOutput({ totalKb, availableKb }: { totalKb: number; availableKb: number }) {
  const usedKb = totalKb - availableKb;
  const capacity = Math.round((usedKb / totalKb) * 100);
  return (
    `Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n` +
    `/dev/disk3s5 ${totalKb} ${usedKb} ${availableKb} ${capacity}% 100 200 1% /somewhere\n`
  );
}

function dfExecutor(byVolume: Record<string, string>) {
  const asked: string[] = [];
  setExecutor({
    runFileQuiet(file: string, args: string[]) {
      if (file !== 'df' || args.length !== 2 || args[0] !== '-k') return null;
      const vol = args[1];
      assert(vol !== undefined);
      asked.push(vol);
      return byVolume[vol] ?? null;
    },
    spawn() {
      throw new Error('spawn should not be called from status');
    },
  });
  return asked;
}

test.skipIf(process.platform === 'win32')(
  'a project and STIM_HOME on the boot volume report one volume (macOS df and /Volumes; skipped on win32)',
  () => {
    process.env.STIM_HOME = '/Users/someone/.stim';
    const asked = dfExecutor({ '/': dfOutput({ totalKb: 926 * 1024 * 1024, availableKb: 38 * 1024 * 1024 }) });
    const volumes = readVolumes('/Users/someone/code/app');
    expect(asked).toEqual(['/']);
    expect(volumes.map((v) => v.volume)).toEqual(['/']);
  },
);

function writeLease({
  platform = 'ios',
  id,
  holder,
  expiresInMs,
  body = null,
}: {
  platform?: string;
  id: string;
  holder?: string;
  expiresInMs?: number;
  body?: string | null;
}) {
  mkdirSync(deviceLocksDir(), { recursive: true });
  writeFileSync(
    deviceLeasePath(platform, id),
    body ??
      JSON.stringify({
        version: 1,
        platform,
        id,
        deviceName: 'Old iPhone',
        holder,
        token: `token-${id}`,
        grantedAt: new Date(Date.now() - 1000).toISOString(),
        expiresAt: new Date(Date.now() + (expiresInMs ?? 60_000)).toISOString(),
      }),
  );
}

describe('the device lease section', () => {
  test('lists every lease file, whose it is and whether it expired', async () => {
    saveConfig(makeConfig({ version: 2, projects: {} }));
    const mine = findProjectRoot(process.cwd());
    assert(mine);
    writeLease({ id: 'UDID-MINE', holder: mine, expiresInMs: 60_000 });
    writeLease({ platform: 'android', id: 'R5CT', holder: '/gone/workspace', expiresInMs: -5000 });

    const logs = await runStatus();
    const text = logs.join('\n');
    expect(text).toMatch(/Device leases \(2\)/);
    expect(text).toMatch(/ios UDID-MINE \(Old iPhone\)[^\n]*\[this workspace\]/);
    expect(text).toMatch(/android R5CT[^\n]*\/gone\/workspace expired at/);

    const payload = await runStatusJson();
    expect(payload.deviceLeases).toHaveLength(2);
    const [android, ios] = payload.deviceLeases;
    expect(ios).toMatchObject({ platform: 'ios', id: 'UDID-MINE', holder: mine, mine: true, expired: false });
    expect(android).toMatchObject({
      platform: 'android',
      id: 'R5CT',
      holder: '/gone/workspace',
      mine: false,
      expired: true,
    });
    expect(typeof ios.expiresAt).toBe('string');
  });

  test('an unreadable lease file still shows, so nothing looks free that is not', async () => {
    saveConfig(makeConfig({ version: 2, projects: {} }));
    writeLease({ id: 'UDID-BROKEN', body: '{ not a lease' });

    const logs = await runStatus();
    expect(logs.join('\n')).toMatch(/unreadable lease file/);
    const payload = await runStatusJson();
    expect(payload.deviceLeases[0]).toMatchObject({ parsed: false, holder: null, mine: false, expired: false });
  });
});

test.each(['moved', 'absent', 'launched', 'missing', 'unavailable'] as const)(
  'status observes owned Android serials without changing state (%s)',
  async (scenario) => {
    saveConfig(
      makeConfig({
        projects: {
          '/proj/android': {
            label: 'android',
            platforms: { android: { avdName: 'stim-app', consolePort: 5554, owned: true } },
          },
        },
      }),
    );
    if (scenario === 'launched') {
      ensureWorkspaceStorage('/proj/android');
      const launch = { appId: 'com.app', deviceId: 'emulator-5554', metroPort: null, release: true };
      writeFileSync(
        workspaceStateFile('/proj/android'),
        JSON.stringify({ launches: { android: { ...launch, launchedAt: new Date().toISOString() } } }),
      );
    }
    const before = loadConfig();
    const commands: string[] = [];
    setExecutor({
      runFile(file, args = [], options) {
        const cmd = [file, ...args].join(' ');
        commands.push(cmd);
        if (cmd.includes('simctl list')) return '{"devices":{}}';
        if (cmd.includes('-list-avds')) {
          expect(options.timeoutMs).toBeGreaterThan(0);
          expect(options.timeoutMs).toBeLessThanOrEqual(5000);
          if (scenario === 'unavailable') throw new Error('emulator listing unavailable');
          return scenario === 'missing' ? '' : 'stim-app\n';
        }
        if (cmd.endsWith(' devices'))
          return scenario === 'moved'
            ? 'List of devices attached\nemulator-5556\tdevice\n'
            : 'List of devices attached\n';
        return '';
      },
      runFileQuiet(file: string, args: string[] = []) {
        commands.push([file, ...args].join(' '));
        return args.join(' ') === '-s emulator-5556 emu avd name' ? 'stim-app\nOK' : null;
      },
      spawn() {
        throw new Error('status must not spawn a device');
      },
    });
    const payload = await runStatusJson();
    const state = payload.environments[0];
    const expected = {
      moved: { serial: 'emulator-5556', state: 'detected', warning: /emulator-5554 -> emulator-5556.*stim android/ },
      absent: { serial: null, state: 'not-detected', warning: /^$/ },
      launched: { serial: null, state: 'not-detected', warning: /not detected by adb; run `stim android`/ },
      missing: { serial: null, state: 'missing', warning: /^$/ },
      unavailable: { serial: null, state: 'unknown', warning: /could not check.*listing unavailable/ },
    }[scenario];
    expect(state.android).toMatchObject({ serial: expected.serial, state: expected.state, owned: true });
    expect(state.warnings.join(' ')).toMatch(expected.warning);
    expect(
      state.issues
        .filter((issue: { code: string }) => issue.code === 'avd-missing')
        .map((issue: { severity: string }) => issue.severity),
    ).toEqual(scenario === 'missing' ? ['info'] : []);
    expect(state.live).toBe(scenario === 'moved');
    expect(loadConfig()).toEqual(before);
    expect(commands.some((cmd) => /reverse|emu kill|\bboot\b/.test(cmd))).toBe(false);
  },
);

test('status lists worktrees with no environment for every registered repository, from outside any repository, and limits git status to live environments once every merge verdict is cached', async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-test-repos-')));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
  const commit = (cwd: string, file: string, message: string) => {
    writeFileSync(join(cwd, file), `${message}\n`);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-qm', message);
  };
  const repo = (name: string) => {
    const root = join(base, name);
    mkdirSync(join(root, 'apps', 'mobile'), { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'test');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(root, 'apps', 'mobile', 'package.json'), '{}');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'init');
    return root;
  };
  try {
    const first = repo('first');
    const second = repo('second');
    const inner = repo('first/vendor/inner');
    const separate = repo('separate');
    git(separate, 'init', '-q', '--separate-git-dir', join(base, 'separate-metadata'));
    mkdirSync(join(separate, 'apps', 'desktop'));
    const alias = join(base, 'first-alias');
    symlinkSync(first, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const bogusGit = join(base, 'bogus-git');
    mkdirSync(join(bogusGit, '.git'), { recursive: true });
    const standalone = join(base, 'standalone');
    mkdirSync(standalone);
    mkdirSync(join(first, 'apps', 'desktop'));
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(base, 'first.git')]);
    git(first, 'remote', 'add', 'origin', join(base, 'first.git'));
    git(first, 'push', '-q', '-u', 'origin', 'main');
    git(first, 'remote', 'set-head', 'origin', 'main');
    const worktree = (root: string, name: string) => {
      const path = join(base, `${name}-wt`);
      git(root, 'worktree', 'add', '-q', '-b', name, path);
      return path;
    };
    const nested = worktree(first, 'nested');
    const nestedRepo = repo('nested-wt/vendor/inner');
    writeFileSync(join(first, '.git', 'info', 'exclude'), 'vendor/\n');
    const loose = worktree(first, 'loose');
    const other = worktree(second, 'other');
    const idleWorktree = worktree(second, 'idle');
    const deleted = worktree(second, 'deleted');
    rmSync(deleted, { recursive: true, force: true });

    commit(nested, 'feature.txt', 'feature');
    git(first, 'merge', '-q', '--no-ff', '-m', 'merge nested', 'nested');
    git(first, 'push', '-q', 'origin', 'main');

    commit(loose, 'pushed.txt', 'pushed');
    git(loose, 'push', '-q', '-u', 'origin', 'loose');
    commit(loose, 'local.txt', 'local');
    writeFileSync(join(loose, 'pushed.txt'), 'edited\n');
    writeFileSync(join(loose, 'local.txt'), 'staged\n');
    git(loose, 'add', 'local.txt');
    mkdirSync(join(loose, 'scratch'));
    writeFileSync(join(loose, 'scratch', 'a.txt'), 'a');
    writeFileSync(join(loose, 'scratch', 'b.txt'), 'b');
    writeFileSync(join(loose, 'notes.txt'), 'notes');

    saveConfig(
      makeConfig({
        version: 2,
        projects: {
          [first]: { label: 'first', platforms: {} },
          [join(first, 'apps', 'mobile')]: { label: 'mobile', platforms: {} },
          [join(first, 'apps', 'desktop')]: { label: 'desktop', platforms: {} },
          [join(alias, 'apps', 'mobile')]: { label: 'alias', platforms: {} },
          [join(inner, 'apps', 'mobile')]: { label: 'inner', platforms: {} },
          [join(nestedRepo, 'apps', 'mobile')]: { label: 'nested-repo', platforms: {} },
          [join(separate, 'apps', 'mobile')]: { label: 'separate-mobile', platforms: {} },
          [join(separate, 'apps', 'desktop')]: { label: 'separate-desktop', platforms: {} },
          [standalone]: { label: 'standalone', platforms: {} },
          [bogusGit]: { label: 'bogus', platforms: {} },
          [join(nested, 'apps', 'mobile')]: {
            label: 'nested',
            platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } },
          },
          [join(loose, 'apps', 'mobile')]: {
            label: 'loose',
            platforms: { ios: { deviceUdid: 'UDID-DEF', owned: true } },
          },
          [join(base, 'gone')]: { label: 'gone', platforms: {} },
          [join(second, 'apps', 'mobile')]: { label: 'second', platforms: {} },
          [join(idleWorktree, 'apps', 'mobile')]: { label: 'idle', platforms: {} },
        },
      }),
    );
    const real = (fallback: unknown) => (file: string, args: string[], opts: ExecOptions) =>
      file === 'git' ? realExecutor.runFile(file, args, opts) : fallback;
    const bootedSims = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-5': ['UDID-ABC', 'UDID-DEF'].map((udid) => ({
          udid,
          name: `stim-${udid}`,
          state: 'Booted',
          isAvailable: true,
          deviceTypeIdentifier: 'iphone-17',
        })),
      },
    });
    const checkoutReads: string[] = [];
    let refusedCheckout: string | null = null;
    setExecutor({
      runFileAsync: (file: string, args: string[], opts: ExecOptions) => {
        if (file === 'git') {
          if (args.includes('--show-toplevel')) {
            const path = args[args.indexOf('-C') + 1]!;
            checkoutReads.push(path);
            if (path === refusedCheckout) return Promise.reject(new Error('dubious ownership'));
          }
          return realExecutor.runFileAsync(file, args, opts);
        }
        return Promise.resolve(args.join(' ').includes('simctl list devices --json') ? bootedSims : '');
      },
      runFile: real(''),
      runFileQuiet: (file: string, args: string[], opts: ExecOptions) =>
        file === 'git' ? realExecutor.runFileQuiet(file, args, opts) : null,
      spawn() {
        throw new Error('spawn should not be called from status');
      },
    });

    await runStatusJson();
    expect(checkoutReads.toSorted()).toEqual(
      [first, second, inner, separate, nested, nestedRepo, loose, idleWorktree, bogusGit].toSorted(),
    );
    checkoutReads.length = 0;
    const payload = await runStatusJson();
    expect(checkoutReads).toEqual([bogusGit]);
    const checkout = (path: string) => payload.environments.find((e: { path: string }) => e.path === path);
    for (const path of [
      first,
      join(first, 'apps', 'mobile'),
      join(first, 'apps', 'desktop'),
      join(alias, 'apps', 'mobile'),
    ])
      expect(checkout(path)).toMatchObject({ path, checkout: first, worktree: null });
    expect(checkout(join(inner, 'apps', 'mobile'))).toMatchObject({ checkout: inner, worktree: null });
    expect(checkout(join(nestedRepo, 'apps', 'mobile'))).toMatchObject({ checkout: nestedRepo, worktree: null });
    expect(checkout(join(second, 'apps', 'mobile'))).toMatchObject({ checkout: second, worktree: null });
    expect(checkout(join(nested, 'apps', 'mobile'))).toMatchObject({ checkout: nested });
    for (const name of ['mobile', 'desktop'])
      expect(checkout(join(separate, 'apps', name))).toMatchObject({ checkout: separate, worktree: null });
    expect(checkout(standalone)?.checkout).toBeNull();
    expect(checkout(bogusGit)?.checkout).toBeNull();
    expect(checkout(join(base, 'gone'))?.checkout).toBeNull();
    writeFileSync(join(nestedRepo, '.git', 'touched'), '');
    refusedCheckout = nestedRepo;
    const refused = await runStatusJson();
    expect(
      refused.environments.find((e: { path: string }) => e.path === join(nestedRepo, 'apps', 'mobile')),
    ).toMatchObject({ checkout: null, worktree: null });
    expect(payload.unprovisionedWorktrees).toEqual([
      { path: deleted, branch: 'deleted', repository: second, git: null },
      { path: other, branch: 'other', repository: second, git: null },
    ]);
    const liveLoose = payload.environments.find((e: { path: string }) => e.path === join(loose, 'apps', 'mobile'));
    expect(liveLoose.worktree).toEqual({
      path: loose,
      branch: 'loose',
      repository: first,
      git: { changed: 2, untracked: 2, upstream: 'origin/loose', ahead: 1, behind: 0, mergedInto: null },
      gitChip: {
        parts: [
          { kind: 'arrows', ahead: 1, behind: 0 },
          { kind: 'changed', count: 4 },
        ],
        ci: null,
      },
    });
    const plain = (await runStatus()).join('\n');
    expect(plain).toContain('git: 2 changed, 2 untracked');
    expect(plain).toContain(`${other} [other]`);
    expect(plain).not.toContain(`${other} [other] --`);
    const idle = payload.environments.find((e: { path: string }) => e.path === join(idleWorktree, 'apps', 'mobile'));
    expect(idle).toMatchObject({ live: false, worktree: { path: idleWorktree, branch: 'idle', git: null } });
    const env = payload.environments.find((e: { path: string }) => e.path === join(nested, 'apps', 'mobile'));
    expect(env.worktree).toEqual({
      path: nested,
      branch: 'nested',
      repository: first,
      git: { changed: 0, untracked: 0, upstream: null, ahead: null, behind: null, mergedInto: 'origin/main' },
      gitChip: { parts: [{ kind: 'merged', into: 'origin/main' }], ci: null },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  ['mini', 'mini', false, 'ok', undefined, 'mini'],
  ['mini', undefined, 'local', 'ok', undefined, 'none (cache)'],
  ['mini', undefined, false, 'failed', 'STIM_OFFLOAD_REFUSED', 'none'],
])(
  'status exposes selected %s and actual %s placement in plain text and JSON',
  async (buildMachine, builtOn, cacheHit, status, errorCode, actual) => {
    const root = join(tmpHome, 'placement-app');
    mkdirSync(root);
    writeFileSync(join(root, 'package.json'), '{}');
    saveConfig(makeConfig({ version: 2, projects: { [root]: { metroPort: null, platforms: {} } } }));
    writeWorkspaceState(root, {
      lastIosBuild: {
        platform: 'ios',
        startedAt: '2026-10-01T12:00:00.000Z',
        status,
        cacheHit,
        buildMachine,
        ...(builtOn ? { builtOn } : {}),
        ...(errorCode ? { errorCode } : {}),
      },
    });
    const logs = await runStatus();
    expect(logs.join('\n')).toContain(`build placement ${buildMachine}, built on ${actual}`);
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      await runCli(statusOp, ['--json'], { version: '9.9.9' });
    } finally {
      log.mockRestore();
    }
    const report = JSON.parse(lines[0]!).environments.find((env: { path: string }) => env.path === root)?.lastBuilds
      .ios;
    expect(report).toMatchObject({ buildMachine });
    expect(report.builtOn).toBe(builtOn);
    expect(report.errorCode).toBe(errorCode);
  },
);

test.each([false, true])(
  'an unreadable hosting slot warns without breaking other workspaces: JSON %s',
  async (json) => {
    const a = join(tmpHome, 'app-a');
    const b = join(tmpHome, 'app-b');
    for (const root of [a, b]) {
      mkdirSync(root);
      writeFileSync(join(root, 'package.json'), '{}');
    }
    saveConfig(
      makeConfig({
        projects: { [a]: { platforms: {} }, [b]: { platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } } } },
      }),
    );
    writeWorkspaceState(a, { deviceSlots: { tablet: { ios: { host: { machine: 'mini', session: '' } } } } });
    const output = json ? JSON.stringify(await runStatusJson()) : (await runStatus()).join('\n');
    expect(output).toContain('deviceSlots.tablet.ios.host.session');
    expect(output).toContain(json ? 'UDID-ABC' : 'stim-projA');
  },
);

test('plain status explains how to enable a hosted agent when no driver is available', async () => {
  const root = join(tmpHome, 'app');
  mkdirSync(root);
  writeFileSync(join(root, 'package.json'), '{}');
  saveConfig(makeConfig({ projects: { [root]: { platforms: {} } } }));
  vi.spyOn(hostedClient, 'probeHostedSession').mockResolvedValue({ state: 'ready' });
  writeHostedIos(root, 'default', {
    machine: 'mini',
    selected: 'mini',
    session: '12345678-1234-1234-1234-123456789abc',
    appAttempt: 'attempt',
    device: null,
    agent: { driver: 'none', setting: 'hosting.agentDriver' },
  });
  const plain = (await runStatus()).join('\n');
  expect(plain).toContain('Agent control is unavailable on mini');
  expect(plain).toContain('hosting.agentDriver');
  expect(plain).toContain('agent-device');
});

test.each([
  ['the launch on this hosted session', '12345678-1234-1234-1234-123456789abc', 'app: com.example.hosted (bare)'],
  ['a launch on an earlier session', '87654321-1234-1234-1234-123456789abc', 'app: ? (bare)'],
])('a project with no recorded bundle id names the app from %s', async (_, deviceId, appLine) => {
  const root = join(tmpHome, 'app');
  mkdirSync(root);
  writeFileSync(join(root, 'package.json'), '{}');
  saveConfig(makeConfig({ projects: { [root]: { platforms: {} } } }));
  vi.spyOn(hostedClient, 'probeHostedSession').mockResolvedValue({ state: 'ready' });
  writeHostedIos(root, 'default', {
    machine: 'mini',
    selected: 'mini',
    session: '12345678-1234-1234-1234-123456789abc',
    appAttempt: 'attempt',
    device: null,
    agent: { driver: 'none', setting: 'hosting.agentDriver' },
  });
  await writeWorkspaceLaunchAsync(root, 'ios', {
    appId: 'com.example.hosted',
    deviceId,
    metroPort: null,
    release: false,
    launchedAt: new Date().toISOString(),
  });
  expect((await runStatus()).join('\n')).toContain(appLine);
  const environment = (await runStatusJson()).environments[0];
  expect(isRpcEvent({ event: 'workspace', subscription: 'fixture', seq: 0, environment })).toBe(true);
});

test.each([
  { slot: 'default', state: 'Shutdown' },
  { slot: 'default', state: 'Booted' },
  { slot: 'default', state: 'unknown' },
  { slot: 'tablet', state: 'Booted' },
])('status reconciles a $state local simulator with a hosted record in slot $slot', async ({ slot, state }) => {
  const executor = getExecutor();
  setExecutor({
    ...executor,
    async runFileAsync(file, args = [], opts) {
      const output = await executor.runFileAsync(file, args, opts);
      if (!args.join(' ').includes('simctl list devices --json')) return output;
      if (state === 'unknown') throw new Error('fixture unreadable simulator inventory');
      return output.replaceAll('Shutdown', state);
    },
  });
  const root = join(tmpHome, 'app');
  mkdirSync(root);
  writeFileSync(join(root, 'package.json'), '{}');
  const local = { owned: true, deviceUdid: 'UDID-ABC' };
  saveConfig(
    makeConfig({
      projects: {
        [root]:
          slot === 'default'
            ? { platforms: { ios: local } }
            : { platforms: {}, deviceSlots: { tablet: { ios: local } } },
      },
    }),
  );
  vi.spyOn(hostedClient, 'probeHostedSession').mockResolvedValue({ state: 'ready' });
  writeHostedIos(root, slot, {
    machine: 'mini',
    selected: 'auto',
    reason: 'load 3.1/core here',
    session: '12345678-1234-1234-1234-123456789abc',
    appAttempt: 'attempt',
    device: {
      udid: '23456789-1234-1234-1234-123456789abc',
      name: 'iPhone 17 Pro',
      deviceType: 'iPhone 17 Pro',
      runtime: '27.0',
      runtimeId: 'ios27',
      deviceTypeId: 'iphone',
      architecture: 'arm64',
    },
    agent: {
      driver: 'agent-device',
      command: 'stim agent-device',
    },
  });
  const payload = await runStatusJson();
  const environment = payload.environments[0];
  expect(isRpcEvent({ event: 'workspace', subscription: 'fixture', seq: 0, environment })).toBe(true);
  expect(environment.slots ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ slot: 'default' })]));
  const ios =
    slot === 'default' ? environment.ios : environment.slots.find((entry: { slot: string }) => entry.slot === slot).ios;
  expect(ios).toMatchObject({
    udid: state === 'Shutdown' ? '' : 'UDID-ABC',
    state: state === 'Shutdown' ? 'ready' : state,
    host: {
      machine: 'mini',
      state: 'ready',
      agent: { driver: 'agent-device', command: 'stim agent-device' },
    },
  });
  expect((environment.slots ?? []).filter((entry: { slot: string }) => entry.slot === slot)).toHaveLength(
    slot === 'default' ? 0 : 1,
  );
  expect(environment.warnings.some((warning: string) => warning.includes('both a local and hosted'))).toBe(
    state !== 'Shutdown',
  );
  const plain = (await runStatus()).join('\n');
  expect(plain).toContain('iOS 27.0) on mini (auto: load 3.1/core here)');
  expect(ios.host).toMatchObject({ selected: 'auto', reason: 'load 3.1/core here' });
  expect(plain).toContain('agent: stim agent-device');
  expect(plain.includes(state === 'unknown' ? 'UDID-ABC' : 'stim-projA')).toBe(state !== 'Shutdown');
});

test.each([
  { slot: 'default', selected: 'auto' },
  { slot: 'tablet', selected: 'mini' },
])(
  'status renders a hosted Android emulator in slot $slot selected $selected without host identities',
  async ({ slot, selected }) => {
    const root = join(tmpHome, 'app');
    mkdirSync(root);
    writeFileSync(join(root, 'package.json'), '{}');
    saveConfig(makeConfig({ projects: { [root]: { platforms: {} } } }));
    vi.spyOn(hostedClient, 'probeHostedSession').mockResolvedValue({ state: 'ready' });
    writeHostedAndroid(root, slot, {
      machine: 'mini',
      selected,
      ...(selected === 'auto' ? { reason: 'load 3.1/core here' } : {}),
      session: '12345678-1234-1234-1234-123456789abc',
      appAttempt: 'app',
      device: {
        avdName: 'stim-private-host',
        serial: 'emulator-5554',
        consolePort: 5554,
        systemImage: 'system-images;android-30;google_apis;x86_64',
        deviceProfile: 'pixel_7',
        architecture: 'x86_64',
      },
      agent: {
        driver: 'agent-device',
        command: 'stim agent-device',
      },
    });
    const payload = await runStatusJson();
    const environment = payload.environments[0];
    const android =
      slot === 'default'
        ? environment.android
        : environment.slots.find((entry: { slot: string }) => entry.slot === slot).android;
    expect(android).toMatchObject({
      serial: null,
      state: 'ready',
      host: {
        machine: 'mini',
        state: 'ready',
        device: { name: 'pixel_7 (API 30)', api: 30 },
        agent: { driver: 'agent-device', command: 'stim agent-device' },
      },
    });
    expect(environment.slots ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ slot: 'default' })]));
    const plain = (await runStatus()).join('\n');
    expect(plain).toContain(`pixel_7 (API 30) on mini${selected === 'auto' ? ' (auto: load 3.1/core here)' : ''}`);
    expect(android.host.selected).toBe(selected);
    expect(android.host.reason).toBe(selected === 'auto' ? 'load 3.1/core here' : undefined);
    expect(plain).toContain('agent: stim agent-device');
    for (const output of [JSON.stringify(payload), plain]) {
      expect(output).not.toContain('stim-private-host');
      expect(output).not.toContain('emulator-5554');
    }
  },
);

test('status emits one archive payload and links earlier runs to a live environment', async () => {
  const { archiveWorkspace } = await import('../archive.ts');
  const root = '/proj/archive-test';
  process.env.STIM_ARCHIVE_ENABLED = 'true';
  try {
    saveConfig(makeConfig({ projects: { [root]: {} } }));
    ensureWorkspaceStorage(root);
    writeFileSync(workspaceStateFile(root), '{}');
    await archiveWorkspace(root, 'worktree-remove');
    const payload = await runStatusJson();
    expect(payload.archived).toHaveLength(1);
    expect(payload.archived[0]).toMatchObject({ projectRoot: root, replacedBy: root, removedBy: 'worktree-remove' });
    expect(payload.archivedUsage.count).toBe(1);
    expect(payload.archivedUsage.bytes).toBeGreaterThan(0);
    expect((await runStatus()).filter((line) => line.startsWith('Archived:'))).toEqual([
      expect.stringContaining('Archived: 1 workspace, '),
    ]);
  } finally {
    delete process.env.STIM_ARCHIVE_ENABLED;
  }
});

test.each([undefined, 'reclaimed for a waiting run' as const, "Metro's idle stop" as const])(
  'status displays idle shutdown reason %s and includes it in JSON',
  async (reason) => {
    const root = join(tmpHome, 'idle-project');
    mkdirSync(root);
    saveConfig(
      makeConfig({
        projects: { [root]: { label: 'idle-project', platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } } } },
      }),
    );
    const record = { at: '2026-10-07T12:00:00.000Z', idleMinutes: 14, ...(reason ? { reason } : {}) };
    writeWorkspaceState(root, { deviceIdleShutdowns: { ios: record } });
    const lines = await runStatus();
    const line = lines.find((entry) => entry.includes('shut down after 14m idle'));
    expect(line).toBeDefined();
    expect(line).toContain(
      reason === 'reclaimed for a waiting run'
        ? 'reclaimed for a waiting run'
        : reason === "Metro's idle stop"
          ? "with Metro's idle stop; idle.minutes"
          : 'idle.minutes',
    );
    const payload = await runStatusJson();
    expect(
      payload.environments.find((workspace: { path: string }) => workspace.path === root)?.ios?.idleShutdown,
    ).toEqual(record);
  },
);

describe('status reads the shared device listing', () => {
  const listingFile = () => join(tmpHome, 'device-listing.json');
  const iosProjects = {
    '/proj/a': { label: 'agent-1', platforms: { ios: { deviceUdid: 'UDID-ABC', owned: true } } },
    '/proj/b': { label: 'agent-2', platforms: { ios: { deviceUdid: 'UDID-DEF', owned: true } } },
  };
  const emulatorProject = {
    '/proj/e': { label: 'agent-3', platforms: { android: { avdName: 'stim-app', owned: true, consolePort: 5554 } } },
  };
  const adbWith = (ports: number[]) => ({
    emulators: ports.map((consolePort) => ({ serial: `emulator-${consolePort}`, consolePort })),
    physical: [],
    unhealthy: [],
  });

  async function statusWithListing(
    listing: ((sims: IosSimRecord[]) => string) | null,
    projects: Record<string, ProjectRecord> = iosProjects,
  ) {
    saveConfig(makeConfig({ version: 2, concurrency: { maxDevices: 3 }, projects }));
    setBootedSims(null);
    const base = getExecutor();
    const listings: string[] = [];
    const adbCalls: string[] = [];
    setExecutor({
      ...base,
      runFileAsync: async (file, args = [], options) => {
        if (args.join(' ').includes('simctl list devices --json')) listings.push(args.join(' '));
        if (args.join(' ') === 'devices') {
          adbCalls.push(file);
          return 'List of devices attached\nemulator-5554\tdevice\n';
        }
        return (await base.runFileAsync?.(file, args, options)) ?? '';
      },
    });
    const sims = await listAllIosSimsAsync();
    listings.length = 0;
    rmSync(listingFile(), { force: true });
    if (listing) writeFileSync(listingFile(), listing(sims));
    return { payload: await runStatusJson(), listings, adbCalls };
  }

  const file = (record: object) => (sims: IosSimRecord[]) =>
    JSON.stringify({ schema: 1, listedAt: Date.now(), sims, adb: null, ...record });
  const fresh = file({});

  test('a fresh listing answers the simulator state and device slots without running simctl, and the payload is unchanged', async () => {
    const own = await statusWithListing(null);
    expect(own.listings).toHaveLength(1);
    expect(own.payload.capacity.devices.inUse).toBe(2);

    const shared = await statusWithListing(fresh);
    expect(shared.listings).toEqual([]);
    expect(shared.payload).toEqual(own.payload);
  });

  test('a fresh listing that lacks a recorded simulator is not used, so a simulator created after it is not reported missing', async () => {
    const result = await statusWithListing((sims) => file({ sims: sims.slice(0, 1) })(sims));
    expect(result.listings).toHaveLength(1);
    expect(result.payload.capacity.devices.inUse).toBe(2);
    expect(result.payload.environments.map((env: { ios: { state: string } }) => env.ios.state)).toEqual([
      'Booted',
      'Booted',
    ]);
  });

  test.each([
    ['stale', (sims: IosSimRecord[]) => JSON.stringify({ schema: 1, listedAt: Date.now() - 30_000, sims, adb: null })],
    ['corrupt', () => '{"schema":1,"listedAt":'],
    ['older schema', (sims: IosSimRecord[]) => JSON.stringify({ listedAt: Date.now(), sims, adb: null })],
    ['missing', null],
  ])('a %s listing makes status list the devices itself', async (_name, listing) => {
    const result = await statusWithListing(listing);
    expect(result.listings).toHaveLength(1);
    expect(result.payload.capacity.devices.inUse).toBe(2);
  });

  test.each([
    ['carries the emulator listing', file({ adb: adbWith([5554]) }), 0],
    ['carries no emulator listing', fresh, 1],
    ['does not list a recorded owned emulator', file({ adb: adbWith([5556]) }), 1],
  ])(
    'a fresh listing that %s is used for the emulators only when it covers the recorded ones',
    async (_name, listing, adbRuns) => {
      const result = await statusWithListing(listing, emulatorProject);
      expect(result.listings).toEqual([]);
      expect(result.adbCalls).toHaveLength(adbRuns);
      expect(result.payload.capacity.devices.inUse).toBe(3);
    },
  );
});

test('status reports a runaway Apple service with the helper setup command in plain and JSON output', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  saveTwoSimProjects();
  setBootedSims(
    `${TWO_SIMS_PS}\n123 1 1024 198.0 ${START} /usr/libexec/PerfPowerServices\n124 1 1024 200.0 ${START} /tmp/PerfPowerServices`,
  );
  expect((await runStatus()).some((line) => line.includes('Apple service PerfPowerServices'))).toBe(false);
  expect((await runStatusJson()).appleServices.warnings).toEqual([]);
  const file = daemonSnapshotFile();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      intervalMs: 60_000,
      tickAt: new Date().toISOString(),
      measurement: {
        appleServices: {
          helper: 'not registered',
          warnings: [
            {
              name: 'PerfPowerServices',
              pid: 123,
              cpu: 198,
              rss: 1024,
              commands: ['stim service install --helper'],
            },
          ],
          restarts: [],
        },
      },
    }),
  );
  const lines = await runStatus();
  assert(
    lines.some(
      (line) =>
        line.includes('Apple service PerfPowerServices (pid 123)') && line.includes('stim service install --helper'),
    ),
  );
  assert(!lines.some((line) => line.startsWith('Apple service') && line.includes('kill')));
  assert(!lines.some((line) => line.includes('Apple service PerfPowerServices (pid 124)')));
  const payload = await runStatusJson();
  expect(payload.appleServices.warnings).toEqual([
    expect.objectContaining({
      name: 'PerfPowerServices',
      pid: 123,
      commands: ['stim service install --helper'],
    }),
  ]);
});

test('idle status uses stimd observations without another process listing and discards stale warnings', async () => {
  const file = daemonSnapshotFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const snapshot = {
    version: 1,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    intervalMs: 60_000,
    tickAt: new Date().toISOString(),
    measurement: {
      appleServices: {
        helper: 'not registered',
        warnings: [
          {
            name: 'PerfPowerServices',
            pid: 123,
            cpu: 198,
            rss: 1024,
            commands: ['stim service install --helper'],
          },
        ],
        restarts: [],
      },
    },
  };
  writeFileSync(file, JSON.stringify(snapshot));
  const calls: string[] = [];
  setBootedSims('', calls, 'Shutdown');
  expect((await runStatusJson()).appleServices.warnings[0].pid).toBe(123);
  expect(calls).not.toContain('ps');
  snapshot.tickAt = new Date(Date.now() - 11 * 60_000).toISOString();
  writeFileSync(file, JSON.stringify(snapshot));
  expect((await runStatusJson()).appleServices.warnings).toEqual([]);
});

test.each([
  ['missing', undefined, false],
  ['stale', { at: Date.now() - 180_000, ok: true }, false],
  ['failed', { at: Date.now(), ok: false, error: 'sample log write failed' }, false],
  ['fresh', { at: Date.now(), ok: true }, true],
] as const)(
  'registered helper with %s heartbeat suppresses runaway advice only when healthy',
  async (_name, heartbeat, healthy) => {
    vi.stubEnv('HOME', tmpHome);
    const executable = join(tmpHome, 'Applications', 'Stim Host.app', 'Contents', 'MacOS', 'stim-host');
    mkdirSync(join(executable, '..'), { recursive: true });
    writeFileSync(executable, '');
    vi.spyOn(helperState, 'readHelperHeartbeat').mockReturnValue(heartbeat);
    saveTwoSimProjects();
    setBootedSims(`${TWO_SIMS_PS}\n123 1 1024 198.0 ${START} /usr/libexec/PerfPowerServices`);
    const registration = vi.fn<() => Promise<string>>(async () => '{"state":"registered"}');
    const withRegistration = () => {
      const previous = getExecutor();
      setExecutor({
        ...previous,
        async runFileAsync(file, args, options) {
          return file === executable ? registration() : previous.runFileAsync(file, args, options);
        },
      });
    };
    withRegistration();
    const file = daemonSnapshotFile();
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        intervalMs: 60_000,
        tickAt: new Date().toISOString(),
        measurement: {
          appleServices: {
            helper: 'registered',
            warnings: [
              {
                name: 'PerfPowerServices',
                pid: 123,
                cpu: 198,
                rss: 1024,
                commands: ['stim service install --helper'],
              },
            ],
            restarts: [],
          },
        },
      }),
    );
    const lines = await runStatus();
    expect(lines.some((line) => line.includes('stim service install --helper'))).toBe(!healthy);
    expect(lines.some((line) => line.includes('registered but not running/healthy'))).toBe(!healthy);
    expect(lines.join('\n')).toContain(heartbeat && 'error' in heartbeat ? heartbeat.error : '');
    const payload = await runStatusJson();
    expect(payload.appleServices.helper).toBe('registered');
    expect(payload.appleServices.warnings).toHaveLength(healthy ? 0 : 1);
    const calls: string[] = [];
    setBootedSims('', calls, 'Shutdown');
    withRegistration();
    expect((await runStatusJson()).appleServices.warnings).toHaveLength(healthy ? 0 : 1);
    expect(calls).not.toContain('ps');
    expect(registration).toHaveBeenCalledTimes(healthy ? 1 : 3);
  },
);

test('non-macOS service status omits the helper line and preserves its JSON OS state', async () => {
  vi.stubEnv('HOME', tmpHome);
  const bin = join(tmpHome, 'service-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nprintf "LoadState=not-found\\n"\n');
  chmodSync(join(bin, 'systemctl'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await runCli(service, ['status'], { version: '1' });
  expect(log.mock.calls.flat().join('\n')).not.toContain('Runaway service helper:');
  log.mockClear();
  await runCli(service, ['status', '--json'], { version: '1' });
  expect(log.mock.calls).toHaveLength(1);
  expect(JSON.parse(String(log.mock.calls[0]?.[0])).helper).toBe('unavailable on this OS');
});
