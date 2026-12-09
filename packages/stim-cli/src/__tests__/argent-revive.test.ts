import { createServer } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { workspaceStateDir } from '@stim-cli/core';
import { releaseClaim, tryAcquireClaim } from '@stim-cli/core/ownership-claim';
import { stimdClaimRoot, stimdSocket, workspaceLogsDir } from '@stim-cli/core/state';
import { runCli } from '../cli/define-op.ts';
import argentCommand from '../commands/argent.ts';
import { withDrainingCancellation } from '../engine/operation-state.ts';
import { resetExecutor, setExecutor } from '../exec.ts';

import { runOperation } from '../run-operation.ts';

vi.mock('../run-operation.ts', () => ({
  runOperation: vi.fn<typeof import('../run-operation.ts').runOperation>(async () => ({ admitted: 'revive' })),
}));
vi.mock('../commands/ios.ts', () => ({
  runIosOperation: vi.fn<typeof import('../commands/ios.ts').runIosOperation>(),
}));
vi.mock('../devices/android.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/android.ts')>()),
  resolveOwnedAvdSerialAsync: vi.fn<typeof import('../devices/android.ts').resolveOwnedAvdSerialAsync>(async () => ({
    notRunning: true,
  })),
}));
vi.mock('../devices/ios.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/ios.ts')>()),
  listAllIosSimsAsync: vi.fn<typeof import('../devices/ios.ts').listAllIosSimsAsync>(async () => []),
  resolveOwnedIosSim: vi.fn<typeof import('../devices/ios.ts').resolveOwnedIosSim>(() => ({
    sim: {
      udid: 'U1',
      name: 'stim-app',
      state: 'Shutdown',
      runtime: 'iOS-26',
      deviceTypeIdentifier: 'iPhone',
      available: true,
    },
  })),
}));
import { resolveOwnedAvdSerialAsync } from '../devices/android.ts';
import { runIosOperation } from '../commands/ios.ts';

let home: string;
let root: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-argent-revive-')));
  root = join(home, 'app');
  mkdirSync(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_DAEMON', 'off');
  vi.stubEnv('ARGENT_HOME_DIR', join(home, 'argent-home'));
  vi.stubEnv('ARGENT_TOOLS_URL', '');
  vi.mocked(runOperation).mockClear();
  vi.mocked(resolveOwnedAvdSerialAsync).mockClear();
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 2,
      projects: {
        [root]: { metroPort: 8082, platforms: { ios: { deviceUdid: 'U1', owned: true } } },
      },
      repos: {},
    }),
  );
  mkdirSync(workspaceStateDir(root), { recursive: true });
  writeFileSync(
    join(workspaceStateDir(root), 'state.json'),
    JSON.stringify({
      devServerStop: { reason: 'idle', at: '2026-11-01T10:30:00.000Z', idleMinutes: 15 },
      launches: {
        ios: {
          appId: 'com.example.app',
          deviceId: 'U1',
          metroPort: 8082,
          release: true,
          launchedAt: '2026-11-01T10:00:00.000Z',
        },
      },
    }),
  );
  const binDir = join(root, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, process.platform === 'win32' ? 'argent.cmd' : 'argent');
  writeFileSync(
    bin,
    process.platform === 'win32'
      ? `@echo off\r\necho ran > "${join(home, 'ran')}"\r\n`
      : `#!/bin/sh\necho ran > ${JSON.stringify(join(home, 'ran'))}\n`,
  );
  if (process.platform !== 'win32') chmodSync(bin, 0o755);
});

afterEach(() => {
  resetExecutor();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

test('automatic revive interrupted during stim argent emits STIM_CANCELLED and skips running argent', async () => {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void out.push(String(line)));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('unexpected process.exit');
  });
  vi.mocked(runIosOperation).mockImplementation(async (context, _root, _options, _deps, onFailure) =>
    withDrainingCancellation(context, context.signal, async () => {
      process.emit('SIGINT');
      onFailure?.({ code: 'STIM_CANCELLED', message: 'The run was cancelled.', remedy: null });
      return null;
    }),
  );

  await runCli(argentCommand, ['describe', '--json'], { version: '0.0.0' });
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ code: 'STIM_CANCELLED' });
  expect(process.exitCode).toBe(130);
  expect(runIosOperation).toHaveBeenCalled();
  expect(existsSync(join(home, 'ran'))).toBe(false);
});

test('refuses invalid Android ADB config before reviving an idle-stopped emulator', async () => {
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 2,
      projects: {
        [root]: { metroPort: 8082, platforms: { android: { avdName: 'stim-app', owned: true } } },
      },
      repos: {},
    }),
  );
  writeFileSync(
    join(workspaceStateDir(root), 'state.json'),
    JSON.stringify({
      devServerStop: { reason: 'idle', at: '2026-11-01T10:30:00.000Z', idleMinutes: 15 },
      launches: {
        android: {
          appId: 'com.example.app',
          deviceId: 'emulator-5554',
          metroPort: 8082,
          release: false,
          launchedAt: '2026-11-01T10:00:00.000Z',
        },
      },
    }),
  );
  vi.stubEnv('ANDROID_ADB_SERVER_ADDRESS', '10.0.0.5');
  vi.stubEnv('ADB_SERVER_SOCKET', '');
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void out.push(String(line)));
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await runCli(argentCommand, ['describe', '--platform', 'android', '--json'], { version: '0.0.0' });
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0] ?? '')).toMatchObject({
    code: 'STIM_BAD_ARG',
    remedy: expect.stringContaining('ANDROID_ADB_SERVER_ADDRESS'),
  });
  expect(process.exitCode).toBe(1);
  expect(resolveOwnedAvdSerialAsync).not.toHaveBeenCalled();
  expect(runOperation).not.toHaveBeenCalled();
  expect(existsSync(join(home, 'ran'))).toBe(false);
});

test('passes the explicit canonical ADB endpoint to Android device discovery', async () => {
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 2,
      projects: {
        [root]: { metroPort: 8082, platforms: { android: { avdName: 'stim-app', owned: true } } },
      },
      repos: {},
    }),
  );
  writeFileSync(join(workspaceStateDir(root), 'state.json'), JSON.stringify({}));
  vi.stubEnv('ADB_SERVER_SOCKET', 'tcp:localhost:5039');
  vi.stubEnv('ANDROID_ADB_SERVER_PORT', '');
  vi.stubEnv('ANDROID_ADB_SERVER_ADDRESS', '');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await runCli(argentCommand, ['describe', '--platform', 'android', '--json'], { version: '0.0.0' });
  expect(resolveOwnedAvdSerialAsync).toHaveBeenCalledWith(
    'stim-app',
    expect.objectContaining({
      operation: expect.objectContaining({
        env: expect.objectContaining({
          ADB_SERVER_SOCKET: 'tcp:127.0.0.1:5039',
          ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1',
          ANDROID_ADB_SERVER_PORT: '5039',
        }),
      }),
    }),
  );
});

test.skipIf(process.platform === 'win32')(
  'synchronous spawn throw still writes agent_failed and publishes presence phase end',
  async () => {
    writeFileSync(join(workspaceStateDir(root), 'state.json'), JSON.stringify({}));
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setExecutor({
      spawn: () => {
        throw new Error('batch guard refused spawn');
      },
    });

    const socket = stimdSocket();
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    const claim = tryAcquireClaim({ root: stimdClaimRoot(), mode: 'exclusive', label: 'stimd' }).acquired;
    const published: unknown[] = [];
    const listener = createServer((peer) => {
      peer.setEncoding('utf8');
      peer.on('data', (data: string) => {
        for (const line of data.split('\n').filter(Boolean)) {
          const { op, params } = JSON.parse(line);
          if (op === 'presence.publish') {
            published.push(params);
            peer.write(`${JSON.stringify({ op: 'presence', forwarded: true })}\n`);
          } else {
            peer.write(`${JSON.stringify({ op: op ?? 'hello' })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => listener.listen(socket, resolve));
    try {
      await runCli(argentCommand, ['gesture-tap', '--x', '0.5', '--y', '0.5'], { version: '0.0.0' });
      expect(process.exitCode).toBe(127);
      const written = readFileSync(join(workspaceLogsDir(root), 'argent-agent.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(written).toEqual([
        expect.objectContaining({
          src: 'agent',
          level: 'error',
          event: 'agent_failed',
          command: 'gesture-tap',
          deviceId: 'U1',
          presencePublished: true,
        }),
      ]);
      expect(published).toEqual([
        { workspace: root, platform: 'ios', command: 'gesture-tap', phase: 'start' },
        { workspace: root, platform: 'ios', command: 'gesture-tap', phase: 'end' },
      ]);
    } finally {
      listener.close();
      if (claim) releaseClaim(claim);
    }
  },
);
