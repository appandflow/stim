import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceStateDir } from '@stim-cli/core';
import type { DeviceHostAgentExecParams, DeviceHostAgentExecResult } from '@stim-cli/core/protocol';
import { workspaceLogsDir } from '@stim-cli/core/state';
import { runCli } from '../cli/define-op.ts';
import agentDeviceCommand from '../commands/agent-device.ts';
import argentCommand from '../commands/argent.ts';

const rpcCalls: Array<{ machine: string; method: string; params: DeviceHostAgentExecParams }> = [];
let rpcHandler: (
  params: DeviceHostAgentExecParams,
) => Promise<DeviceHostAgentExecResult> | DeviceHostAgentExecResult = () => ({
  code: 0,
  signal: null,
  stdout: 'ok\n',
  stderr: '',
});

vi.mock('../device-host/hosted-client.ts', () => ({
  connectHost: async (machine: string) => ({
    machine,
    credential: {
      machine,
      transport: machine.startsWith('local:') ? 'local' : 'tailscale',
      address: machine.startsWith('local:') ? '10.0.0.92' : 'mini.tail.ts.net',
      state: 'approved',
      requestedAt: '2026-12-12T00:00:00.000Z',
      serverKey: 'S'.repeat(43),
      deviceId: 'client',
    },
    connection: {
      request: async (method: string, params: DeviceHostAgentExecParams) => {
        rpcCalls.push({ machine, method, params });
        return await rpcHandler(params);
      },
      close: () => {},
    },
  }),
  call: async (
    host: { machine: string; connection: { request: (m: string, p: DeviceHostAgentExecParams) => Promise<unknown> } },
    method: string,
    params: DeviceHostAgentExecParams,
  ) => host.connection.request(method, params),
}));

let home: string;
let app: string;
const SESSION = '12345678-1234-4234-8234-123456789abc';

beforeEach(() => {
  rpcCalls.length = 0;
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-hosted-rpc-cli-')));
  app = join(home, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ version: 2, projects: { [app]: { metroPort: 8082, platforms: {} } }, repos: {} }),
  );
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_DAEMON', 'off');
  mkdirSync(workspaceStateDir(app), { recursive: true });
  mkdirSync(workspaceLogsDir(app), { recursive: true });
  // Ensure neither agent-device nor argent is resolvable locally!
  vi.stubEnv('STIM_AGENT_DEVICE_BIN', join(home, 'missing-agent-device'));
  vi.stubEnv('STIM_ARGENT_BIN', join(home, 'missing-argent'));
  vi.stubEnv('PATH', join(home, 'empty-bin'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function invoke(command: typeof agentDeviceCommand, argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => stdout.push(`${args.join(' ')}\n`));
  const cwd = process.cwd();
  process.chdir(app);
  process.exitCode = 0;
  try {
    await runCli(command, argv, { version: '0.0.0' });
    return { code: process.exitCode ?? 0, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    process.chdir(cwd);
    outSpy.mockRestore();
    errSpy.mockRestore();
    logSpy.mockRestore();
  }
}

test.each(['mac-mini', 'local:10.0.0.92'])(
  'stim agent-device mirrors hosted iOS commands and artifacts over device-host.agent.exec on %s without local binary',
  async (machine) => {
    writeFileSync(
      join(workspaceStateDir(app), 'state.json'),
      JSON.stringify({
        ios: {
          host: {
            machine,
            session: SESSION,
            agent: { driver: 'auto', drivers: ['agent-device', 'argent'], command: 'stim agent-device' },
          },
        },
      }),
    );

    const pngBytes = Buffer.from('HOSTED_PNG');
    const mp4Bytes = Buffer.from('HOSTED_MP4');
    rpcHandler = (params) => {
      if (params.args[0] === 'screenshot') {
        return {
          code: 0,
          signal: null,
          stdout: 'captured\n',
          stderr: '',
          artifact: { base64: pngBytes.toString('base64'), bytes: pngBytes.length, ext: '.png' },
        };
      }
      if (params.args[0] === 'record' && params.args[1] === 'stop') {
        return {
          code: 0,
          signal: null,
          stdout: 'stopped\n',
          stderr: '',
          artifact: { base64: mp4Bytes.toString('base64'), bytes: mp4Bytes.length, ext: '.mp4' },
        };
      }
      return { code: 0, signal: null, stdout: 'snapshot ok\n', stderr: 'note\n' };
    };

    const snap = await invoke(agentDeviceCommand, ['snapshot', '-i']);
    expect(snap.code).toBe(0);
    expect(snap.stdout).toContain('snapshot ok');
    expect(snap.stderr).toContain('note');
    expect(rpcCalls[0]).toEqual({
      machine,
      method: 'device-host.agent.exec',
      params: { session: SESSION, driver: 'agent-device', args: ['snapshot', '-i'] },
    });

    const shotDest = join(home, 'out', 'screen.png');
    const shot = await invoke(agentDeviceCommand, ['screenshot', shotDest]);
    expect(shot.code).toBe(0);
    expect(readFileSync(shotDest)).toEqual(pngBytes);
    // Client local path must never be sent to host
    expect(rpcCalls[1]?.params.args).toEqual(['screenshot']);
    expect(rpcCalls[1]?.params.artifactExt).toBe('.png');

    const recDest = join(home, 'out', 'demo.mp4');
    const recStart = await invoke(agentDeviceCommand, ['record', 'start', recDest]);
    expect(recStart.code).toBe(0);
    expect(rpcCalls[2]?.params.args).toEqual(['record', 'start']);
    expect(rpcCalls[2]?.params.artifactExt).toBe('.mp4');

    const recStop = await invoke(agentDeviceCommand, ['record', 'stop']);
    expect(recStop.code).toBe(0);
    expect(readFileSync(recDest)).toEqual(mp4Bytes);
  },
);

test('stim argent mirrors hosted Android commands and artifacts over RPC without local binary, and refuses hosted macOS', async () => {
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      android: {
        host: {
          machine: 'local:10.0.0.92',
          session: SESSION,
          agent: { driver: 'argent', drivers: ['argent'], command: 'stim argent' },
        },
      },
    }),
  );

  const pngBytes = Buffer.from('ARGENT_HOSTED_PNG');
  rpcHandler = (params) => {
    if (params.args[0] === 'screenshot') {
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":true}\n',
        stderr: '',
        artifact: { base64: pngBytes.toString('base64'), bytes: pngBytes.length, ext: '.png' },
      };
    }
    return { code: 0, signal: null, stdout: '{"tree":[]}\n', stderr: '' };
  };

  const desc = await invoke(argentCommand, ['describe']);
  expect(desc.code).toBe(0);
  expect(desc.stdout).toContain('{"tree":[]}');
  expect(rpcCalls[0]).toEqual({
    machine: 'local:10.0.0.92',
    method: 'device-host.agent.exec',
    params: { session: SESSION, driver: 'argent', args: ['describe'] },
  });

  const shotDest = join(home, 'out', 'argent.png');
  const shot = await invoke(argentCommand, ['screenshot', '--out', shotDest]);
  expect(shot.code).toBe(0);
  expect(readFileSync(shotDest)).toEqual(pngBytes);
  expect(rpcCalls[1]?.params.args).toEqual(['screenshot']);
  expect(rpcCalls[1]?.params.artifactExt).toBe('.png');

  // Hosted macOS -> agent-device succeeds over RPC, argent refuses cleanly
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      macos: {
        launchId: 'launch-1',
        arguments: [],
        product: 'Fixture',
        bundle: '/app/Fixture.app',
        bundleId: 'dev.stim.fixture.hosted1',
        executable: '/app/Fixture.app/Contents/MacOS/Fixture',
        host: {
          machine: 'mac-mini',
          appSlot: 1,
          appAttempt: 'app-1',
          session: SESSION,
          bundleId: 'dev.stim.fixture.hosted1',
          agent: { driver: 'agent-device', drivers: ['agent-device'], command: 'stim agent-device' },
        },
        build: { state: 'ok', startedAt: '2026-12-12T00:00:00Z' },
      },
    }),
  );

  const macAgentDevice = await invoke(agentDeviceCommand, ['snapshot', '-i']);
  expect(macAgentDevice.code).toBe(0);
  expect(rpcCalls.at(-1)).toEqual({
    machine: 'mac-mini',
    method: 'device-host.agent.exec',
    params: { session: SESSION, driver: 'agent-device', args: ['snapshot', '-i'] },
  });

  const countBefore = rpcCalls.length;
  const macArgent = await invoke(argentCommand, ['describe']);
  expect(macArgent.code).not.toBe(0);
  expect(rpcCalls).toHaveLength(countBefore);
});
