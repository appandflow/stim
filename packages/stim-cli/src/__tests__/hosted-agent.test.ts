import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceHostMachineCredential } from '@stim-cli/core/state';
import {
  agentAccess,
  clearHostedRecordingDest,
  rememberHostedRecordingDest,
  takeHostedRecordingDest,
  writeArtifactFile,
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

test('writeArtifactFile writes decoded artifact bytes atomically and creates parent directories', () => {
  const dest = join(dir, 'nested', 'proof', 'screen.png');
  const bytes = Buffer.from('PNG_DATA_123');
  const written = writeArtifactFile(dest, bytes.toString('base64'));
  expect(written).toBe(bytes.length);
  expect(readFileSync(dest)).toEqual(bytes);
});

test('tracks and clears hosted recording destinations per workspace and session', () => {
  const root = join(dir, 'worktree');
  const session = '12345678-1234-1234-1234-123456789abc';
  rememberHostedRecordingDest(root, session, 'agent-device', '/tmp/out.mp4');
  expect(takeHostedRecordingDest(root, session, 'agent-device')).toBe('/tmp/out.mp4');
  expect(takeHostedRecordingDest(root, session, 'agent-device')).toBeNull();

  rememberHostedRecordingDest(root, session, 'argent', '/tmp/rec.mp4');
  clearHostedRecordingDest(root, session);
  expect(takeHostedRecordingDest(root, session, 'argent')).toBeNull();
  expect(existsSync(join(dir, 'agent-device-remote.json'))).toBe(false);
});
