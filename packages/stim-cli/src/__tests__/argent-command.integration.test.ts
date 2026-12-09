import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseClaim, tryAcquireClaim } from '@stim-cli/core/ownership-claim';
import { stimdClaimRoot, stimdSocket, workspaceLogsDir } from '@stim-cli/core/state';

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

const runCli = (args: string[], cwd = app, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: {
      ...process.env,
      STIM_HOME: home,
      STIM_DAEMON: 'off',
      ARGENT_HOME_DIR: argentHome,
      ARGENT_TOOLS_URL: '',
      PATH: `${pathBinDir}:${process.env.PATH ?? ''}`,
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });

describe.skipIf(process.platform === 'win32')('stim argent CLI integration', () => {
  test('injects workspace device into argent run, passes stdout/exit code through, and logs agent_action and agent_failed to stim logs --source agent', () => {
    const ok = runCli(['argent', 'gesture-tap', '--x', '0.5', '--y', '0.25', '--slot', 'tablet', '--json']);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({
      source: 'default',
      argv: ['run', 'gesture-tap', '--x', '0.5', '--y', '0.25', '--json', '--udid', 'SIM-TABLET'],
      udidEnv: 'SIM-TABLET',
    });
    expect(ok.stderr).toContain('argent stderr note');

    const failed = runCli(['argent', 'screenshot', '--fail', '--json']);
    expect(failed.status).toBe(4);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      argv: ['run', 'screenshot', '--fail', '--json', '--udid', 'SIM-1'],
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

  test('refuses foreign remote tool-servers via ARGENT_TOOLS_URL or link.json', () => {
    const envBlocked = runCli(['argent', 'describe', '--json'], app, {
      ARGENT_TOOLS_URL: 'http://remote.example:4321',
    });
    expect(envBlocked.status).toBe(1);
    expect(JSON.parse(envBlocked.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      remedy: expect.stringContaining('ARGENT_TOOLS_URL'),
    });

    writeFileSync(
      join(argentHome, 'link.json'),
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
  });

  test('publishes live presence start and end with normalized gesture over stimd socket', async () => {
    const socket = stimdSocket();
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    const claim = tryAcquireClaim({ root: stimdClaimRoot(), mode: 'exclusive', label: 'stimd' }).acquired;
    const published: unknown[] = [];
    const listener = createServer((peer) => {
      peer.setEncoding('utf8');
      peer.on('data', (data: string) => {
        for (const line of data.split('\n').filter(Boolean)) {
          const { op, params } = JSON.parse(line);
          if (op === 'presence.publish') published.push(params);
          peer.write(`${JSON.stringify({ op: op ?? 'hello' })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => listener.listen(socket, resolve));
    try {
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
      const exitCode = await new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        argv: [
          'run',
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
          '--udid',
          'SIM-1',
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
    } finally {
      listener.close();
      if (claim) releaseClaim(claim);
    }
  });
});
