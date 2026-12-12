import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOSTED_ARTIFACT_PATH_PLACEHOLDER, type DeviceHostMachineCredential } from '@stim-cli/core/state';
import {
  agentAccess,
  clearHostedRecordingDest,
  downloadHostedArtifact,
  peekHostedRecordingDest,
  rememberHostedRecordingDest,
  rewriteHostedArtifactPath,
  takeHostedRecordingDest,
} from '../device-host/hosted-agent.ts';

const LOCAL: DeviceHostMachineCredential = {
  machine: 'local:10.0.0.92',
  transport: 'local',
  address: '10.0.0.92',
  state: 'approved',
  requestedAt: '2026-10-27T00:00:00.000Z',
  serverKey: 'S'.repeat(43),
  deviceId: 'client',
};

const TAILSCALE: DeviceHostMachineCredential = {
  ...LOCAL,
  machine: 'tailscale:mac-mini',
  transport: 'tailscale',
  address: 'mac-mini.example.ts.net',
};

let home: string;
let dir: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-hosted-agent-home-'));
  dir = mkdtempSync(join(tmpdir(), 'stim-hosted-agent-'));
  vi.stubEnv('STIM_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test('hosted agent access works identically on local LAN and Tailscale over RPC without writing remoteConfig files', () => {
  for (const cred of [LOCAL, TAILSCALE]) {
    const notes: string[] = [];
    expect(agentAccess(cred, { driver: 'agent-device', drivers: ['agent-device'] }, (l) => notes.push(l))).toEqual({
      driver: 'agent-device',
      drivers: ['agent-device'],
      command: 'stim agent-device <command>',
    });
    expect(notes).toEqual([]);

    expect(agentAccess(cred, { driver: 'auto', drivers: ['agent-device', 'argent'] }, (l) => notes.push(l))).toEqual({
      driver: 'auto',
      drivers: ['agent-device', 'argent'],
      command: 'stim agent-device <command>',
    });

    expect(agentAccess(cred, { driver: 'argent', drivers: ['argent'] }, (l) => notes.push(l), 'ios')).toEqual({
      driver: 'argent',
      drivers: ['argent'],
      command: 'stim argent <tool>',
    });
  }
});

test('a host with driver none names hosting.agentDriver and reports setting', () => {
  const notes: string[] = [];
  expect(agentAccess(LOCAL, { driver: 'none' }, (line) => notes.push(line))).toEqual({
    driver: 'none',
    setting: 'hosting.agentDriver',
  });
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain(LOCAL.machine);
  expect(notes[0]).toContain('hosting.agentDriver');
});

test('downloadHostedArtifact transfers multi-chunk files with SHA-256 verification and acks only after atomic rename', async () => {
  const dest = join(dir, 'nested', 'proof', 'video.mp4');
  const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let destExistedAtAck = false;

  const makeHost = (): Parameters<typeof downloadHostedArtifact>[0] => ({
    machine: 'local:10.0.0.92',
    connection: {
      request: async (method: string, params: unknown) => {
        const record = params !== null && typeof params === 'object' ? Object.fromEntries(Object.entries(params)) : {};
        calls.push({ method, params: record });
        if (method === 'device-host.agent.artifact.chunk') {
          const offset = Number(record.offset);
          const length = Number(record.length);
          const slice = payload.subarray(offset, offset + length);
          return {
            id: 1,
            result: {
              base64: slice.toString('base64'),
              bytes: slice.length,
              eof: offset + slice.length >= payload.length,
            },
          };
        }
        if (method === 'device-host.agent.artifact.ack') {
          destExistedAtAck = existsSync(dest);
          return { id: 1, result: {} };
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
  });

  const written = await downloadHostedArtifact(
    makeHost(),
    'sess-1',
    { id: 'art-1', bytes: payload.length, sha256 },
    dest,
    { chunkBytes: 10 },
  );
  expect(written).toBe(payload.length);
  expect(readFileSync(dest)).toEqual(payload);
  expect(destExistedAtAck).toBe(true);
  const chunkCalls = calls.filter((c) => c.method === 'device-host.agent.artifact.chunk');
  expect(chunkCalls.length).toBe(4);
  expect(calls.at(-1)).toEqual({
    method: 'device-host.agent.artifact.ack',
    params: { session: 'sess-1', id: 'art-1' },
  });

  // SHA-256 mismatch removes partial temp file and does NOT call ack
  calls.length = 0;
  const badShaDest = join(dir, 'bad-sha', 'video.mp4');
  await expect(
    downloadHostedArtifact(
      makeHost(),
      'sess-1',
      { id: 'art-2', bytes: payload.length, sha256: '0'.repeat(64) },
      badShaDest,
      { chunkBytes: 10 },
    ),
  ).rejects.toThrow(/SHA-256 mismatch/);
  expect(existsSync(badShaDest)).toBe(false);
  expect(readdirSync(join(dir, 'bad-sha'))).toEqual([]);
  expect(calls.some((c) => c.method === 'device-host.agent.artifact.ack')).toBe(false);

  // Existing directory destination fails before transferring chunks and does NOT call ack
  calls.length = 0;
  const existingDir = join(dir, 'existing-dir');
  mkdirSync(existingDir, { recursive: true });
  await expect(
    downloadHostedArtifact(makeHost(), 'sess-1', { id: 'art-dir', bytes: payload.length, sha256 }, existingDir),
  ).rejects.toThrow(/EISDIR/);
  expect(calls).toEqual([]);

  // Oversized artifact fails before opening connection requests and does NOT call ack
  calls.length = 0;
  await expect(
    downloadHostedArtifact(
      makeHost(),
      'sess-1',
      { id: 'art-3', bytes: payload.length, sha256 },
      join(dir, 'too-big.mp4'),
      { maxBytes: 4 },
    ),
  ).rejects.toThrow(/exceeds/);
  expect(calls).toEqual([]);
});

test('rewriteHostedArtifactPath rewrites placeholder in plain text and JSON outputs', () => {
  expect(rewriteHostedArtifactPath(`Saved to ${HOSTED_ARTIFACT_PATH_PLACEHOLDER}\n`, '/local/shot.png')).toBe(
    'Saved to /local/shot.png\n',
  );
  const jsonOut = JSON.stringify({ path: HOSTED_ARTIFACT_PATH_PLACEHOLDER, ok: true });
  expect(JSON.parse(rewriteHostedArtifactPath(jsonOut, 'C:\\shots\\a.png'))).toEqual({
    path: 'C:\\shots\\a.png',
    ok: true,
  });
});

test('tracks, peeks, and clears hosted recording destinations per workspace and session', () => {
  const root = join(dir, 'worktree');
  const session = '12345678-1234-1234-1234-123456789abc';
  rememberHostedRecordingDest(root, session, 'agent-device', '/tmp/out.mp4');
  expect(peekHostedRecordingDest(root, session, 'agent-device')).toBe('/tmp/out.mp4');
  expect(takeHostedRecordingDest(root, session, 'agent-device')).toBe('/tmp/out.mp4');
  expect(takeHostedRecordingDest(root, session, 'agent-device')).toBeNull();

  rememberHostedRecordingDest(root, session, 'argent', '/tmp/rec.mp4');
  clearHostedRecordingDest(root, session);
  expect(takeHostedRecordingDest(root, session, 'argent')).toBeNull();
  expect(existsSync(join(dir, 'agent-device-remote.json'))).toBe(false);
});
