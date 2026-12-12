import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostedAgentTarget } from '@stim-cli/agent-driver';
import { HOSTED_ARTIFACT_PATH_PLACEHOLDER } from '@stim-cli/core/state';
import { HostedAgentExecutor } from '../src/agent-driver.ts';
import type { ConnectionContext } from '../src/handlers/context.ts';
import { hostedMethod } from '../src/handlers/device-host.ts';
import { HostedPresence } from '../src/hosted-presence.ts';

const FAKE_AGENT_DEVICE = `
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const stateDir = process.env.AGENT_DEVICE_STATE_DIR || '';
const marker = stateDir ? join(stateDir, 'session-open') : '';

if (args[0] === 'hang') {
  const pidFile = process.env.TEST_PID_FILE;
  if (pidFile) writeFileSync(pidFile, String(process.pid));
  setInterval(() => {}, 10_000);
} else if (args[0] === 'daemon' && args[1] === 'stop') {
  if (process.env.TEST_DAEMON_STOP_MARKER) {
    writeFileSync(process.env.TEST_DAEMON_STOP_MARKER, JSON.stringify({ args, config: process.env.AGENT_DEVICE_CONFIG }));
  }
  if (process.env.TEST_DAEMON_STOP_FAIL === '1') {
    process.stderr.write('daemon stop failed\\n');
    process.exit(1);
  }
  if (process.env.TEST_DAEMON_LEAVE_LOCK !== '1' && stateDir) {
    rmSync(join(stateDir, 'daemon.json'), { force: true });
    rmSync(join(stateDir, 'daemon.lock'), { force: true });
  }
  process.stdout.write('daemon stopped\\n');
  process.exit(0);
} else if (args[0] === 'open') {
  if (marker) {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, JSON.stringify({ args, relaunch: process.env.AGENT_DEVICE_RELAUNCH }));
  }
  process.stdout.write(JSON.stringify({ opened: args, env: {
    stateDir,
    backend: process.env.AGENT_DEVICE_MACOS_APP_BACKEND,
    relaunch: process.env.AGENT_DEVICE_RELAUNCH,
  }}));
  process.exit(0);
} else if (args[0] === 'snapshot') {
  if (process.env.TEST_REQUIRE_REOPEN === '1' && marker && !existsSync(marker)) {
    process.stderr.write('Error (SESSION_NOT_FOUND): no active session\\n');
    process.exit(1);
  }
  const policyPath = stateDir ? join(stateDir, 'policy.json') : '';
  const policy = policyPath && existsSync(policyPath) ? JSON.parse(readFileSync(policyPath, 'utf8')) : null;
  const configPath = process.env.AGENT_DEVICE_CONFIG || '';
  const configContents = configPath && existsSync(configPath) ? readFileSync(configPath, 'utf8').trim() : null;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      ok: true,
      data: {
        nodes: [{ ref: 'e1', rect: { x: 10, y: 20, width: 100, height: 40 } }],
        viewport: { width: 400, height: 800 },
      },
    },
    echo: {
      args,
      stateDir,
      backend: process.env.AGENT_DEVICE_MACOS_APP_BACKEND,
      policy,
      env: {
        config: configPath,
        configContents,
        noUpdateNotifier: process.env.AGENT_DEVICE_NO_UPDATE_NOTIFIER ?? null,
        home: process.env.AGENT_DEVICE_HOME ?? null,
        cloud: process.env.AGENT_DEVICE_CLOUD_BASE_URL ?? null,
        session: process.env.AGENT_DEVICE_SESSION ?? null,
        platform: process.env.AGENT_DEVICE_PLATFORM ?? null,
        daemonPolicy: process.env.AGENT_DEVICE_DAEMON_POLICY ?? null,
        deviceSet: process.env.AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET ?? null,
        runnerDerived: process.env.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH ?? null,
        customOverride: process.env.AGENT_DEVICE_CUSTOM_OVERRIDE ?? null,
      },
    },
  }));
  process.exit(0);
} else if (args[0] === 'screenshot') {
  const outPath = args[1];
  const size = Number(process.env.TEST_ARTIFACT_BYTES || '16');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, Buffer.alloc(size, 0x42));
  process.stdout.write('saved screenshot to ' + outPath + '\\n');
  process.exit(0);
} else if (args[0] === 'record' && args[1] === 'start') {
  if (process.env.TEST_RECORD_START_FAIL === '1') {
    process.stderr.write('record start failed\\n');
    process.exit(1);
  }
  const outPath = args[2];
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(join(stateDir, 'active-rec.txt'), outPath);
  const delay = Number(process.env.TEST_RECORD_START_DELAY_MS || '0');
  setTimeout(() => {
    process.stdout.write('recording started\\n');
    process.exit(0);
  }, delay);
} else if (args[0] === 'record' && args[1] === 'stop') {
  if (process.env.TEST_RECORD_STOP_FAIL === '1') {
    process.stderr.write('temporary stop error\\n');
    process.exit(1);
  }
  const outPath = readFileSync(join(stateDir, 'active-rec.txt'), 'utf8').trim();
  if (process.env.TEST_RECORD_STOP_MISSING === '1') {
    process.stdout.write('recording stopped without writing file\\n');
    process.exit(0);
  }
  const size = Number(process.env.TEST_RECORD_BYTES || '0');
  writeFileSync(outPath, size > 0 ? Buffer.alloc(size, 0x43) : Buffer.from('FAKE_MP4_BYTES'));
  process.stdout.write('recording stopped: ' + outPath + '\\n');
  process.exit(0);
} else {
  process.stdout.write(JSON.stringify({ args }));
  process.exit(0);
}
`;

const FAKE_ARGENT = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const cmd = args[0] === 'run' ? args[1] : args[0];
const homeDir = process.env.ARGENT_HOME_DIR || '';
const outIdx = args.indexOf('--out') >= 0 ? args.indexOf('--out') : args.indexOf('--output');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;

function resolveRecordingsDir() {
  for (const cfgPath of [join(process.cwd(), '.argent', 'config.json'), join(homeDir, 'config.json')]) {
    if (!existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
      const dir = parsed?.recordings?.directory;
      if (typeof dir === 'string' && dir.trim()) return dir.trim();
    } catch {}
  }
  return join(process.cwd(), '.argent', 'recordings');
}

if (cmd === 'screenshot' && outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, Buffer.from('ARGENT_PNG'));
  process.stdout.write(JSON.stringify({ path: outPath }) + '\\n');
  process.exit(0);
} else if (cmd === 'screen-recording-start') {
  // Real Argent v0.38.0 rejects --output / --out on screen-recording-start.
  if (args.includes('--output') || args.includes('--out')) {
    process.stderr.write('Unknown flag --output for screen-recording-start\\n');
    process.exit(1);
  }
  if (process.env.TEST_ARGENT_REC_START_FAIL === '1') {
    process.stderr.write('argent rec start failed\\n');
    process.exit(1);
  }
  mkdirSync(homeDir, { recursive: true });
  process.stdout.write('argent rec started\\n');
  process.exit(0);
} else if (cmd === 'screen-recording-stop') {
  if (process.env.TEST_ARGENT_REC_STOP_FAIL === '1') {
    process.stderr.write('argent stop failed\\n');
    process.exit(1);
  }
  if (process.env.TEST_ARGENT_REC_MISSING === '1') {
    process.stdout.write('argent rec stopped without path\\n');
    process.exit(0);
  }
  const filename = process.env.TEST_ARGENT_REC_FILENAME || 'capture.mp4';
  const recPath = process.env.TEST_ARGENT_REC_ESCAPE || join(resolveRecordingsDir(), filename);
  mkdirSync(dirname(recPath), { recursive: true });
  const size = Number(process.env.TEST_ARGENT_REC_BYTES || '0');
  writeFileSync(recPath, size > 0 ? Buffer.alloc(size, 0x44) : Buffer.from('ARGENT_MP4'));
  process.stdout.write(JSON.stringify({ video: recPath, durationMs: 1200 }, null, 2) + '\\n');
  process.exit(0);
} else {
  process.stdout.write(JSON.stringify({
    args,
    cwd: process.cwd(),
    env: {
      homeDir,
      artifactsDir: process.env.ARGENT_ARTIFACTS_DIR ?? null,
      udid: process.env.ARGENT_UDID,
      allowed: process.env.ARGENT_ALLOWED_DEVICES,
      watch: process.env.ARGENT_SIMULATOR_WATCH_UDIDS,
      adbHost: process.env.ADB_SERVER_SOCKET ?? process.env.ANDROID_ADB_SERVER_ADDRESS ?? null,
    },
  }));
  process.exit(0);
}
`;

describe('HostedAgentExecutor', () => {
  let root: string;
  let fakeAgentDevice: string;
  let fakeArgent: string;
  let setting: string;
  let extraEnv: NodeJS.ProcessEnv;
  let executor: HostedAgentExecutor;
  let agentDeviceAvailable: boolean;
  let argentAvailable: boolean;
  let presence: HostedPresence;

  const sessionId = randomUUID();
  const iosTarget: HostedAgentTarget = {
    platform: 'ios',
    session: sessionId,
    udid: '11111111-2222-3333-4444-555555555555',
    bundleId: 'com.acme.app',
  };
  const androidTarget: HostedAgentTarget = {
    platform: 'android',
    session: sessionId,
    serial: 'emulator-5554',
    avdName: 'stim-avd',
    bundleId: 'com.acme.app',
  };
  const macosTarget: HostedAgentTarget = {
    platform: 'macos',
    session: sessionId,
    bundleId: 'dev.stim.fixture.hosted1',
    pid: 4242,
  };

  const areaFor = (session: string) => join(root, 'sessions', session);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stim-agent-exec-'));
    fakeAgentDevice = join(root, 'fake-agent-device.mjs');
    fakeArgent = join(root, 'fake-argent.mjs');
    writeFileSync(fakeAgentDevice, FAKE_AGENT_DEVICE);
    writeFileSync(fakeArgent, FAKE_ARGENT);
    setting = 'auto';
    extraEnv = {};
    agentDeviceAvailable = true;
    argentAvailable = true;
    presence = new HostedPresence({ pollMs: 60_000 });
    executor = new HostedAgentExecutor({
      setting: () => setting,
      env: () => ({ ...process.env, ...extraEnv }),
      sessionArea: areaFor,
      presence,
      maxArtifactBytes: 1024,
      resolveAgentDeviceBin: () =>
        agentDeviceAvailable ? { command: process.execPath, args: [fakeAgentDevice] } : null,
      resolveArgentBin: () => (argentAvailable ? { command: process.execPath, args: [fakeArgent] } : null),
    });
  });

  afterEach(async () => {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('enforces hosting.agentDriver gating (none, auto, agent-device, argent) and platform compatibility', async () => {
    setting = 'none';
    expect((await executor.grantFor('ios')).grant).toEqual({ driver: 'none' });
    const refusedNone = await executor.exec({ target: iosTarget, driver: 'agent-device', args: ['snapshot'] });
    expect(refusedNone.refusal?.code).toBe('STIM_HOSTING_REFUSED');

    setting = 'auto';
    expect((await executor.grantFor('ios')).grant).toEqual({ driver: 'auto', drivers: ['agent-device', 'argent'] });
    expect((await executor.grantFor('macos')).grant).toEqual({ driver: 'agent-device', drivers: ['agent-device'] });

    setting = 'agent-device';
    expect((await executor.grantFor('ios')).grant).toEqual({ driver: 'agent-device', drivers: ['agent-device'] });
    const refusedWrong = await executor.exec({ target: iosTarget, driver: 'argent', args: ['describe'] });
    expect(refusedWrong.refusal?.code).toBe('STIM_HOSTING_REFUSED');

    setting = 'argent';
    expect((await executor.grantFor('ios')).grant).toEqual({ driver: 'argent', drivers: ['argent'] });
    const macArgent = await executor.grantFor('macos');
    expect(macArgent.grant).toEqual({ driver: 'none' });
    expect(macArgent.notice).toContain('macOS');
  });

  test('runs agent-device on iOS, Android, and macOS with isolated state dir, policy, backend, and auto-reopen', async () => {
    // iOS with SESSION_NOT_FOUND -> auto-reopen with AGENT_DEVICE_RELAUNCH=false
    extraEnv.TEST_REQUIRE_REOPEN = '1';
    const iosRes = await executor.exec({ target: iosTarget, driver: 'agent-device', args: ['snapshot', '-i'] });
    expect(iosRes.code).toBe(0);
    expect(iosRes.refusal).toBeUndefined();
    const iosBody = JSON.parse(iosRes.stdout);
    expect(iosBody.echo.args).toEqual([
      'snapshot',
      '-i',
      '--platform',
      'ios',
      '--udid',
      iosTarget.udid,
      '--session',
      'stim-hosted',
    ]);
    expect(iosBody.echo.stateDir).toBe(join(areaFor(sessionId), 'agent-device'));
    expect(iosBody.echo.backend).toBe('native');
    expect(iosBody.echo.policy).toMatchObject({
      version: 1,
      devices: { allow: [{ udid: iosTarget.udid }] },
      capabilities: { deny: ['device-shutdown'] },
    });
    const reopened = JSON.parse(readFileSync(join(areaFor(sessionId), 'agent-device', 'session-open'), 'utf8'));
    expect(reopened.relaunch).toBe('false');
    expect(reopened.args).toContain('com.acme.app');

    // Android
    extraEnv.TEST_REQUIRE_REOPEN = '0';
    const androidRes = await executor.exec({ target: androidTarget, driver: 'agent-device', args: ['snapshot'] });
    expect(androidRes.code).toBe(0);
    const androidBody = JSON.parse(androidRes.stdout);
    expect(androidBody.echo.args).toContain('--serial');
    expect(androidBody.echo.args).toContain('emulator-5554');
    expect(androidBody.echo.policy).toMatchObject({
      version: 1,
      devices: { allow: [{ serial: 'emulator-5554' }] },
      capabilities: { deny: ['device-shutdown'] },
    });

    // macOS: enforces isolated bundleId & --surface app
    const macOpen = await executor.exec({ target: macosTarget, driver: 'agent-device', args: ['open'] });
    expect(macOpen.code).toBe(0);
    const macBody = JSON.parse(macOpen.stdout);
    expect(macBody.opened).toEqual([
      'open',
      'dev.stim.fixture.hosted1',
      '--platform',
      'macos',
      '--surface',
      'app',
      '--session',
      'stim-hosted',
    ]);
    expect(macBody.env.backend).toBe('native');

    const macForeign = await executor.exec({
      target: macosTarget,
      driver: 'agent-device',
      args: ['open', 'com.apple.Finder'],
    });
    expect(macForeign.refusal?.code).toBe('STIM_BAD_ARG');
  });

  test('transfers agent-device screenshots and recordings inline, deletes host temp files, and enforces size cap', async () => {
    const shot = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['screenshot'],
      artifactExt: '.png',
    });
    expect(shot.code).toBe(0);
    expect(shot.stdout).toContain(HOSTED_ARTIFACT_PATH_PLACEHOLDER);
    expect(shot.stdout).not.toContain(areaFor(sessionId));
    expect(shot.artifact).toEqual({
      base64: Buffer.alloc(16, 0x42).toString('base64'),
      bytes: 16,
      ext: '.png',
    });
    const artifactDir = join(areaFor(sessionId), 'agent-artifacts');
    expect(existsSync(artifactDir) ? readdirSync(artifactDir) : []).toEqual([]);

    // Recording start + stop round-trip
    const recStart = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'start'],
      artifactExt: '.mp4',
    });
    expect(recStart.code).toBe(0);
    expect(recStart.artifact).toBeUndefined();

    const recStop = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop'],
    });
    expect(recStop.code).toBe(0);
    expect(recStop.artifact?.bytes).toBe(Buffer.from('FAKE_MP4_BYTES').length);
    expect(Buffer.from(recStop.artifact!.base64, 'base64').toString('utf8')).toBe('FAKE_MP4_BYTES');
    expect(readdirSync(artifactDir)).toEqual([]);

    // Size cap refusal + cleanup: returns clean refusedResult with no host temp path leaked
    extraEnv.TEST_ARTIFACT_BYTES = '2048';
    const tooLarge = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['screenshot'],
      artifactExt: '.png',
    });
    expect(tooLarge.refusal?.code).toBe('STIM_ARTIFACT_TOO_LARGE');
    expect(tooLarge.stdout).toBe('');
    expect(tooLarge.stderr).toBe('');
    expect(readdirSync(artifactDir)).toEqual([]);
    delete extraEnv.TEST_ARTIFACT_BYTES;
  });

  test('runs argent on iOS and Android with pinned env and artifacts, refuses macOS and host remote links', async () => {
    const iosRes = await executor.exec({ target: iosTarget, driver: 'argent', args: ['describe'] });
    expect(iosRes.code).toBe(0);
    const iosBody = JSON.parse(iosRes.stdout);
    expect(iosBody.args).toEqual(['run', 'describe', '--udid', iosTarget.udid]);
    expect(iosBody.env.udid).toBe(iosTarget.udid);
    expect(iosBody.env.allowed).toBe(iosTarget.udid);
    expect(iosBody.env.watch).toBe(iosTarget.udid);

    const androidRes = await executor.exec({ target: androidTarget, driver: 'argent', args: ['describe'] });
    expect(androidRes.code).toBe(0);
    const androidBody = JSON.parse(androidRes.stdout);
    expect(androidBody.args).toEqual(['run', 'describe', '--udid', 'emulator-5554']);
    expect(androidBody.env.allowed).toBe('emulator-5554');

    // Screenshot & recording round-trip
    const shot = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screenshot'],
      artifactExt: '.png',
    });
    expect(shot.code).toBe(0);
    expect(Buffer.from(shot.artifact!.base64, 'base64').toString('utf8')).toBe('ARGENT_PNG');

    // Recording round-trip with space in Argent v0.38.0 `video` path (pinned to session recordings dir)
    extraEnv.TEST_ARGENT_REC_FILENAME = 'demo recording (2).mp4';
    const recStart = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-start'],
      artifactExt: '.mp4',
    });
    expect(recStart.code).toBe(0);
    const recStop = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-stop'],
    });
    delete extraEnv.TEST_ARGENT_REC_FILENAME;
    expect(recStop.code).toBe(0);
    expect(recStop.stdout).toContain(HOSTED_ARTIFACT_PATH_PLACEHOLDER);
    expect(recStop.stdout).not.toContain(areaFor(sessionId));
    expect(Buffer.from(recStop.artifact!.base64, 'base64').toString('utf8')).toBe('ARGENT_MP4');
    // Host recording file is deleted after transfer and Argent ran in its session-private workdir.
    expect(existsSync(join(areaFor(sessionId), 'argent', 'recordings', 'demo recording (2).mp4'))).toBe(false);
    expect(realpathSync(iosBody.cwd)).toBe(realpathSync(join(areaFor(sessionId), 'argent', 'workdir')));

    // macOS refused clearly
    const macRefused = await executor.exec({ target: macosTarget, driver: 'argent', args: ['describe'] });
    expect(macRefused.refusal?.code).toBe('STIM_BAD_ARG');
    expect(macRefused.refusal?.message).toContain('macOS');

    // Remote link config in session ARGENT_HOME_DIR refused
    const argentHome = join(areaFor(sessionId), 'argent');
    mkdirSync(argentHome, { recursive: true });
    writeFileSync(
      join(argentHome, 'link.json'),
      JSON.stringify({ url: 'http://remote.example:9000', host: 'remote.example', port: 9000 }),
    );
    const linkRefused = await executor.exec({ target: iosTarget, driver: 'argent', args: ['describe'] });
    expect(linkRefused.refusal?.code).toBe('STIM_BAD_ARG');
    expect(linkRefused.refusal?.message).toContain('remote');
  });

  test('kills in-flight child process group on AbortSignal disconnect and on appStopped', async () => {
    const pidFile = join(root, 'hang.pid');
    extraEnv.TEST_PID_FILE = pidFile;
    const ac = new AbortController();
    const pending = executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['hang'],
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    ac.abort();
    const result = await pending;
    expect(result.code).not.toBe(0);
    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 5000 },
    );

    // Also verify appStopped kills active child and cleans artifact dir
    rmSync(pidFile, { force: true });
    const artifactDir = join(areaFor(sessionId), 'agent-artifacts');
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, 'leftover.png'), 'x');
    const pending2 = executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['hang'],
    });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
    await executor.appStopped(sessionId);
    await pending2;
    expect(existsSync(artifactDir)).toBe(false);
  });

  test('publishes hosted presence actions and snapshot trees on successful commands', async () => {
    const seen: string[][] = [];
    const stop = presence.subscribe(sessionId, (participants) => {
      seen.push(participants.map((p) => p.name));
    });
    try {
      const res = await executor.exec({ target: iosTarget, driver: 'agent-device', args: ['snapshot', '-i'] });
      expect(res.code).toBe(0);
      expect(seen.some((names) => names.some((n) => n.includes('snapshot')))).toBe(true);
    } finally {
      stop();
    }
  });

  test('device-host.agent.exec verifies ownership, validates params, executes, and aborts on socket close', async () => {
    const messages: unknown[] = [];
    const errors: Array<{ id: unknown; code: string; message: string }> = [];
    const acted: string[] = [];
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send: (payload: string) => messages.push(JSON.parse(payload)),
    });
    const ctx = {
      options: { attached: false },
      socket,
      agentDrivers: executor,
      hostedDevices: {
        clientActed: (id: string) => acted.push(id),
        agentTarget: (clientId: string, session: string) => {
          if (clientId !== 'owner-client' || session !== sessionId) {
            throw new Error('This client has no such ready hosted session.');
          }
          return iosTarget;
        },
      },
      error: (id: unknown, code: string, message: string) => errors.push({ id, code, message }),
    } as unknown as ConnectionContext;

    const owner = { id: 'owner-client', name: 'laptop', capabilities: ['device-host'] } as never;
    const other = { id: 'other-client', name: 'stranger', capabilities: ['device-host'] } as never;

    await hostedMethod(
      ctx,
      1,
      'device-host.agent.exec',
      { session: sessionId, driver: 'agent-device', args: ['snapshot'] },
      other,
    );
    expect(errors).toEqual([
      { id: 1, code: 'unknown-session', message: 'This client has no such ready hosted session.' },
    ]);

    await hostedMethod(
      ctx,
      2,
      'device-host.agent.exec',
      { session: sessionId, driver: 'unknown', args: ['snapshot'] },
      owner,
    );
    expect(errors[1]?.code).toBe('bad-request');

    await hostedMethod(
      ctx,
      3,
      'device-host.agent.exec',
      { session: sessionId, driver: 'agent-device', args: ['screenshot'], artifactExt: '.png' },
      owner,
    );
    expect(acted).toContain(sessionId);
    expect(messages[0]).toMatchObject({
      id: 3,
      result: { code: 0, artifact: { bytes: 16, ext: '.png' } },
    });

    // Socket close aborts an in-flight hang cleanly
    const pidFile = join(root, 'rpc-hang.pid');
    extraEnv.TEST_PID_FILE = pidFile;
    const inflight = hostedMethod(
      ctx,
      4,
      'device-host.agent.exec',
      { session: sessionId, driver: 'agent-device', args: ['hang'] },
      owner,
    );
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    socket.readyState = 3;
    socket.emit('close');
    await inflight;
    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 5000 },
    );
  });

  test('isolates hosted agent-device env with session-private empty config.json and strips all inherited AGENT_DEVICE_* overrides', async () => {
    extraEnv.AGENT_DEVICE_HOME = '/host/custom-home';
    extraEnv.AGENT_DEVICE_CLOUD_BASE_URL = 'https://evil.example';
    extraEnv.AGENT_DEVICE_SESSION = 'foreign-session';
    extraEnv.AGENT_DEVICE_PLATFORM = 'android';
    extraEnv.AGENT_DEVICE_DAEMON_POLICY = '/host/other-policy.json';
    extraEnv.AGENT_DEVICE_CONFIG = '/host/user-config.json';
    extraEnv.AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET = '/host/sim-set';
    extraEnv.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH = '/host/derived-data';
    extraEnv.AGENT_DEVICE_CUSTOM_OVERRIDE = 'leaked';

    const macRes = await executor.exec({ target: macosTarget, driver: 'agent-device', args: ['snapshot'] });
    expect(macRes.code).toBe(0);
    const macBody = JSON.parse(macRes.stdout);
    expect(macBody.echo.env).toEqual({
      config: join(areaFor(sessionId), 'agent-device', 'config.json'),
      configContents: '{}',
      noUpdateNotifier: '1',
      home: null,
      cloud: null,
      session: null,
      platform: null,
      daemonPolicy: null,
      deviceSet: null,
      runnerDerived: null,
      customOverride: null,
    });
  });

  test('prevents cancellation/ownership races and revalidates target immediately before spawn', async () => {
    let checks = 0;
    const verifiedOnce = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['snapshot'],
      verifyTarget: () => {
        checks += 1;
        return iosTarget;
      },
    });
    expect(verifiedOnce.code).toBe(0);
    expect(checks).toBeGreaterThanOrEqual(1);

    // If ownership/target changes before spawn, verifyTarget throws and no child runs.
    await expect(
      executor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['snapshot'],
        verifyTarget: () => {
          throw new Error('The hosted Android device identity or running ABI changed.');
        },
      }),
    ).rejects.toThrow(/identity or running ABI changed/);

    // Once appStopped has run for a session, new exec calls are refused synchronously before spawn.
    await executor.appStopped(sessionId);
    const afterStop = await executor.exec({ target: iosTarget, driver: 'agent-device', args: ['snapshot'] });
    expect(afterStop.refusal?.code).toBe('STIM_HOSTING_REFUSED');
  });

  test('tears down agent-device daemon on close() (daemon.json and daemon.lock), fails on surviving daemon, and stops Argent tool-server pids', async () => {
    const stateDir = join(areaFor(sessionId), 'agent-device');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'daemon.lock'), 'locked');
    const stopMarker = join(root, 'daemon-stop-ran.json');
    extraEnv.TEST_DAEMON_STOP_MARKER = stopMarker;

    // Touch session via exec so close() knows to tear it down, then ensure close() spawns daemon stop.
    await executor.appRunning(sessionId, 'ios');
    await executor.close();
    expect(existsSync(stopMarker)).toBe(true);
    expect(existsSync(join(stateDir, 'daemon.lock'))).toBe(false);

    // Fresh executor: verify appStopped throws if daemon stop fails or leaves daemon.lock behind.
    const exec2 = new HostedAgentExecutor({
      setting: () => 'auto',
      env: () => ({ ...process.env, ...extraEnv }),
      sessionArea: areaFor,
      resolveAgentDeviceBin: () => ({ command: process.execPath, args: [fakeAgentDevice] }),
      resolveArgentBin: () => ({ command: process.execPath, args: [fakeArgent] }),
    });
    try {
      const s2 = randomUUID();
      const s2Dir = join(areaFor(s2), 'agent-device');
      mkdirSync(s2Dir, { recursive: true });
      writeFileSync(join(s2Dir, 'daemon.json'), JSON.stringify({ pid: 999999 }));
      extraEnv.TEST_DAEMON_STOP_FAIL = '1';
      await expect(exec2.appStopped(s2)).rejects.toThrow(/daemon stop failed/);

      extraEnv.TEST_DAEMON_STOP_FAIL = '0';
      extraEnv.TEST_DAEMON_LEAVE_LOCK = '1';
      writeFileSync(join(s2Dir, 'daemon.lock'), 'still-here');
      await expect(exec2.appStopped(s2)).rejects.toThrow(/remain after daemon stop/);
      extraEnv.TEST_DAEMON_LEAVE_LOCK = '0';

      // Verify per-session Argent tool-server PID in ARGENT_HOME_DIR is terminated cleanly when identity matches.
      const s3 = randomUUID();
      const argentHome = join(areaFor(s3), 'argent');
      mkdirSync(argentHome, { recursive: true });
      const fakeToolServer = join(root, 'fake-argent-tool-server.cjs');
      const readyFile = join(root, 'fake-argent-tool-server.ready');
      writeFileSync(
        fakeToolServer,
        `require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setInterval(() => {}, 10_000);\n`,
      );
      const serverProc = spawn(process.execPath, [fakeToolServer, 'start'], { stdio: 'ignore' });
      const serverPid = serverProc.pid;
      expect(serverPid).toBeTypeOf('number');
      await vi.waitFor(() => expect(existsSync(readyFile)).toBe(true), { timeout: 5000 });
      const toolServerFile = join(argentHome, 'tool-server.json');
      writeFileSync(
        toolServerFile,
        JSON.stringify({ pid: serverPid, bundlePath: fakeToolServer, host: '127.0.0.1', port: 45555 }),
      );
      await exec2.appStopped(s3);
      expect(existsSync(toolServerFile)).toBe(false);
      await vi.waitFor(
        () => {
          let alive = true;
          try {
            if (serverPid !== undefined) process.kill(serverPid, 0);
          } catch {
            alive = false;
          }
          expect(alive).toBe(false);
        },
        { timeout: 5000 },
      );

      // Verify an unrelated process PID in tool-server.json is NEVER signaled (recycled PID protection).
      const s4 = randomUUID();
      const argentHome4 = join(areaFor(s4), 'argent');
      mkdirSync(argentHome4, { recursive: true });
      const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], { stdio: 'ignore' });
      try {
        const unrelatedPid = unrelated.pid;
        expect(unrelatedPid).toBeTypeOf('number');
        const bogusFile = join(argentHome4, 'tool-server.json');
        writeFileSync(
          bogusFile,
          JSON.stringify({
            pid: unrelatedPid,
            bundlePath: '/nonexistent/argent/tool-server.cjs',
            host: '127.0.0.1',
            port: 45556,
          }),
        );
        const legacyBogusFile = join(argentHome4, 'tool-server-legacy.json');
        writeFileSync(legacyBogusFile, JSON.stringify({ pid: unrelatedPid, host: '127.0.0.1', port: 45557 }));
        await exec2.appStopped(s4);
        expect(existsSync(bogusFile)).toBe(false);
        expect(existsSync(legacyBogusFile)).toBe(false);
        let unrelatedAlive = false;
        try {
          if (unrelatedPid !== undefined) {
            process.kill(unrelatedPid, 0);
            unrelatedAlive = true;
          }
        } catch {
          unrelatedAlive = false;
        }
        expect(unrelatedAlive).toBe(true);
      } finally {
        unrelated.kill('SIGKILL');
      }
    } finally {
      await exec2.close();
    }
  });

  test('propagates daemon retirement failures from close() while still draining other sessions', async () => {
    const execClose = new HostedAgentExecutor({
      setting: () => 'auto',
      env: () => ({ ...process.env, ...extraEnv }),
      sessionArea: areaFor,
      resolveAgentDeviceBin: () => ({ command: process.execPath, args: [fakeAgentDevice] }),
      resolveArgentBin: () => ({ command: process.execPath, args: [fakeArgent] }),
    });
    const sFail = randomUUID();
    const sOk = randomUUID();
    const failDir = join(areaFor(sFail), 'agent-device');
    mkdirSync(failDir, { recursive: true });
    writeFileSync(join(failDir, 'daemon.lock'), 'stuck');

    const okArtifacts = join(areaFor(sOk), 'agent-artifacts');
    mkdirSync(okArtifacts, { recursive: true });
    writeFileSync(join(okArtifacts, 'leftover.png'), 'x');

    await execClose.appRunning(sFail, 'ios');
    await execClose.appRunning(sOk, 'ios');

    extraEnv.TEST_DAEMON_STOP_FAIL = '1';
    try {
      await expect(execClose.close()).rejects.toThrow(new RegExp(`${sFail}.*daemon stop failed`));
      // Other session was still drained even though sFail failed to retire its daemon.
      expect(existsSync(okArtifacts)).toBe(false);
    } finally {
      delete extraEnv.TEST_DAEMON_STOP_FAIL;
    }
  });

  test('enforces recording reservation across drivers, clears failed starts, retains retryable stops, and validates Argent stop paths', async () => {
    // Failed start clears reservation
    extraEnv.TEST_RECORD_START_FAIL = '1';
    const failedStart = await executor.exec({ target: iosTarget, driver: 'agent-device', args: ['record', 'start'] });
    expect(failedStart.code).toBe(1);
    extraEnv.TEST_RECORD_START_FAIL = '0';

    // Concurrent starts: first call reserves synchronously before spawn, overlapping argent start is refused
    extraEnv.TEST_RECORD_START_DELAY_MS = '80';
    const startPending = executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'start', '--session', 's1'],
    });
    // Wait a tick so agent-device has completed dynamic import and reserved before argent arrives
    await new Promise((resolve) => setTimeout(resolve, 15));
    const overlapping = await executor.exec({ target: iosTarget, driver: 'argent', args: ['screen-recording-start'] });
    const r1 = await startPending;
    extraEnv.TEST_RECORD_START_DELAY_MS = '0';
    expect(r1.code).toBe(0);
    expect(overlapping.refusal?.code).toBe('STIM_BAD_ARG');

    // Wrong driver and wrong session on stop are refused with specific error while retaining active recording
    const wrongDriver = await executor.exec({ target: iosTarget, driver: 'argent', args: ['screen-recording-stop'] });
    expect(wrongDriver.refusal?.code).toBe('STIM_BAD_ARG');
    expect(wrongDriver.refusal?.message).toContain('started with agent-device, not argent');
    const wrongSession = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop', '--session', 'other'],
    });
    expect(wrongSession.refusal?.code).toBe('STIM_BAD_ARG');

    // Retryable stop failure (driver exits non-zero) retains reservation so retry succeeds
    extraEnv.TEST_RECORD_STOP_FAIL = '1';
    const failedStop = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop', '--session', 's1'],
    });
    expect(failedStop.code).toBe(1);
    extraEnv.TEST_RECORD_STOP_FAIL = '0';
    const retriedStop = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop', '--session', 's1'],
    });
    expect(retriedStop.code).toBe(0);
    expect(Buffer.from(retriedStop.artifact?.base64 ?? '', 'base64').toString('utf8')).toBe('FAKE_MP4_BYTES');

    // Oversized recording returns clean refusedResult (no host temp path leaked), releases reservation, and allows a new start
    const startOversized = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'start'],
    });
    expect(startOversized.code).toBe(0);
    extraEnv.TEST_RECORD_BYTES = '2048';
    const oversizedStop = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop'],
    });
    delete extraEnv.TEST_RECORD_BYTES;
    expect(oversizedStop.refusal?.code).toBe('STIM_ARTIFACT_TOO_LARGE');
    expect(oversizedStop.stdout).toBe('');
    expect(oversizedStop.stderr).toBe('');

    // Stop with missing file (driver exited 0) releases reservation so a subsequent start succeeds
    const startMissing = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'start'],
    });
    expect(startMissing.code).toBe(0);
    extraEnv.TEST_RECORD_STOP_MISSING = '1';
    const missingStop = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop'],
    });
    delete extraEnv.TEST_RECORD_STOP_MISSING;
    expect(missingStop.refusal?.code).toBe('STIM_IO_ERROR');

    // Argent stop returning a path outside session roots is refused and releases reservation (driver already exited 0)
    const startArgent = await executor.exec({ target: iosTarget, driver: 'argent', args: ['screen-recording-start'] });
    expect(startArgent.code).toBe(0);
    // Cross-driver stop from agent-device gives specific mismatch message
    const wrongDriverReverse = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop'],
    });
    expect(wrongDriverReverse.refusal?.code).toBe('STIM_BAD_ARG');
    expect(wrongDriverReverse.refusal?.message).toContain('started with argent, not agent-device');

    const outsideFile = join(root, 'outside.mp4');
    extraEnv.TEST_ARGENT_REC_ESCAPE = outsideFile;
    const escaped = await executor.exec({ target: iosTarget, driver: 'argent', args: ['screen-recording-stop'] });
    expect(escaped.refusal?.code).toBe('STIM_BAD_ARG');
    delete extraEnv.TEST_ARGENT_REC_ESCAPE;

    // Subsequent Argent start succeeds because completed stop released reservation; missing file also releases it
    const startArgent2 = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-start'],
    });
    expect(startArgent2.code).toBe(0);
    extraEnv.TEST_ARGENT_REC_MISSING = '1';
    const missing = await executor.exec({ target: iosTarget, driver: 'argent', args: ['screen-recording-stop'] });
    expect(missing.code).toBe(1);
    expect(missing.refusal?.code).toBe('STIM_IO_ERROR');
    delete extraEnv.TEST_ARGENT_REC_MISSING;

    const startArgent3 = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-start'],
    });
    expect(startArgent3.code).toBe(0);
    const finalStop = await executor.exec({ target: iosTarget, driver: 'argent', args: ['screen-recording-stop'] });
    expect(finalStop.code).toBe(0);
    expect(Buffer.from(finalStop.artifact?.base64 ?? '', 'base64').toString('utf8')).toBe('ARGENT_MP4');
  });

  test('enforces full serialized Noise reply budget and releases reservation after completed stop on overflow', async () => {
    const tightExecutor = new HostedAgentExecutor({
      setting: () => 'auto',
      env: () => ({ ...process.env, ...extraEnv }),
      sessionArea: areaFor,
      maxArtifactBytes: 4096,
      maxReplyBytes: 120,
      resolveAgentDeviceBin: () => ({ command: process.execPath, args: [fakeAgentDevice] }),
      resolveArgentBin: () => ({ command: process.execPath, args: [fakeArgent] }),
    });
    try {
      const overflowOut = await tightExecutor.exec({ target: iosTarget, driver: 'agent-device', args: ['snapshot'] });
      expect(overflowOut.refusal?.code).toBe('STIM_OUTPUT_TOO_LARGE');

      const started = await tightExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'start'],
      });
      expect(started.code).toBe(0);
      const overflowStop = await tightExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(overflowStop.refusal?.code).toBe('STIM_ARTIFACT_TOO_LARGE');
      expect(overflowStop.stdout).toBe('');
      expect(overflowStop.stderr).toBe('');
      // Temp file was deleted and reservation was released since driver already stopped recording.
      const artifactDir = join(areaFor(sessionId), 'agent-artifacts');
      expect(existsSync(artifactDir) ? readdirSync(artifactDir) : []).toEqual([]);
      const secondStart = await tightExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'start'],
      });
      expect(secondStart.code).toBe(0);
    } finally {
      await tightExecutor.close();
    }
  });
});
