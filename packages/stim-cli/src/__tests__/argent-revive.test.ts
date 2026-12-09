import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceStateDir } from '@stim-cli/core';
import { runCli } from '../cli/define-op.ts';
import argentCommand from '../commands/argent.ts';
import { withDrainingCancellation } from '../engine/operation-state.ts';

vi.mock('../run-operation.ts', () => ({ runOperation: async () => ({ admitted: 'revive' }) }));
vi.mock('../commands/ios.ts', () => ({
  runIosOperation: vi.fn<typeof import('../commands/ios.ts').runIosOperation>(),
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
