import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
import { HOSTED_ARTIFACT_PATH_PLACEHOLDER, isJsonObject } from '@stim-cli/core/state';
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

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write('usage: agent-device ' + args.join(' ') + '\\n');
  process.exit(0);
} else if (args[0] === 'hang') {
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
import { spawn } from 'node:child_process';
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

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write('usage: argent ' + args.join(' ') + '\\n');
  process.exit(0);
} else if (process.env.TEST_ARGENT_SPAWN_SERVER) {
  const scriptPath = process.env.TEST_ARGENT_SPAWN_SERVER;
  const child = spawn(process.execPath, [scriptPath, 'start'], {
    cwd: process.cwd(),
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(
    join(homeDir, 'tool-server.json'),
    JSON.stringify({ pid: child.pid, bundlePath: scriptPath, host: '127.0.0.1', port: 45560 }),
  );
  process.stdout.write(JSON.stringify({ spawnedPid: child.pid }) + '\\n');
  process.exit(0);
} else if (cmd === 'screenshot' && outPath) {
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

  async function readAllArtifactChunks(
    exec: HostedAgentExecutor,
    session: string,
    artifact: { id: string; bytes: number; sha256: string } | undefined,
    chunkSize = 5,
  ): Promise<{ id: string; buffer: Buffer; chunks: number }> {
    if (!artifact) throw new Error('expected artifact in exec result');
    const parts: Buffer[] = [];
    let offset = 0;
    let chunks = 0;
    while (true) {
      const chunk = await exec.readArtifactChunk(session, artifact.id, offset, chunkSize);
      chunks += 1;
      const decoded = Buffer.from(chunk.base64, 'base64');
      expect(decoded.length).toBe(chunk.bytes);
      parts.push(decoded);
      offset += decoded.length;
      if (chunk.eof) break;
    }
    const buffer = Buffer.concat(parts);
    expect(buffer.length).toBe(artifact.bytes);
    expect(createHash('sha256').update(buffer).digest('hex')).toBe(artifact.sha256);
    return { id: artifact.id, buffer, chunks };
  }

  test('transfers agent-device screenshots and recordings in chunks, retains host temp files until ack, and enforces size cap', async () => {
    const shot = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['screenshot'],
      artifactExt: '.png',
    });
    expect(shot.code).toBe(0);
    expect(shot.stdout).toContain(HOSTED_ARTIFACT_PATH_PLACEHOLDER);
    expect(shot.stdout).not.toContain(areaFor(sessionId));
    const expectedShot = Buffer.alloc(16, 0x42);
    expect(shot.artifact).toMatchObject({
      bytes: 16,
      sha256: createHash('sha256').update(expectedShot).digest('hex'),
    });
    const artifactDir = join(areaFor(sessionId), 'agent-artifacts');
    // Host temp file STILL exists before ack!
    expect(readdirSync(artifactDir)).toHaveLength(1);
    const shotRead = await readAllArtifactChunks(executor, sessionId, shot.artifact, 6);
    expect(shotRead.buffer).toEqual(expectedShot);
    expect(shotRead.chunks).toBe(3);
    // Still exists until ack is explicitly called
    expect(readdirSync(artifactDir)).toHaveLength(1);
    executor.ackArtifact(sessionId, shotRead.id);
    expect(readdirSync(artifactDir)).toEqual([]);

    // Recording start + stop round-trip with multi-chunk transfer and ack-after-write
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
    expect(readdirSync(artifactDir)).toHaveLength(1);
    const recRead = await readAllArtifactChunks(executor, sessionId, recStop.artifact, 5);
    expect(recRead.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
    executor.ackArtifact(sessionId, recRead.id);
    expect(readdirSync(artifactDir)).toEqual([]);

    // Bounded unacknowledged artifact eviction (> 4 unacked artifacts evicts oldest and unlinks its file)
    const unackedIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = await executor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['screenshot'],
        artifactExt: '.png',
      });
      expect(s.code).toBe(0);
      if (!s.artifact) throw new Error('expected screenshot artifact');
      unackedIds.push(s.artifact.id);
    }
    expect(readdirSync(artifactDir)).toHaveLength(4);
    const oldestId = unackedIds[0];
    if (!oldestId) throw new Error('expected oldest artifact id');
    await expect(executor.readArtifactChunk(sessionId, oldestId, 0, 16)).rejects.toThrow(/Unknown/);
    for (const id of unackedIds.slice(1)) executor.ackArtifact(sessionId, id);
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
    const argentShot = await readAllArtifactChunks(executor, sessionId, shot.artifact, 4);
    expect(argentShot.buffer.toString('utf8')).toBe('ARGENT_PNG');
    executor.ackArtifact(sessionId, argentShot.id);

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
    const recFile = join(areaFor(sessionId), 'argent', 'recordings', 'demo recording (2).mp4');
    // Host recording file stays on disk until client acknowledges transfer!
    expect(existsSync(recFile)).toBe(true);
    const argentRec = await readAllArtifactChunks(executor, sessionId, recStop.artifact, 4);
    expect(argentRec.buffer.toString('utf8')).toBe('ARGENT_MP4');
    executor.ackArtifact(sessionId, argentRec.id);
    expect(existsSync(recFile)).toBe(false);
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
        owns: (clientId: string, session: string) => clientId === 'owner-client' && session === sessionId,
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
      result: {
        code: 0,
        artifact: { id: expect.any(String), bytes: 16, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      },
    });
    const firstMsg = messages[0];
    const artifactId =
      isJsonObject(firstMsg) &&
      isJsonObject(firstMsg.result) &&
      isJsonObject(firstMsg.result.artifact) &&
      typeof firstMsg.result.artifact.id === 'string'
        ? firstMsg.result.artifact.id
        : '';
    expect(artifactId).not.toBe('');

    // Foreign client cannot read or ack another session's artifact
    await hostedMethod(
      ctx,
      30,
      'device-host.agent.artifact.chunk',
      { session: sessionId, id: artifactId, offset: 0, length: 8 },
      other,
    );
    expect(errors.at(-1)).toMatchObject({ id: 30, code: 'unknown-session' });
    await hostedMethod(ctx, 31, 'device-host.agent.artifact.ack', { session: sessionId, id: artifactId }, other);
    expect(errors.at(-1)).toMatchObject({ id: 31, code: 'unknown-session' });

    // Owner reads two chunks and acks
    await hostedMethod(
      ctx,
      32,
      'device-host.agent.artifact.chunk',
      { session: sessionId, id: artifactId, offset: 0, length: 10 },
      owner,
    );
    await hostedMethod(
      ctx,
      33,
      'device-host.agent.artifact.chunk',
      { session: sessionId, id: artifactId, offset: 10, length: 10 },
      owner,
    );
    expect(messages[1]).toMatchObject({ id: 32, result: { bytes: 10, eof: false } });
    expect(messages[2]).toMatchObject({ id: 33, result: { bytes: 6, eof: true } });
    await hostedMethod(ctx, 34, 'device-host.agent.artifact.ack', { session: sessionId, id: artifactId }, owner);
    expect(messages[3]).toEqual({ id: 34, result: {} });
    // After ack, reading chunk fails cleanly
    await hostedMethod(
      ctx,
      35,
      'device-host.agent.artifact.chunk',
      { session: sessionId, id: artifactId, offset: 0, length: 10 },
      owner,
    );
    expect(errors.at(-1)).toMatchObject({ id: 35, code: 'bad-request' });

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

      // Verify per-session Argent tool-server PID in ARGENT_HOME_DIR is terminated cleanly when its cwd matches session argentHome.
      const s3 = randomUUID();
      const argentHome = join(areaFor(s3), 'argent');
      const argentWorkdir = join(argentHome, 'workdir');
      mkdirSync(argentWorkdir, { recursive: true });
      const fakeToolServer = join(root, 'fake-argent-tool-server.cjs');
      const readyFile = join(root, 'fake-argent-tool-server.ready');
      writeFileSync(
        fakeToolServer,
        `require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setInterval(() => {}, 10_000);\n`,
      );
      const serverProc = spawn(process.execPath, [fakeToolServer, 'start'], { cwd: argentWorkdir, stdio: 'ignore' });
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

      // Verify a second session's Argent tool-server sharing the SAME bundlePath is NOT signaled when session A stops
      // with a stale tool-server.json pointing to session B's PID!
      const sA = randomUUID();
      const sB = randomUUID();
      const homeA = join(areaFor(sA), 'argent');
      const homeB = join(areaFor(sB), 'argent');
      const workdirB = join(homeB, 'workdir');
      mkdirSync(homeA, { recursive: true });
      mkdirSync(workdirB, { recursive: true });
      const readyB = join(root, 'session-b-server.ready');
      const sharedToolServer = join(root, 'shared-argent-tool-server.cjs');
      writeFileSync(
        sharedToolServer,
        `require('node:fs').writeFileSync(process.env.READY_FILE || ${JSON.stringify(readyB)}, String(process.pid)); setInterval(() => {}, 10_000);\n`,
      );
      const procB = spawn(process.execPath, [sharedToolServer, 'start'], {
        cwd: workdirB,
        env: { ...process.env, READY_FILE: readyB },
        stdio: 'ignore',
      });
      try {
        const pidB = procB.pid;
        expect(pidB).toBeTypeOf('number');
        await vi.waitFor(() => expect(existsSync(readyB)).toBe(true), { timeout: 5000 });
        // Write session B's PID + shared bundlePath into a stale tool-server.json in session A
        const staleFileA = join(homeA, 'tool-server.json');
        writeFileSync(
          staleFileA,
          JSON.stringify({ pid: pidB, bundlePath: sharedToolServer, host: '127.0.0.1', port: 45558 }),
        );
        // Stopping session A removes its stale json file but MUST NOT signal session B's tool-server!
        await exec2.appStopped(sA);
        expect(existsSync(staleFileA)).toBe(false);
        let bAliveAfterA = false;
        try {
          if (pidB !== undefined) {
            process.kill(pidB, 0);
            bAliveAfterA = true;
          }
        } catch {
          bAliveAfterA = false;
        }
        expect(bAliveAfterA).toBe(true);

        // Stopping session B (whose cwd IS inside homeB) DOES stop session B's tool-server cleanly!
        writeFileSync(
          join(homeB, 'tool-server.json'),
          JSON.stringify({ pid: pidB, bundlePath: sharedToolServer, host: '127.0.0.1', port: 45558 }),
        );
        await exec2.appStopped(sB);
        await vi.waitFor(
          () => {
            let alive = true;
            try {
              if (pidB !== undefined) process.kill(pidB, 0);
            } catch {
              alive = false;
            }
            expect(alive).toBe(false);
          },
          { timeout: 5000 },
        );
      } finally {
        try {
          procB.kill('SIGKILL');
        } catch {}
      }

      // Verify a tool-server spawned during a hosted argent exec() is captured immediately and stopped on appStopped.
      const sCaptured = randomUUID();
      const capturedReadyFile = join(root, 'captured-server.ready');
      extraEnv.TEST_ARGENT_SPAWN_SERVER = sharedToolServer;
      extraEnv.READY_FILE = capturedReadyFile;
      try {
        const spawnRes = await exec2.exec({
          target: { ...iosTarget, session: sCaptured },
          driver: 'argent',
          args: ['describe'],
        });
        expect(spawnRes.code).toBe(0);
        const parsedSpawn: unknown = JSON.parse(spawnRes.stdout);
        const spawnedPid =
          isJsonObject(parsedSpawn) && typeof parsedSpawn.spawnedPid === 'number' ? parsedSpawn.spawnedPid : -1;
        expect(spawnedPid).toBeGreaterThan(1);
        await vi.waitFor(() => expect(existsSync(capturedReadyFile)).toBe(true), { timeout: 5000 });
        await exec2.appStopped(sCaptured);
        await vi.waitFor(
          () => {
            let alive = true;
            try {
              process.kill(spawnedPid, 0);
            } catch {
              alive = false;
            }
            expect(alive).toBe(false);
          },
          { timeout: 5000 },
        );
      } finally {
        delete extraEnv.TEST_ARGENT_SPAWN_SERVER;
        delete extraEnv.READY_FILE;
      }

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
    expect(wrongDriver.refusal?.remedy).toContain('stim agent-device record stop --session s1');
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
    const retriedRead = await readAllArtifactChunks(executor, sessionId, retriedStop.artifact, 5);
    expect(retriedRead.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
    executor.ackArtifact(sessionId, retriedRead.id);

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
    const finalRead = await readAllArtifactChunks(executor, sessionId, finalStop.artifact, 5);
    expect(finalRead.buffer.toString('utf8')).toBe('ARGENT_MP4');
    executor.ackArtifact(sessionId, finalRead.id);
  });

  test('--help / -h on recording commands never reserves or clears active recordings for agent-device or argent', async () => {
    // agent-device: record start --help exits 0 without reserving a recording
    const adStartHelp = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'start', '--help'],
    });
    expect(adStartHelp.code).toBe(0);
    expect(adStartHelp.artifact).toBeUndefined();

    // Real record start succeeds (proving --help created no reservation)
    const adStart = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'start'],
    });
    expect(adStart.code).toBe(0);

    // record stop --help / -h during an active recording exits 0 WITHOUT clearing it
    const adStopHelp = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop', '--help'],
    });
    expect(adStopHelp.code).toBe(0);
    expect(adStopHelp.artifact).toBeUndefined();
    const adStopH = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop', '-h'],
    });
    expect(adStopH.code).toBe(0);

    // Subsequent real record stop still succeeds and delivers the recording
    const adStop = await executor.exec({
      target: iosTarget,
      driver: 'agent-device',
      args: ['record', 'stop'],
    });
    expect(adStop.code).toBe(0);
    const adStopRead = await readAllArtifactChunks(executor, sessionId, adStop.artifact, 6);
    expect(adStopRead.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
    executor.ackArtifact(sessionId, adStopRead.id);

    // argent: screen-recording-start --help exits 0 without reserving a recording
    const argStartHelp = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-start', '--help'],
    });
    expect(argStartHelp.code).toBe(0);
    expect(argStartHelp.artifact).toBeUndefined();

    // Real screen-recording-start succeeds
    const argStart = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-start'],
    });
    expect(argStart.code).toBe(0);

    // screen-recording-stop --help / -h during active recording exits 0 WITHOUT clearing it
    const argStopHelp = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-stop', '--help'],
    });
    expect(argStopHelp.code).toBe(0);
    expect(argStopHelp.artifact).toBeUndefined();
    const argStopH = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-stop', '-h'],
    });
    expect(argStopH.code).toBe(0);

    // Subsequent real screen-recording-stop succeeds and delivers the recording
    const argStop = await executor.exec({
      target: iosTarget,
      driver: 'argent',
      args: ['screen-recording-stop'],
    });
    expect(argStop.code).toBe(0);
    const argStopRead = await readAllArtifactChunks(executor, sessionId, argStop.artifact, 5);
    expect(argStopRead.buffer.toString('utf8')).toBe('ARGENT_MP4');
    executor.ackArtifact(sessionId, argStopRead.id);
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
      expect(overflowStop.refusal?.code).toBe('STIM_OUTPUT_TOO_LARGE');
      expect(overflowStop.stdout).toBe('');
      expect(overflowStop.stderr).toBe('');
      // Registered artifact was evicted and temp file deleted, and reservation was released.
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

  test('auto-stops hosted recordings at the duration cap and delivers the finalized file on stop', async () => {
    const autoExecutor = new HostedAgentExecutor({
      setting: () => 'auto',
      env: () => ({ ...process.env, ...extraEnv }),
      sessionArea: areaFor,
      recordingMaxDurationMs: 120,
      resolveAgentDeviceBin: () => ({ command: process.execPath, args: [fakeAgentDevice] }),
      resolveArgentBin: () => ({ command: process.execPath, args: [fakeArgent] }),
    });
    try {
      const startRes = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'start'],
      });
      expect(startRes.code).toBe(0);

      // Wait for the automatic stop timer to finalize the recording on the host.
      await new Promise((r) => setTimeout(r, 400));

      // Four unacknowledged screenshots must not evict the pinned auto-stopped recording.
      for (let i = 0; i < 4; i++) {
        const shot = await autoExecutor.exec({
          target: iosTarget,
          driver: 'agent-device',
          args: ['screenshot'],
        });
        expect(shot.code).toBe(0);
        expect(shot.artifact).toBeDefined();
      }

      // A subsequent explicit `record stop` retrieves the auto-stopped recording cleanly.
      const stopRes = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(stopRes.code).toBe(0);
      expect(stopRes.artifact).toBeDefined();
      const recordingId = stopRes.artifact?.id ?? '';

      // Read first chunk, take 4 concurrent screenshots during download, then verify remaining chunks still succeed.
      const firstChunk = await autoExecutor.readArtifactChunk(sessionId, recordingId, 0, 5);
      expect(firstChunk.eof).toBe(false);
      for (let i = 0; i < 4; i++) {
        const shot = await autoExecutor.exec({
          target: iosTarget,
          driver: 'agent-device',
          args: ['screenshot'],
        });
        expect(shot.code).toBe(0);
        expect(shot.artifact).toBeDefined();
      }
      const secondChunk = await autoExecutor.readArtifactChunk(sessionId, recordingId, 5, 32);
      expect(secondChunk.eof).toBe(true);
      const combined = Buffer.concat([
        Buffer.from(firstChunk.base64, 'base64'),
        Buffer.from(secondChunk.base64, 'base64'),
      ]);
      expect(combined.toString('utf8')).toBe('FAKE_MP4_BYTES');
      autoExecutor.ackArtifact(sessionId, recordingId);

      // A transient driver failure during auto-stop retains the reservation so a manual stop can recover it.
      extraEnv.TEST_RECORD_STOP_FAIL = '1';
      const secondStart = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'start'],
      });
      expect(secondStart.code).toBe(0);
      await new Promise((r) => setTimeout(r, 400));

      extraEnv.TEST_RECORD_STOP_FAIL = '0';
      const recoveredStop = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(recoveredStop.code).toBe(0);
      expect(recoveredStop.artifact).toBeDefined();
      const recovered = await readAllArtifactChunks(autoExecutor, sessionId, recoveredStop.artifact, 16);
      expect(recovered.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
      autoExecutor.ackArtifact(sessionId, recovered.id);

      // An actively-transferring recording (mid-chunk, not yet EOF) is protected even when 4+ more clips finish.
      const clip1Start = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'start'],
      });
      expect(clip1Start.code).toBe(0);
      const clip1Stop = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(clip1Stop.code).toBe(0);
      const clip1Id = clip1Stop.artifact?.id ?? '';
      expect(clip1Id).not.toBe('');
      const clip1Part1 = await autoExecutor.readArtifactChunk(sessionId, clip1Id, 0, 5);
      expect(clip1Part1.eof).toBe(false);

      // Four additional unacknowledged recordings finish (e.g. failed local writes) without evicting clip #1 or wedging record start.
      const extraIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const s = await autoExecutor.exec({ target: iosTarget, driver: 'agent-device', args: ['record', 'start'] });
        expect(s.code).toBe(0);
        const st = await autoExecutor.exec({ target: iosTarget, driver: 'agent-device', args: ['record', 'stop'] });
        expect(st.code).toBe(0);
        expect(st.artifact).toBeDefined();
        extraIds.push(st.artifact?.id ?? '');
      }

      // Clip #1 is still intact and finishes its chunked transfer cleanly.
      const clip1Part2 = await autoExecutor.readArtifactChunk(sessionId, clip1Id, 5, 32);
      expect(clip1Part2.eof).toBe(true);
      expect(
        Buffer.concat([Buffer.from(clip1Part1.base64, 'base64'), Buffer.from(clip1Part2.base64, 'base64')]).toString(
          'utf8',
        ),
      ).toBe('FAKE_MP4_BYTES');
      autoExecutor.ackArtifact(sessionId, clip1Id);

      // Retrying `record stop` after a failed download re-delivers the most recent unacknowledged recording without re-running the driver.
      extraEnv.TEST_RECORD_STOP_FAIL = '1';
      const retryStop = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(retryStop.code).toBe(0);
      expect(retryStop.artifact?.id).toBe(extraIds.at(-1));
      const retried = await readAllArtifactChunks(autoExecutor, sessionId, retryStop.artifact, 16);
      expect(retried.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
      autoExecutor.ackArtifact(sessionId, retried.id);
      extraEnv.TEST_RECORD_STOP_FAIL = '0';

      // Clean up any remaining unacked recordings and verify a 5th recording still starts and stops cleanly.
      for (const id of extraIds) autoExecutor.ackArtifact(sessionId, id);
      const afterAckStop = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(afterAckStop.refusal?.code).toBe('STIM_BAD_ARG');

      // Four failed downloads (read to EOF, never acked) do not block a 5th `record start` / `record stop`.
      const failedIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const s = await autoExecutor.exec({ target: iosTarget, driver: 'agent-device', args: ['record', 'start'] });
        expect(s.code).toBe(0);
        const st = await autoExecutor.exec({ target: iosTarget, driver: 'agent-device', args: ['record', 'stop'] });
        expect(st.code).toBe(0);
        const full = await readAllArtifactChunks(autoExecutor, sessionId, st.artifact, 32);
        expect(full.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
        failedIds.push(full.id);
      }
      const fifthStart = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'start'],
      });
      expect(fifthStart.code).toBe(0);
      const fifthStop = await autoExecutor.exec({
        target: iosTarget,
        driver: 'agent-device',
        args: ['record', 'stop'],
      });
      expect(fifthStop.code).toBe(0);
      const fifthData = await readAllArtifactChunks(autoExecutor, sessionId, fifthStop.artifact, 32);
      expect(fifthData.buffer.toString('utf8')).toBe('FAKE_MP4_BYTES');
      autoExecutor.ackArtifact(sessionId, fifthData.id);
      for (const id of failedIds) autoExecutor.ackArtifact(sessionId, id);
    } finally {
      extraEnv.TEST_RECORD_STOP_FAIL = '0';
      await autoExecutor.close();
    }
  });

  test('captured Argent PID with a foreign cwd is not signaled during teardown', async () => {
    const sA = randomUUID();
    const sB = randomUUID();
    const homeA = join(areaFor(sA), 'argent');
    const workdirB = join(areaFor(sB), 'argent', 'workdir');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(workdirB, { recursive: true });

    const readyB = join(root, 'captured-foreign-b.ready');
    const sharedToolServer = join(root, 'captured-foreign-tool-server.cjs');
    writeFileSync(
      sharedToolServer,
      `require('node:fs').writeFileSync(${JSON.stringify(readyB)}, String(process.pid)); setInterval(() => {}, 10_000);\n`,
    );
    const procB = spawn(process.execPath, [sharedToolServer, 'start'], { cwd: workdirB, stdio: 'ignore' });
    try {
      const pidB = procB.pid;
      expect(pidB).toBeTypeOf('number');
      await vi.waitFor(() => expect(existsSync(readyB)).toBe(true), { timeout: 5000 });

      // Fake argent script writes session B's PID into session A's tool-server.json during exec so post-exec captures it.
      const fakeArgentCapturingForeign = join(root, 'fake-argent-foreign-pid.cjs');
      writeFileSync(
        fakeArgentCapturingForeign,
        `const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(
  path.join(process.env.ARGENT_HOME_DIR, 'tool-server.json'),
  JSON.stringify({ pid: ${pidB}, bundlePath: ${JSON.stringify(sharedToolServer)}, host: '127.0.0.1', port: 45559 })
);
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`,
      );
      const foreignExec = new HostedAgentExecutor({
        setting: () => 'argent',
        env: () => ({ ...process.env, ...extraEnv }),
        sessionArea: areaFor,
        resolveAgentDeviceBin: () => ({ command: process.execPath, args: [fakeAgentDevice] }),
        resolveArgentBin: () => ({ command: process.execPath, args: [fakeArgentCapturingForeign] }),
      });
      try {
        const res = await foreignExec.exec({
          target: { platform: 'ios', session: sA, udid: '11111111-1111-4111-8111-111111111111' },
          driver: 'argent',
          args: ['describe'],
        });
        expect(res.code).toBe(0);
        await foreignExec.appStopped(sA);
        let bAlive = false;
        try {
          if (pidB !== undefined) {
            process.kill(pidB, 0);
            bAlive = true;
          }
        } catch {
          bAlive = false;
        }
        expect(bAlive).toBe(true);
      } finally {
        await foreignExec.close();
      }
    } finally {
      try {
        procB.kill('SIGKILL');
      } catch {}
    }
  });
});
