import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { deviceLeasePath } from '../engine/device-lease.ts';
import { workspaceId, workspaceStateDir } from '@stim-cli/core';
import { captureProcessIdentity, captureProcessToken } from '@stim-cli/core/process-identity';
import {
  readAgentSnapshot,
  workspaceAgentDeviceDir,
  workspaceAgentDeviceWebDir,
  workspaceLogsDir,
} from '@stim-cli/core/state';

const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));

const FAKE_AGENT_DEVICE = `
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
const log = (name, value) => appendFileSync(join(process.env.STIM_HOME, name), value + '\\n');
if (args[0] === 'open' && args[1] === '--help') {
  log('probes', 'probe');
  if (process.env.PROBE_FAIL) process.exit(1);
  process.stdout.write(process.env.ATTACH ? 'a plain open attaches without a restart' : 'open <package>');
  process.exit(0);
}
if (args[0] === 'daemon' && process.env.ENGINE_PID) {
  process.kill(Number(process.env.ENGINE_PID),0);
  log('stops',JSON.stringify(args));
  process.exit(0);
}
if (args[0] === 'open') {
  if (process.env.ATTACH) log('routing',JSON.stringify({
    state:process.env.AGENT_DEVICE_STATE_DIR,
    url:process.env.AGENT_DEVICE_DAEMON_BASE_URL,
    token:process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN,
    launch:process.env.AGENT_DEVICE_LAUNCH_URL,
    config:process.env.AGENT_DEVICE_CONFIG,
  }));
  log('opens', JSON.stringify(process.env.AGENT_DEVICE_RELAUNCH === 'false' ? args : [...args, 'relaunch from config']));
  writeFileSync(join(process.env.STIM_HOME, 'opened'), '');
  process.stdout.write('opened: a snapshot of the app\\n');
  process.exit(0);
}
if (args[0] === 'tap' || args[0] === 'batch') {
  log('taps', JSON.stringify(args));
  if (!existsSync(join(process.env.STIM_HOME, 'opened'))) {
    process.stdout.write(JSON.stringify({ success: false, error: { code: process.env.LOST_AS_LEASE ? 'INVALID_ARGS' : 'SESSION_NOT_FOUND' } }) + '\\n');
    process.stderr.write(process.env.LOST_AS_LEASE ? 'Error (INVALID_ARGS): No active proxy device lease for this session; run open first.\\n' : 'Error (SESSION_NOT_FOUND): iOS snapshot requires an active app session on the target device. Run open first\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ success: true }) + '\\n');
  process.exit(0);
}
if (args[0] === 'snapshot') {
  if (process.env.STALE && !existsSync(join(process.env.STIM_HOME, 'opened'))) {
    process.stdout.write(JSON.stringify({error:{reason:'android_apksim_attachment_stale'}}));
    process.exit(1);
  }
  if (process.env.LOSE_SNAPSHOT && !existsSync(join(process.env.STIM_HOME, 'opened'))) {
    process.stdout.write(JSON.stringify({ success: false, error: { code: 'SESSION_NOT_FOUND' } }) + '\\n');
    process.stderr.write('Error (SESSION_NOT_FOUND): iOS snapshot requires an active app session on the target device. Run open first\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ nodes: [{ ref: 'e2', rect: { x: 100, y: 200, width: 200, height: 100 } }], viewport: { width: 400, height: 800 } }) + '\\n');
  process.exit(0);
}
if (args[0] === 'die') process.kill(process.pid, 'SIGTERM');
if (args[0] === 'daemon') {
  log('daemons', JSON.stringify(args));
  process.exit(0);
}
if (args[0] === 'press' && process.env.AGENT_DEVICE_STATE_DIR) {
  const session = args[args.indexOf('--session') + 1];
  const dir = join(process.env.AGENT_DEVICE_STATE_DIR, 'sessions', session);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'events.ndjson'), JSON.stringify({ version: 1, ts: new Date().toISOString(), session, kind: 'action.recorded', command: 'press', details: { x: 200, y: 250 } }) + '\\n');
}
process.stdout.write(JSON.stringify({ argv: args, stateDir: process.env.AGENT_DEVICE_STATE_DIR ?? null, ...(process.env.AGENT_DEVICE_MACOS_APP_BACKEND ? { macosBackend: process.env.AGENT_DEVICE_MACOS_APP_BACKEND } : {}), ...(process.env.AGENT_BROWSER_CDP ? { cdp: process.env.AGENT_BROWSER_CDP } : {}), ...(process.env.AGENT_BROWSER_EXECUTABLE_PATH ? { browser: process.env.AGENT_BROWSER_EXECUTABLE_PATH } : {}), ...(process.env.AGENT_DEVICE_CONFIG ? { config: process.env.AGENT_DEVICE_CONFIG } : {}) }));
process.stderr.write('agent-device stderr\\n');
process.exit(3);
`;

let home: string;
let app: string;
let bin: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-device-cli-')));
  app = join(home, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 2,
      projects: { [app]: { metroPort: 8082, platforms: { ios: { deviceUdid: 'SIM-1', owned: true } } } },
      repos: {},
    }),
  );
  mkdirSync(join(home, 'agent-device', 'bin'), { recursive: true });
  writeFileSync(join(home, 'agent-device', 'package.json'), JSON.stringify({ version: '0.21.47' }));
  bin = join(home, 'agent-device', 'bin', 'agent-device.mjs');
  writeFileSync(bin, FAKE_AGENT_DEVICE);
  vi.stubEnv('STIM_HOME', home);
  const logs = workspaceLogsDir(app);
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'build.ndjson'), '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const runCli = (args: string[], cwd = app, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, STIM_HOME: home, STIM_AGENT_DEVICE_BIN: bin, STIM_DAEMON: 'off', ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
const run = (args: string[], cwd = app, env: NodeJS.ProcessEnv = {}) => runCli(['agent-device', ...args], cwd, env);

test('runs the committed agent-device relative to the app from a nested directory', () => {
  const subdir = join(app, 'src');
  mkdirSync(subdir);
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ agentDeviceBin: '../agent-device/bin/agent-device.mjs' }));
  const result = run(['press', '@e2', '--json'], subdir, { STIM_AGENT_DEVICE_BIN: undefined });
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout).stateDir).toBe(workspaceAgentDeviceDir(app));
});

test('a missing project binary refuses even with a fixed install, unless the environment overrides it', () => {
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ agentDeviceBin: 'missing' }));
  const fixed = join(home, '.local', 'bin');
  mkdirSync(fixed, { recursive: true });
  writeFileSync(join(fixed, 'agent-device'), '#!/bin/sh\necho 0.22.11\n', { mode: 0o755 });
  const result = run(['snapshot', '--json'], app, { HOME: home, STIM_AGENT_DEVICE_BIN: undefined });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    message: expect.stringContaining(join(app, 'missing')),
    remedy: expect.stringContaining('agentDeviceBin'),
  });
  expect(run(['snapshot', '--json']).status).toBe(0);
});

test("passes agent-device's stdout, stderr and exit code through, with the workspace's device injected", () => {
  const result = run(['press', '@e2', '--json']);
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout)).toEqual({
    argv: ['press', '@e2', '--json', '--platform', 'ios', '--udid', 'SIM-1', '--session', 'stim-default-ios'],
    stateDir: workspaceAgentDeviceDir(app),
  });
  expect(result.stderr).toContain('agent-device stderr');
});

test('tees a JSON snapshot byte for byte and keeps its tree for later outlines', () => {
  const result = run(['snapshot', '-i', '--json']);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(
    `${JSON.stringify({ nodes: [{ ref: 'e2', rect: { x: 100, y: 200, width: 200, height: 100 } }], viewport: { width: 400, height: 800 } })}\n`,
  );
  expect(readAgentSnapshot(app, 'stim-default-ios')).toEqual({
    viewport: { width: 400, height: 800 },
    nodes: [{ ref: 'e2', rect: { x: 100, y: 200, width: 200, height: 100 } }],
  });
});

test('refuses boot and a foreign device with one JSON payload, without running agent-device', () => {
  for (const args of [
    ['boot', '--json'],
    ['press', '@e1', '--udid', 'OTHER', '--json'],
  ]) {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ code: 'STIM_BAD_ARG' });
    expect(result.stderr).not.toContain('agent-device stderr');
  }
  expect(existsSync(join(workspaceAgentDeviceDir(app), 'sessions'))).toBe(false);
});

function addApkSim(fields = {}) {
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ android: { runtime: 'apksim' } }));
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  config.projects[app].apksim = { name: 'stim-012345abcdef', owned: true, appId: 'dev.fixture', ...fields };
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
}

test('status reports the APKSim daemon directory for direct calls', { timeout: 30000 }, () => {
  const directory = join(home, '.apksim', 'run', 'stim-012345abcdef');
  addApkSim({ directory });
  const status = runCli(['status', '--current', '--json'], app, { HOME: home });
  expect(JSON.parse(status.stdout).environments[0].agentDevice.stateDir).toBe(join(directory, 'agent-device'));
});

test('an idle APKSim session goes through revive before dispatch', { timeout: 30000 }, () => {
  addApkSim({ directory: join(home, '.apksim', 'run', 'stim-012345abcdef') });
  mkdirSync(workspaceStateDir(app), { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      devServerStop: { at, reason: 'idle', idleMinutes: 15 },
      launches: {
        android: {
          deviceId: 'apksim:stim-012345abcdef',
          appId: 'dev.fixture',
          metroPort: 8082,
          release: false,
          launchedAt: at,
        },
      },
    }),
  );
  const result = run(['snapshot', '--platform', 'android', '--json'], app, { ATTACH: '1', HOME: home });
  expect(JSON.parse(result.stdout).code).toBe('STIM_DEVICE_LOST');
  expect(existsSync(join(home, 'opens'))).toBe(false);
});

test('APKSim refuses open and close with stock agent-device', { timeout: 30000 }, () => {
  addApkSim();
  expect(run(['open', '--help']).stdout).toBe('open <package>');
  const failed = run(['open', 'dev.fixture', '--platform', 'android', '--json'], app, { PROBE_FAIL: '1' });
  expect(JSON.parse(failed.stdout).message).toContain('Could not check');
  const setup = run(['web', 'setup', '--json']);
  expect(setup.stdout + setup.stderr).not.toContain('cannot attach');
  expect(run(['snapshot', '--platform', 'ios']).status).toBe(0);
  for (const command of ['open', 'close']) {
    const result = run([command, 'dev.fixture', '--platform', 'android', '--json']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: 'STIM_NO_DEVICE',
      message: expect.stringContaining('cannot attach'),
      remedy: expect.stringMatching(/stim device.*stim android/),
    });
    expect(result.stderr).not.toContain('agent-device stderr');
  }
  rmSync(join(app, '.stim.json'));
  expect(run(['snapshot']).status).toBe(0);
});

test('APKSim refuses lifecycle changes and an unverified app even with attach support', { timeout: 30000 }, () => {
  addApkSim();
  const android = (...args: string[]) => run([...args, '--platform', 'android', '--json'], app, { ATTACH: '1' });
  for (const args of [
    ['open', 'other.package'],
    ['open', 'dev.fixture', 'exp://localhost'],
    ['open', 'dev.fixture', '--relaunch'],
    ['relaunch', 'dev.fixture'],
    ['install', 'a.apk'],
  ]) {
    expect(JSON.parse(android(...args).stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('stim android'),
    });
  }
  expect(JSON.parse(android('open', 'dev.fixture').stdout)).toMatchObject({
    code: 'STIM_NO_DEVICE',
    remedy: 'Run stim android, then retry.',
  });
  expect(existsSync(join(home, 'opens'))).toBe(false);
});

test.skipIf(process.platform !== 'darwin')(
  'APKSim verifies the engine and reattaches to the same serial after replacement',
  { timeout: 30000 },
  async ({ onTestFinished }) => {
    const short = mkdtempSync('/private/tmp/stim-ad-');
    const name = 'stim-012345abcdef';
    const directory = join(short, '.apksim', 'run', name);
    mkdirSync(directory, { recursive: true });
    recordCreatedDevice('apksim', directory);
    const child = spawn(
      process.execPath,
      [
        '-e',
        "require('node:net').createServer().listen(process.argv[1], () => console.log('ready'))",
        join(directory, 'control.sock'),
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    onTestFinished(() => {
      child.kill();
      rmSync(short, { recursive: true, force: true });
    });
    await once(child.stdout, 'data');
    const pid = child.pid;
    if (!pid) throw new Error('APKSim fixture did not start');
    const identity = captureProcessIdentity(pid);
    if (!identity.ok) throw new Error(identity.reason);
    const owner = { pid, processToken: identity.token };
    const env = {
      HOME: short,
      ATTACH: '1',
      AGENT_DEVICE_DAEMON_BASE_URL: 'https://example.invalid',
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'fixture',
      AGENT_DEVICE_LAUNCH_URL: 'exp://localhost',
      AGENT_DEVICE_CONFIG: 'foreign.json',
    };
    const record = { directory, inode: lstatSync(directory).ino, engine: owner, supervisor: owner, resumed: true };
    const other = captureProcessIdentity(process.pid);
    if (!other.ok) throw new Error(other.reason);
    addApkSim({ ...record, engine: { pid: process.pid, processToken: other.token } });
    expect(JSON.parse(run(['open', 'dev.fixture', '--platform', 'android', '--json'], app, env).stdout)).toMatchObject({
      code: 'STIM_NO_DEVICE',
      message: expect.stringContaining('Cannot verify'),
    });
    addApkSim(record);
    mkdirSync(workspaceStateDir(app), { recursive: true });
    writeFileSync(
      join(workspaceStateDir(app), 'state.json'),
      JSON.stringify({
        launches: {
          android: {
            appId: 'dev.fixture',
            deviceId: 'apksim:' + name,
            metroPort: 8082,
            release: false,
            launchedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const result = run(['snapshot', '--platform', 'android', '--json'], app, { ...env, STALE: '1' });
    expect(result.status).toBe(0);
    const state = join(directory, 'agent-device');
    expect(JSON.parse(readFileSync(join(home, 'routing'), 'utf8'))).toEqual({
      state,
      config: join(workspaceAgentDeviceDir(app), 'stim-config.json'),
    });
    expect(readFileSync(join(home, 'probes'), 'utf8').trim()).toBe('probe');
    expect(JSON.parse(readFileSync(join(home, 'opens'), 'utf8'))).toEqual([
      'open',
      'dev.fixture',
      '--platform',
      'android',
      '--serial',
      'apksim:' + name,
      '--session',
      'stim-default-android',
    ]);
    writeFileSync(bin, FAKE_AGENT_DEVICE);
    const stock = run(['snapshot', '--platform', 'android', '--json'], app, { HOME: short });
    expect(JSON.parse(stock.stdout).message).toContain('cannot attach');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'daemon.json'), '{}');
    const config = join(home, 'config.json');
    const project = JSON.parse(readFileSync(config, 'utf8')).projects[app];
    writeFileSync(config, JSON.stringify({ version: 2, projects: { [app]: { apksim: project.apksim } }, repos: {} }));
    const stop = spawn(process.execPath, [cli, 'stop'], {
      cwd: app,
      env: { ...process.env, HOME: short, STIM_AGENT_DEVICE_BIN: bin, STIM_DAEMON: 'off', ENGINE_PID: String(pid) },
      stdio: 'ignore',
    });
    expect(await once(stop, 'exit')).toEqual([0, null]);
    const stopped = run(['snapshot', '--platform', 'android', '--json'], app, env);
    expect(JSON.parse(stopped.stdout).remedy).toBe('Run stim android, then retry.');
    expect(JSON.parse(readFileSync(join(home, 'stops'), 'utf8'))).toEqual([
      'daemon',
      'stop',
      '--state-dir',
      state,
      '--clean',
    ]);
  },
);

test('a leased Android phone stays selectable with APKSim in the default slot', () => {
  addApkSim();
  const lease = { id: 'PHONE', token: 'fixture' };
  mkdirSync(join(home, 'device-locks'), { recursive: true });
  writeFileSync(
    deviceLeasePath('android', lease.id),
    JSON.stringify({ ...lease, version: 1, platform: 'android', holder: app, expiresAt: '2099-01-01T00:00:00.000Z' }),
  );
  mkdirSync(workspaceStateDir(app), { recursive: true });
  writeFileSync(join(workspaceStateDir(app), 'state.json'), JSON.stringify({ deviceLeases: { android: lease } }));
  const result = run(['snapshot', '--platform', 'android', '--serial', 'PHONE']);
  expect(result.status).toBe(0);
});

test('agent-device --help needs no workspace', () => {
  const result = run(['--help'], home);
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout)).toEqual({ argv: ['--help'], stateDir: null });
});

test.skipIf(process.platform === 'win32')(
  'an agent-device killed by a signal exits with 128 plus the signal, as a shell reports it (Windows has no POSIX signals, process.kill ends the child with code 1; skipped on win32)',
  () => {
    expect(run(['die']).status).toBe(143);
  },
);

test.skipIf(process.platform === 'win32')(
  'drives a local macOS app with AGENT_DEVICE_MACOS_APP_BACKEND=native, isolated bundleId, and stateDir',
  () => {
    const identity = captureProcessIdentity(process.pid);
    if (!identity.ok) throw new Error(identity.reason);
    mkdirSync(workspaceStateDir(app), { recursive: true });
    writeFileSync(
      join(workspaceStateDir(app), 'state.json'),
      JSON.stringify({
        macos: {
          launchId: 'launch-1',
          arguments: [],
          product: 'Fixture',
          bundle: '/app/Fixture.app',
          bundleId: 'dev.stim.fixture.abc123',
          executable: '/app/Fixture.app/Contents/MacOS/Fixture',
          app: { pid: process.pid, processToken: identity.token, startedAtMicros: Date.now() * 1000 },
          build: { state: 'ok', startedAt: '2026-12-12T00:00:00Z' },
        },
      }),
    );

    addApkSim();
    const openRes = run(['--platform', 'macos', 'open']);
    expect(openRes.status).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'opens'), 'utf8'))).toEqual([
      'open',
      'dev.stim.fixture.abc123',
      '--platform',
      'macos',
      '--surface',
      'app',
      '--session',
      'stim-default-macos',
      'relaunch from config',
    ]);

    const probe = run(['--platform', 'macos', 'press', '@e1']);
    expect(probe.status).toBe(3);
    expect(JSON.parse(probe.stdout)).toMatchObject({
      argv: ['press', '@e1', '--platform', 'macos', '--session', 'stim-default-macos'],
      stateDir: workspaceAgentDeviceDir(app),
      macosBackend: 'native',
    });

    const foreign = run(['--platform', 'macos', 'open', 'com.apple.Finder', '--json']);
    expect(foreign.status).toBe(1);
    expect(JSON.parse(foreign.stdout)).toMatchObject({ code: 'STIM_BAD_ARG' });
  },
  60_000,
);

const recordLaunch = (deviceId: string) => {
  mkdirSync(workspaceStateDir(app), { recursive: true });
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      launches: {
        ios: {
          appId: 'com.example.app',
          deviceId,
          metroPort: 8082,
          release: false,
          launchedAt: '2026-12-08T00:00:00.000Z',
        },
      },
    }),
  );
};

/** A PATH whose `xcrun simctl spawn <udid> launchctl list` lists the app as running unless APP_STOPPED is set. */
const fakeXcrunPath = () => {
  const dir = join(home, 'fake-bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'xcrun'),
    '#!/bin/sh\n[ -n "$APP_STOPPED" ] || echo "4242\t0\tUIKitApplication:com.example.app[ab12][rb-legacy]"\n',
    { mode: 0o755 },
  );
  return `${dir}:${process.env.PATH}`;
};

describe.skipIf(process.platform === 'win32')('local reopen', () => {
  test('a first snapshot with no session opens the running app the workspace launched there and runs again', () => {
    recordLaunch('SIM-1');
    const result = run(['snapshot', '-i', '--json'], app, { LOSE_SNAPSHOT: '1', PATH: fakeXcrunPath() });
    expect(result.status).toBe(0);
    const snapshot = {
      nodes: [{ ref: 'e2', rect: { x: 100, y: 200, width: 200, height: 100 } }],
      viewport: { width: 400, height: 800 },
    };
    expect(result.stdout).toBe(`${JSON.stringify(snapshot)}\n`);
    expect(result.stderr).toContain('opening com.example.app');
    expect(JSON.parse(readFileSync(join(home, 'opens'), 'utf8'))).toEqual([
      'open',
      'com.example.app',
      '--platform',
      'ios',
      '--udid',
      'SIM-1',
      '--session',
      'stim-default-ios',
    ]);
    expect(readAgentSnapshot(app, 'stim-default-ios')).toEqual({ viewport: snapshot.viewport, nodes: snapshot.nodes });
  });

  test.each([
    ['no launch is recorded', null, [], {}],
    ['the recorded launch was on another simulator', 'SIM-OLD', [], {}],
    [
      'the app is not running, so open would cold start it without its launch arguments',
      'SIM-1',
      [],
      { APP_STOPPED: '1' },
    ],
    ['the agent names another state directory', 'SIM-1', ['--state-dir', '/elsewhere'], {}],
    [
      'the environment points agent-device at another daemon',
      'SIM-1',
      [],
      { AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:9' },
    ],
  ])('the session is not opened again when %s', (_case, deviceId, extra, env) => {
    if (deviceId) recordLaunch(deviceId);
    const result = run(['tap', '@e1', ...extra], app, { PATH: fakeXcrunPath(), ...env });
    expect(result.status).toBe(1);
    expect(existsSync(join(home, 'opens'))).toBe(false);
  });
});

test.skipIf(process.platform === 'win32')(
  "drives the owned Chrome page through the web state directory, whose daemon is restarted when it may hold another browser's port (process identity is POSIX-only; skipped on win32)",
  async () => {
    const http = createHttpServer((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/owned` }));
    });
    const devtools = new WebSocketServer({ server: http, path: '/devtools/browser/owned' });
    devtools.on('connection', (socket) =>
      socket.on('message', (raw) => {
        const { id, method }: { id: number; method: string } = JSON.parse(String(raw));
        const result =
          method === 'Target.getTargets'
            ? { targetInfos: pages.map((targetId) => ({ targetId, type: 'page' })) }
            : { processInfo: [{ type: 'browser', id: chromePid }] };
        socket.send(JSON.stringify({ id, result }));
      }),
    );
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    onTestFinished(() => {
      devtools.close();
      http.close();
    });
    const address = http.address();
    if (!address || typeof address !== 'object') throw new Error('the DevTools fixture has no port');
    const port = address.port;
    let chromePid = process.pid;
    let pages = ['PAGE'];
    const processToken = captureProcessToken(process.pid);
    if (!processToken) throw new Error('the test process has no process token');
    const owner = { pid: process.pid, processToken };
    mkdirSync(workspaceStateDir(app), { recursive: true });
    writeFileSync(
      join(workspaceStateDir(app), 'state.json'),
      JSON.stringify({
        web: {
          ...owner,
          chromeProcess: owner,
          chrome: '/Chrome',
          cdpPort: port,
          profile: join(home, 'profile'),
          url: 'http://localhost:8900/',
          targetId: 'PAGE',
        },
      }),
    );
    const runAsync = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const child = spawn(process.execPath, [cli, 'agent-device', ...args], {
        cwd: app,
        env: { ...process.env, STIM_HOME: home, STIM_AGENT_DEVICE_BIN: bin, STIM_DAEMON: 'off', ...env },
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
      await once(child, 'close');
      return JSON.parse(stdout);
    };
    const dir = workspaceAgentDeviceWebDir(app);
    addApkSim();
    const page = ['click', '@e4', '--platform', 'web', '--json'];
    expect(await runAsync(page)).toMatchObject({ code: 'STIM_NO_DEVICE' });
    mkdirSync(join(dir, 'tools', 'agent-browser', '0.39.0'), { recursive: true });
    expect(await runAsync(page)).toMatchObject({ code: 'STIM_NO_DEVICE' });
    expect(existsSync(join(home, 'daemons'))).toBe(false);

    writeFileSync(join(dir, 'tools', 'agent-browser', '0.39.0', 'manifest.json'), '{}');
    writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, processStartTime: 'unknown' }));
    writeFileSync(join(dir, 'stim-cdp-endpoint'), 'ws://127.0.0.1:9444/devtools/browser/earlier\n');
    for (let i = 0; i < 2; i++) {
      const result = await runAsync(page, { AGENT_BROWSER_CDP: '9444', AGENT_BROWSER_EXECUTABLE_PATH: '/other' });
      expect(result).toEqual({
        argv: [
          'click',
          '@e4',
          '--json',
          '--platform',
          'web',
          '--session',
          `stim-default-web-${workspaceId(app).slice(0, 8)}`,
        ],
        stateDir: dir,
        config: join(dir, 'stim-config.json'),
        cdp: `ws://127.0.0.1:${port}/devtools/browser/owned`,
      });
    }
    expect(readFileSync(join(home, 'daemons'), 'utf8').trim().split('\n')).toEqual([
      JSON.stringify(['daemon', 'stop', '--state-dir', dir]),
    ]);

    pages = ['PAGE', 'POPUP'];
    expect(await runAsync(page)).toMatchObject({
      code: 'STIM_NO_DEVICE',
      message: expect.stringContaining('1 more tab'),
    });
    pages = ['PAGE'];
    chromePid = process.pid + 1;
    expect(await runAsync(page)).toMatchObject({ code: 'STIM_NO_DEVICE' });
  },
  60_000,
);

test('stim agent-device verifies a live DeviceRouter cloud binding and pins the recorded AGENT_DEVICE_STATE_DIR', () => {
  const drBin = join(home, 'agent-device', 'bin', 'devicerouter-fake.mjs');
  writeFileSync(
    drBin,
    `import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
appendFileSync(join(process.env.STIM_HOME, 'dr-invocations'), JSON.stringify({ args, stateDir: process.env.AGENT_DEVICE_STATE_DIR ?? null }) + '\\n');
if (args[0] === 'connection' && args[1] === 'status') {
  if (process.env.FAKE_CONNECTED === '1') {
    process.stdout.write(JSON.stringify({ success: true, data: { connected: true, cloudSessionId: 'dr-live-99', deadlineAt: '2099-01-01T00:00:00.000Z' } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ success: true, data: { connected: false, session: args[3] ?? '' } }) + '\\n');
  }
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ok: true, args, stateDir: process.env.AGENT_DEVICE_STATE_DIR ?? null }) + '\\n');
`,
  );
  const stateDir = workspaceStateDir(app);
  mkdirSync(stateDir, { recursive: true });
  const recordedStateDir = join(home, 'recorded-dr-state');
  const callerStateDir = join(home, 'wrong-caller-state');
  const sessionName = `stim-dr-${workspaceId(app)}-ios`;
  writeFileSync(
    join(stateDir, 'state.json'),
    JSON.stringify({
      remoteDevice: {
        backend: 'devicerouter',
        platform: 'ios',
        sessionId: 'dr-live-99',
        sessionName,
        stateDir: recordedStateDir,
        startedAt: new Date().toISOString(),
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    }),
  );

  const disconnected = run(['open', 'com.demo.app', '--json'], app, {
    STIM_AGENT_DEVICE_BIN: drBin,
    AGENT_DEVICE_STATE_DIR: callerStateDir,
    FAKE_CONNECTED: '0',
  });
  expect(disconnected.status).toBe(1);
  expect(JSON.parse(disconnected.stdout)).toMatchObject({ code: 'STIM_NO_DEVICE' });
  const afterDisconnected = readFileSync(join(home, 'dr-invocations'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(afterDisconnected).toEqual([
    { args: ['connection', 'status', '--session', sessionName, '--json'], stateDir: recordedStateDir },
  ]);

  const connected = run(['snapshot', '-i', '--json'], app, {
    STIM_AGENT_DEVICE_BIN: drBin,
    AGENT_DEVICE_STATE_DIR: callerStateDir,
    FAKE_CONNECTED: '1',
  });
  expect(connected.status).toBe(0);
  expect(JSON.parse(connected.stdout)).toEqual({
    ok: true,
    args: ['snapshot', '-i', '--json', '--session', sessionName],
    stateDir: recordedStateDir,
  });
}, 60_000);
