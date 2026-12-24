import { createHash } from 'node:crypto';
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
import { workspaceStateDir } from '@stim-cli/core';
import type { DeviceHostAgentExecResult } from '@stim-cli/core/protocol';
import { workspaceLogsDir } from '@stim-cli/core/state';
import { runCli } from '../cli/define-op.ts';
import agentDeviceCommand from '../commands/agent-device.ts';
import argentCommand from '../commands/argent.ts';

let connectCount = 0;
const rpcCalls: Array<{ connId: number; machine: string; method: string; params: Record<string, unknown> }> = [];
const hostArtifacts = new Map<string, Buffer>();
const ackedArtifacts: string[] = [];
let failNextChunkError: string | null = null;
let rpcHandler: (params: {
  args: string[];
  params: Record<string, unknown>;
}) => Promise<DeviceHostAgentExecResult> | DeviceHostAgentExecResult = () => ({
  code: 0,
  signal: null,
  stdout: 'ok\n',
  stderr: '',
});

function registerMockArtifact(id: string, data: Buffer) {
  hostArtifacts.set(id, data);
  return { id, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

vi.mock('../device-host/hosted-client.ts', () => ({
  connectHost: async (machine: string) => {
    const connId = ++connectCount;
    return {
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
        request: async (method: string, params: Record<string, unknown>) => {
          rpcCalls.push({ connId, machine, method, params });
          if (method === 'device-host.agent.exec') {
            const args = Array.isArray(params.args)
              ? params.args.filter((entry): entry is string => typeof entry === 'string')
              : [];
            return await rpcHandler({ args, params });
          }
          if (method === 'device-host.agent.artifact.chunk') {
            if (failNextChunkError) {
              const msg = failNextChunkError;
              failNextChunkError = null;
              throw new Error(msg);
            }
            const id = String(params.id);
            const offset = Number(params.offset);
            const length = Number(params.length);
            const buf = hostArtifacts.get(id);
            if (!buf) throw new Error('unknown artifact');
            const slice = buf.subarray(offset, offset + length);
            return {
              base64: slice.toString('base64'),
              bytes: slice.length,
              eof: offset + slice.length >= buf.length,
            };
          }
          if (method === 'device-host.agent.artifact.ack') {
            const id = String(params.id);
            ackedArtifacts.push(id);
            hostArtifacts.delete(id);
            return {};
          }
          throw new Error(`unexpected method: ${method}`);
        },
        close: () => {},
      },
    };
  },
  call: async (
    host: { machine: string; connection: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> } },
    method: string,
    params: Record<string, unknown>,
  ) => host.connection.request(method, params),
}));

let home: string;
let app: string;
const SESSION = '12345678-1234-4234-8234-123456789abc';

beforeEach(() => {
  connectCount = 0;
  rpcCalls.length = 0;
  hostArtifacts.clear();
  ackedArtifacts.length = 0;
  failNextChunkError = null;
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
  vi.stubEnv('STIM_AGENT_DEVICE_BIN', undefined);
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ agentDeviceBin: 'missing-agent-device' }));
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
          artifact: registerMockArtifact('shot-1', pngBytes),
        };
      }
      if (params.args[0] === 'record' && params.args[1] === 'stop') {
        return {
          code: 0,
          signal: null,
          stdout: 'stopped\n',
          stderr: '',
          artifact: registerMockArtifact('rec-1', mp4Bytes),
        };
      }
      return { code: 0, signal: null, stdout: 'snapshot ok\n', stderr: 'note\n' };
    };

    const snap = await invoke(agentDeviceCommand, ['snapshot', '-i']);
    expect(snap.code).toBe(0);
    expect(snap.stdout).toContain('snapshot ok');
    expect(snap.stderr).toContain('note');
    expect(rpcCalls[0]).toMatchObject({
      machine,
      method: 'device-host.agent.exec',
      params: { session: SESSION, driver: 'agent-device', args: ['snapshot', '-i'] },
    });

    const shotCallsStart = rpcCalls.length;
    const shotDest = join(home, 'out', 'screen.png');
    const shot = await invoke(agentDeviceCommand, ['screenshot', shotDest]);
    expect(shot.code).toBe(0);
    expect(readFileSync(shotDest)).toEqual(pngBytes);
    const shotSequence = rpcCalls.slice(shotCallsStart);
    // Client local path must never be sent to host, and exec -> chunk -> ack reuse the SAME connection
    expect(shotSequence.map((c) => c.method)).toEqual([
      'device-host.agent.exec',
      'device-host.agent.artifact.chunk',
      'device-host.agent.artifact.ack',
    ]);
    expect(new Set(shotSequence.map((c) => c.connId)).size).toBe(1);
    expect(shotSequence[0]?.params.args).toEqual(['screenshot']);
    expect(shotSequence[0]?.params.artifactExt).toBe('.png');
    expect(ackedArtifacts).toContain('shot-1');

    const recStartIdx = rpcCalls.length;
    const recDest = join(home, 'out', 'demo.mp4');
    const recStart = await invoke(agentDeviceCommand, ['record', 'start', recDest]);
    expect(recStart.code).toBe(0);
    expect(rpcCalls[recStartIdx]?.params.args).toEqual(['record', 'start']);
    expect(rpcCalls[recStartIdx]?.params.artifactExt).toBe('.mp4');

    const recStop = await invoke(agentDeviceCommand, ['record', 'stop']);
    expect(recStop.code).toBe(0);
    expect(readFileSync(recDest)).toEqual(mp4Bytes);
    expect(ackedArtifacts).toContain('rec-1');
  },
);

test('failed recording transfer leaves host artifact unacked and succeeds on record stop retry', async () => {
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      ios: {
        host: {
          machine: 'mac-mini',
          session: SESSION,
          agent: { driver: 'agent-device', drivers: ['agent-device'], command: 'stim agent-device' },
        },
      },
    }),
  );

  const mp4Bytes = Buffer.from('RECORDING_PAYLOAD_KEEP_ON_HOST');
  rpcHandler = (params) => {
    if (params.args[0] === 'record' && params.args[1] === 'stop') {
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":true}\n',
        stderr: '',
        artifact: registerMockArtifact('rec-keep', mp4Bytes),
      };
    }
    return { code: 0, signal: null, stdout: 'ok\n', stderr: '' };
  };

  const recDest = join(home, 'out', 'fail-write.mp4');
  expect((await invoke(agentDeviceCommand, ['record', 'start', recDest])).code).toBe(0);

  failNextChunkError = 'simulated stream interruption';
  const failedStop = await invoke(agentDeviceCommand, ['record', 'stop', '--json']);
  expect(failedStop.code).toBe(1);
  // Single refusal JSON object on stdout (no leaked exec stdout before failure)
  const parsed = JSON.parse(failedStop.stdout);
  expect(parsed.code).toBe('STIM_IO_ERROR');
  expect(parsed.message).toContain('simulated stream interruption');
  expect(parsed.remedy).toContain('stim agent-device --platform ios record stop');
  // Host artifact was NOT acked and still exists on host; partial local file was not saved
  expect(ackedArtifacts).not.toContain('rec-keep');
  expect(hostArtifacts.has('rec-keep')).toBe(true);
  expect(existsSync(recDest)).toBe(false);

  // Retrying `record stop` re-downloads the recording to the remembered local path and acknowledges it.
  const retryStop = await invoke(agentDeviceCommand, ['--platform', 'ios', 'record', 'stop']);
  expect(retryStop.code).toBe(0);
  expect(readFileSync(recDest)).toEqual(mp4Bytes);
  expect(ackedArtifacts).toContain('rec-keep');
  expect(hostArtifacts.has('rec-keep')).toBe(false);

  // Hosted refusals on a named slot preserve --platform and --slot in retry commands for both drivers.
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      deviceSlots: {
        qa: {
          ios: {
            host: {
              machine: 'mac-mini',
              session: SESSION,
              agent: { driver: 'auto', drivers: ['agent-device', 'argent'], command: 'stim agent-device' },
            },
          },
        },
      },
    }),
  );
  rpcHandler = ({ params }) => ({
    code: 1,
    signal: null,
    stdout: '',
    stderr: '',
    refusal: {
      code: 'STIM_DEVICE_BUSY',
      message: 'This hosted session already has 4 unacknowledged recordings awaiting download.',
      remedy:
        params.driver === 'argent'
          ? 'Wait for active downloads to finish or retry `stim argent screen-recording-stop` to download pending recordings.'
          : 'Wait for active downloads to finish or retry `stim agent-device record stop` to download pending recordings.',
    },
  });
  const qaAgentDeviceBusy = await invoke(agentDeviceCommand, [
    '--platform',
    'ios',
    '--slot',
    'qa',
    'record',
    'start',
    recDest,
    '--json',
  ]);
  expect(qaAgentDeviceBusy.code).toBe(1);
  expect(JSON.parse(qaAgentDeviceBusy.stdout).remedy).toContain(
    'stim agent-device --platform ios --slot qa record stop',
  );
  expect(JSON.parse(qaAgentDeviceBusy.stdout).remedy).not.toContain('stim stop');

  const qaArgentBusy = await invoke(argentCommand, [
    '--platform',
    'ios',
    '--slot',
    'qa',
    'screen-recording-start',
    '--output',
    recDest,
    '--json',
  ]);
  expect(qaArgentBusy.code).toBe(1);
  expect(JSON.parse(qaArgentBusy.stdout).remedy).toContain(
    'stim argent --platform ios --slot qa screen-recording-stop',
  );
  expect(JSON.parse(qaArgentBusy.stdout).remedy).not.toContain('stim stop');

  // Verify the printed commands actually resolve the `--slot qa` hosted device cleanly.
  rpcHandler = () => ({ code: 0, signal: null, stdout: 'ok\n', stderr: '' });
  expect((await invoke(agentDeviceCommand, ['--platform', 'ios', '--slot', 'qa', 'record', 'stop'])).code).toBe(0);
  expect((await invoke(argentCommand, ['--platform', 'ios', '--slot', 'qa', 'screen-recording-stop'])).code).toBe(0);
});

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
        artifact: registerMockArtifact('argent-shot-1', pngBytes),
      };
    }
    return { code: 0, signal: null, stdout: '{"tree":[]}\n', stderr: '' };
  };

  const desc = await invoke(argentCommand, ['describe']);
  expect(desc.code).toBe(0);
  expect(desc.stdout).toContain('{"tree":[]}');
  expect(rpcCalls[0]).toMatchObject({
    machine: 'local:10.0.0.92',
    method: 'device-host.agent.exec',
    params: { session: SESSION, driver: 'argent', args: ['describe'] },
  });

  const shotIdx = rpcCalls.length;
  const shotDest = join(home, 'out', 'argent.png');
  const shot = await invoke(argentCommand, ['screenshot', '--out', shotDest]);
  expect(shot.code).toBe(0);
  expect(readFileSync(shotDest)).toEqual(pngBytes);
  expect(rpcCalls[shotIdx]?.params.args).toEqual(['screenshot']);
  expect(rpcCalls[shotIdx]?.params.artifactExt).toBe('.png');
  expect(ackedArtifacts).toContain('argent-shot-1');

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
  expect(rpcCalls.at(-1)).toMatchObject({
    machine: 'mac-mini',
    method: 'device-host.agent.exec',
    params: { session: SESSION, driver: 'agent-device', args: ['snapshot', '-i'] },
  });

  const countBefore = rpcCalls.length;
  const macArgent = await invoke(argentCommand, ['describe']);
  expect(macArgent.code).not.toBe(0);
  expect(rpcCalls).toHaveLength(countBefore);
});

test('successive hosted recordings without an output path use distinct timestamped filenames', async () => {
  writeFileSync(
    join(workspaceStateDir(app), 'state.json'),
    JSON.stringify({
      ios: {
        host: {
          machine: 'mac-mini',
          session: SESSION,
          agent: { driver: 'agent-device', drivers: ['agent-device'], command: 'stim agent-device' },
        },
      },
    }),
  );

  let stopCount = 0;
  rpcHandler = (params) => {
    if (params.args[0] === 'record' && params.args[1] === 'stop') {
      stopCount += 1;
      const bytes = Buffer.from(`RECORDING_${stopCount}`);
      return {
        code: 0,
        signal: null,
        stdout: 'stopped\n',
        stderr: '',
        artifact: registerMockArtifact(`rec-default-${stopCount}`, bytes),
      };
    }
    return { code: 0, signal: null, stdout: 'started\n', stderr: '' };
  };

  expect((await invoke(agentDeviceCommand, ['record', 'start'])).code).toBe(0);
  expect((await invoke(agentDeviceCommand, ['record', 'stop'])).code).toBe(0);
  expect((await invoke(agentDeviceCommand, ['record', 'start'])).code).toBe(0);
  expect((await invoke(agentDeviceCommand, ['record', 'stop'])).code).toBe(0);

  const saved = readdirSync(app)
    .filter((name) => /^recording-\d+-[a-f0-9]+\.mp4$/.test(name))
    .toSorted();
  expect(saved).toHaveLength(2);
  const contents = saved.map((name) => readFileSync(join(app, name), 'utf8')).toSorted();
  expect(contents).toEqual(['RECORDING_1', 'RECORDING_2']);
});
