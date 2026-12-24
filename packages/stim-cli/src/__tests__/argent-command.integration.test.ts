import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceStateDir } from '@stim-cli/core';
import { releaseClaim, tryAcquireClaim } from '@stim-cli/core/ownership-claim';
import { argentAdbHomeDir, stimdClaimRoot, stimdSocket, workspaceLogsDir } from '@stim-cli/core/state';
import { deviceLeasePath, LEASE_VERSION } from '../engine/device-lease.ts';

const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));

function writeFakeArgent(file: string, source: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!${process.execPath}\n${source}`);
  chmodSync(file, 0o755);
}

const FAKE_ARGENT = `
const args = process.argv.slice(2);
const payload = {
  source: process.env.FAKE_ARGENT_SOURCE ?? 'default',
  argv: args,
  udidEnv: process.env.ARGENT_UDID ?? null,
  argentHomeDir: process.env.ARGENT_HOME_DIR ?? null,
  adbServerPort: process.env.ANDROID_ADB_SERVER_PORT ?? null,
  adbServerAddress: process.env.ANDROID_ADB_SERVER_ADDRESS ?? null,
  adbServerSocket: process.env.ADB_SERVER_SOCKET ?? null,
};
if (args[1] === 'screenshot' && args.includes('--fail')) {
  process.stdout.write(JSON.stringify(payload) + '\\n');
  process.stderr.write('argent screenshot failed\\n');
  process.exit(4);
}
process.stdout.write(JSON.stringify(payload) + '\\n');
process.stderr.write('argent stderr note\\n');
process.exit(0);
`;

let home: string;
let app: string;
let pathBinDir: string;
let argentHome: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-argent-cli-')));
  app = join(home, 'app');
  pathBinDir = join(home, 'path-bin');
  argentHome = join(home, 'argent-home');
  mkdirSync(app);
  mkdirSync(pathBinDir);
  mkdirSync(argentHome);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 2,
      projects: {
        [app]: {
          metroPort: 8082,
          platforms: {
            ios: { deviceUdid: 'SIM-1', owned: true },
          },
          deviceSlots: {
            tablet: { ios: { deviceUdid: 'SIM-TABLET', owned: true } },
          },
        },
      },
      repos: {},
    }),
  );
  writeFakeArgent(join(pathBinDir, 'argent'), FAKE_ARGENT);
  vi.stubEnv('STIM_HOME', home);
  mkdirSync(workspaceLogsDir(app), { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const runCli = (args: string[], cwd = app, env: NodeJS.ProcessEnv = {}) => {
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    STIM_HOME: home,
    STIM_DAEMON: 'off',
    ARGENT_HOME_DIR: argentHome,
    ARGENT_TOOLS_URL: '',
    PATH: `${pathBinDir}:${process.env.PATH ?? ''}`,
    ...env,
  };
  if (!('ANDROID_ADB_SERVER_PORT' in env)) delete merged.ANDROID_ADB_SERVER_PORT;
  if (!('ANDROID_ADB_SERVER_ADDRESS' in env)) delete merged.ANDROID_ADB_SERVER_ADDRESS;
  if (!('ADB_SERVER_SOCKET' in env)) delete merged.ADB_SERVER_SOCKET;
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: merged,
    encoding: 'utf8',
    timeout: 60_000,
  });
};

describe.skipIf(process.platform === 'win32')('stim argent CLI integration', { timeout: 30_000 }, () => {
  test('injects workspace device into argent run, passes stdout/exit code through, and logs agent_action and agent_failed to stim logs --source agent', () => {
    const ok = runCli(['argent', 'gesture-tap', '--x', '0.5', '--y', '0.25', '--slot', 'tablet', '--json']);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({
      source: 'default',
      argv: ['run', 'gesture-tap', '--udid', 'SIM-TABLET', '--x', '0.5', '--y', '0.25', '--json'],
      udidEnv: 'SIM-TABLET',
      argentHomeDir: argentHome,
      adbServerPort: null,
      adbServerAddress: null,
      adbServerSocket: null,
    });
    expect(ok.stderr).toContain('argent stderr note');

    const failed = runCli(['argent', 'screenshot', '--fail', '--json']);
    expect(failed.status).toBe(4);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      argv: ['run', 'screenshot', '--udid', 'SIM-1', '--fail', '--json'],
      udidEnv: 'SIM-1',
    });
    expect(failed.stderr).toContain('argent screenshot failed');

    const logFile = join(workspaceLogsDir(app), 'argent-agent.ndjson');
    const written = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({
      src: 'agent',
      level: 'info',
      event: 'agent_action',
      command: 'gesture-tap',
      platform: 'ios',
      deviceId: 'SIM-TABLET',
      slot: 'tablet',
      gesture: { kind: 'tap', from: { x: 0.5, y: 0.25 }, durationMs: 0 },
      msg: 'argent gesture-tap',
    });
    expect(written[0].presencePublished).toBeUndefined();
    expect(typeof written[0].startedAt).toBe('number');
    expect(typeof written[0].durationMs).toBe('number');
    expect(written[1]).toMatchObject({
      src: 'agent',
      level: 'error',
      event: 'agent_failed',
      command: 'screenshot',
      platform: 'ios',
      deviceId: 'SIM-1',
      msg: 'argent screenshot',
    });
    expect(written[1].presencePublished).toBeUndefined();

    const queried = runCli(['logs', '--source', 'agent', '--json']);
    expect(queried.status).toBe(0);
    const records = queried.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'agent_action',
          command: 'gesture-tap',
          deviceId: 'SIM-TABLET',
          slot: 'tablet',
        }),
        expect.objectContaining({ event: 'agent_failed', command: 'screenshot', deviceId: 'SIM-1' }),
      ]),
    );
  });

  test('prefers project-local node_modules/.bin/argent over PATH and refuses cleanly when missing', () => {
    const localBin = join(app, 'node_modules', '.bin', 'argent');
    writeFakeArgent(localBin, `process.env.FAKE_ARGENT_SOURCE = 'project-local';\n${FAKE_ARGENT}`);

    const localRes = runCli(['argent', 'describe', '--json']);
    expect(localRes.status).toBe(0);
    expect(JSON.parse(localRes.stdout).source).toBe('project-local');

    rmSync(localBin);
    const missing = runCli(['argent', 'describe', '--json'], app, { PATH: '/nonexistent' });
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      code: 'STIM_NO_DEVICE',
      remedy: expect.stringContaining('@swmansion/argent'),
    });
  });

  test('refuses foreign remote tool-servers via ARGENT_TOOLS_URL, link.json, and non-loopback tool-server-*.json including named-tool --help', () => {
    const envBlocked = runCli(['argent', 'describe', '--json'], app, {
      ARGENT_TOOLS_URL: 'http://remote.example:4321',
    });
    expect(envBlocked.status).toBe(1);
    expect(JSON.parse(envBlocked.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('ARGENT_TOOLS_URL'),
    });

    const namedHelpBlocked = runCli(['argent', 'describe', '--help', '--json'], app, {
      ARGENT_TOOLS_URL: 'http://remote.example:4321',
    });
    expect(namedHelpBlocked.status).toBe(1);
    expect(JSON.parse(namedHelpBlocked.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('ARGENT_TOOLS_URL'),
    });

    const bareHelpAllowed = runCli(['argent', 'run', '--help'], app, {
      ARGENT_TOOLS_URL: 'http://remote.example:4321',
    });
    expect(bareHelpAllowed.status).toBe(0);
    expect(JSON.parse(bareHelpAllowed.stdout)).toMatchObject({ argv: ['run', '--help'] });

    const linkFile = join(argentHome, 'link.json');
    writeFileSync(
      linkFile,
      JSON.stringify({
        url: 'http://remote.example:4321',
        host: 'remote.example',
        port: 4321,
        createdAt: '2026-12-09T00:00:00Z',
      }),
    );
    const linkBlocked = runCli(['argent', 'describe', '--json']);
    expect(linkBlocked.status).toBe(1);
    expect(JSON.parse(linkBlocked.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('argent unlink'),
    });
    rmSync(linkFile);

    const localServerFile = join(argentHome, 'tool-server-local.json');
    writeFileSync(localServerFile, JSON.stringify({ host: '127.0.0.1', port: 4321, url: 'http://127.0.0.1:4321' }));
    expect(runCli(['argent', 'describe', '--json']).status).toBe(0);

    const wildcardIpv4File = join(argentHome, 'tool-server-wildcard-v4.json');
    writeFileSync(wildcardIpv4File, JSON.stringify({ host: '0.0.0.0', port: 4322, url: 'http://0.0.0.0:4322' }));
    expect(runCli(['argent', 'describe', '--json']).status).toBe(0);

    const wildcardIpv6File = join(argentHome, 'tool-server-wildcard-v6.json');
    writeFileSync(wildcardIpv6File, JSON.stringify({ host: '::', port: 4323, url: 'http://[::]:4323' }));
    expect(runCli(['argent', 'describe', '--json']).status).toBe(0);

    const remoteServerFile = join(argentHome, 'tool-server-remote.json');
    writeFileSync(remoteServerFile, JSON.stringify({ host: '10.0.0.5', port: 4321, url: 'http://10.0.0.5:4321' }));
    const serverBlocked = runCli(['argent', 'describe', '--json']);
    expect(serverBlocked.status).toBe(1);
    expect(JSON.parse(serverBlocked.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('argent unlink'),
    });
    const serverHelpBlocked = runCli(['argent', 'describe', '--help', '--json']);
    expect(serverHelpBlocked.status).toBe(1);
    expect(JSON.parse(serverHelpBlocked.stdout)).toMatchObject({ code: 'STIM_BAD_ARG' });
  });

  test('isolates Android calls into per-ADB-endpoint ARGENT_HOME_DIR, validates loopback ADB env, and refuses conflicting configs', () => {
    const leasePath = deviceLeasePath('android', 'PIXEL-1');
    mkdirSync(dirname(leasePath), { recursive: true });
    writeFileSync(
      leasePath,
      JSON.stringify({
        version: LEASE_VERSION,
        platform: 'android',
        id: 'PIXEL-1',
        deviceName: 'Pixel 9',
        holder: app,
        token: 'tok-1',
        grantedAt: '2026-12-09T00:00:00.000Z',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    mkdirSync(workspaceStateDir(app), { recursive: true });
    writeFileSync(
      join(workspaceStateDir(app), 'state.json'),
      JSON.stringify({
        deviceLeases: {
          android: { id: 'PIXEL-1', token: 'tok-1', kind: 'explicit' },
        },
      }),
    );

    // Even when a live tool-server record exists in caller's ARGENT_HOME_DIR, Android default-port calls
    // isolate into their own scoped ARGENT_HOME_DIR rather than reusing an unscoped server.
    writeFileSync(
      join(argentHome, 'tool-server-live.json'),
      JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: 4321, url: 'http://127.0.0.1:4321' }),
    );
    const scopedDefaultHome = argentAdbHomeDir('127.0.0.1', 5037);
    const defaultPort = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_PORT: '',
      ADB_SERVER_SOCKET: '',
    });
    expect(defaultPort.status).toBe(0);
    expect(JSON.parse(defaultPort.stdout)).toMatchObject({
      argv: ['run', 'describe', '--udid', 'PIXEL-1', '--json'],
      udidEnv: 'PIXEL-1',
      argentHomeDir: scopedDefaultHome,
      adbServerPort: '5037',
    });
    expect(statSync(scopedDefaultHome).mode & 0o777).toBe(0o700);

    // Consecutive calls on custom ADB port 5039 both succeed and share the same scoped ARGENT_HOME_DIR,
    // even after a live tool-server-*.json without adbServerPort is written there by call 1.
    const scopedCustomHome = argentAdbHomeDir('127.0.0.1', 5039);
    const customCall1 = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_PORT: '5039',
      ADB_SERVER_SOCKET: '',
    });
    expect(customCall1.status).toBe(0);
    expect(JSON.parse(customCall1.stdout)).toMatchObject({
      argentHomeDir: scopedCustomHome,
      adbServerPort: '5039',
    });
    writeFileSync(
      join(scopedCustomHome, 'tool-server-5039.json'),
      JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: 4329, url: 'http://127.0.0.1:4329' }),
    );
    const customCall2 = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_PORT: '5039',
      ADB_SERVER_SOCKET: '',
    });
    expect(customCall2.status).toBe(0);
    expect(JSON.parse(customCall2.stdout)).toMatchObject({
      argentHomeDir: scopedCustomHome,
      adbServerPort: '5039',
    });

    // ADB_SERVER_SOCKET=tcp:localhost:<port> is canonicalized to explicit IPv4 127.0.0.1 so adb and Argent
    // cannot diverge across IPv4/IPv6 loopback.
    const localhostSocket = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ADB_SERVER_SOCKET: 'tcp:localhost:5039',
      ANDROID_ADB_SERVER_PORT: '',
      ANDROID_ADB_SERVER_ADDRESS: '',
    });
    expect(localhostSocket.status).toBe(0);
    expect(JSON.parse(localhostSocket.stdout)).toMatchObject({
      argentHomeDir: scopedCustomHome,
      adbServerPort: '5039',
      adbServerAddress: '127.0.0.1',
      adbServerSocket: 'tcp:127.0.0.1:5039',
    });

    // IPv6 loopback ANDROID_ADB_SERVER_ADDRESS keeps brackets ([::1]) required by adb while isolating under ipv6-loopback-<port>.
    const ipv6Call = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_ADDRESS: '[::1]',
      ANDROID_ADB_SERVER_PORT: '5041',
      ADB_SERVER_SOCKET: '',
    });
    expect(ipv6Call.status).toBe(0);
    expect(JSON.parse(ipv6Call.stdout)).toMatchObject({
      argentHomeDir: argentAdbHomeDir('::1', 5041),
      adbServerPort: '5041',
      adbServerAddress: '[::1]',
    });

    const remoteAddress = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_ADDRESS: '10.0.0.5',
      ADB_SERVER_SOCKET: '',
    });
    expect(remoteAddress.status).toBe(1);
    expect(JSON.parse(remoteAddress.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('ANDROID_ADB_SERVER_ADDRESS'),
    });

    const nonStandardSocket = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock',
    });
    expect(nonStandardSocket.status).toBe(1);
    expect(JSON.parse(nonStandardSocket.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('stim agent-device --platform android'),
    });

    const homeConfig = join(argentHome, 'config.json');
    writeFileSync(homeConfig, JSON.stringify({ android: { adbServerPort: 5039 } }));
    const homeConflict = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_PORT: '5038',
      ADB_SERVER_SOCKET: '',
    });
    expect(homeConflict.status).toBe(1);
    expect(JSON.parse(homeConflict.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('stim agent-device --platform android'),
    });
    rmSync(homeConfig);

    const projectConfigDir = join(app, '.argent');
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.json'), JSON.stringify({ android: { adbServerPort: 5040 } }));
    const projectConflict = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_PORT: '',
      ADB_SERVER_SOCKET: '',
    });
    expect(projectConflict.status).toBe(1);
    expect(JSON.parse(projectConflict.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('stim agent-device --platform android'),
    });
    rmSync(projectConfigDir, { recursive: true, force: true });

    // Remote server records inside the scoped Android Argent home are also refused.
    writeFileSync(
      join(scopedCustomHome, 'tool-server-remote.json'),
      JSON.stringify({ host: '10.0.0.5', port: 4321, url: 'http://10.0.0.5:4321' }),
    );
    const scopedRemoteBlocked = runCli(['argent', 'describe', '--platform', 'android', '--json'], app, {
      ANDROID_ADB_SERVER_PORT: '5039',
      ADB_SERVER_SOCKET: '',
    });
    expect(scopedRemoteBlocked.status).toBe(1);
    expect(JSON.parse(scopedRemoteBlocked.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('argent unlink'),
    });
  });

  test('publishes live presence start and end with normalized gesture over stimd socket and records presencePublished only when forwarded', async () => {
    const socket = stimdSocket();
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    const claim = tryAcquireClaim({ root: stimdClaimRoot(), mode: 'exclusive', label: 'stimd' }).acquired;
    const published: unknown[] = [];
    let forwardPresence = true;
    const listener = createServer((peer) => {
      peer.setEncoding('utf8');
      peer.on('data', (data: string) => {
        for (const line of data.split('\n').filter(Boolean)) {
          const { op, params } = JSON.parse(line);
          if (op === 'presence.publish') {
            published.push(params);
            peer.write(`${JSON.stringify({ op: 'presence', forwarded: forwardPresence })}\n`);
          } else {
            peer.write(`${JSON.stringify({ op: op ?? 'hello' })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => listener.listen(socket, resolve));
    const runSwipe = () =>
      new Promise<{ exitCode: number | null; stdout: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            cli,
            'argent',
            'gesture-swipe',
            '--fromX',
            '0.5',
            '--fromY',
            '0.8',
            '--toX',
            '0.5',
            '--toY',
            '0.2',
            '--durationMs',
            '350',
            '--json',
          ],
          {
            cwd: app,
            env: {
              ...process.env,
              STIM_HOME: home,
              STIM_DAEMON: 'off',
              ARGENT_HOME_DIR: argentHome,
              ARGENT_TOOLS_URL: '',
              PATH: `${pathBinDir}:${process.env.PATH ?? ''}`,
            },
          },
        );
        let stdout = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
        child.once('close', (exitCode) => resolve({ exitCode, stdout }));
      });
    try {
      const first = await runSwipe();
      expect(first.exitCode).toBe(0);
      expect(JSON.parse(first.stdout)).toMatchObject({
        argv: [
          'run',
          'gesture-swipe',
          '--udid',
          'SIM-1',
          '--fromX',
          '0.5',
          '--fromY',
          '0.8',
          '--toX',
          '0.5',
          '--toY',
          '0.2',
          '--durationMs',
          '350',
          '--json',
        ],
      });
      expect(published).toEqual([
        { workspace: app, platform: 'ios', command: 'gesture-swipe', phase: 'start' },
        {
          workspace: app,
          platform: 'ios',
          command: 'gesture-swipe',
          phase: 'end',
          gesture: { kind: 'swipe', from: { x: 0.5, y: 0.8 }, to: { x: 0.5, y: 0.2 }, durationMs: 350 },
        },
      ]);

      forwardPresence = false;
      const second = await runSwipe();
      expect(second.exitCode).toBe(0);

      const records = readFileSync(join(workspaceLogsDir(app), 'argent-agent.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records).toHaveLength(2);
      expect(records[0].presencePublished).toBe(true);
      expect(records[1].presencePublished).toBeUndefined();
    } finally {
      listener.close();
      if (claim) releaseClaim(claim);
    }
  });
});
