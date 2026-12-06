import { PEER, type SettingsWriteParams } from '@stim-cli/core/protocol';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMachinesFile, MACHINE_CREDENTIALS_VERSION, readSettingsMachines } from '@stim-cli/core/state';
import type { HelloReply, MachineAuth } from '../offload/tailnet.ts';
import { getConfigPath } from '../workspace/config.ts';
import { writeRemoteSetting, type RemoteSettingsIo } from '../workspace/remote-settings.ts';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-remote-settings-'));
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_ACCESS_TICKET', undefined);
  writeFileSync(getConfigPath(), JSON.stringify({ remote: { machines: ['mini'] } }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const SERVER_KEY = 'S'.repeat(42) + 'A';
const SET: SettingsWriteParams = { action: 'set', key: 'concurrency.maxBuilds', value: '3' };
const WRITTEN = {
  key: 'concurrency.maxBuilds',
  scope: 'machine',
  file: '/Users/mini/.stim/config.json',
  changed: true,
  setting: { key: 'concurrency.maxBuilds', value: 3, origin: 'machine', layers: { machine: 3 } },
} as const;

const approved: HelloReply = {
  result: { capabilities: ['settings'], peer: PEER, device: { id: 'set123', name: 'laptop' } },
  serverKey: SERVER_KEY,
};

function fakeIo(hellos: HelloReply[], write: Awaited<ReturnType<RemoteSettingsIo['write']>>) {
  const auths: MachineAuth[] = [];
  const writes: SettingsWriteParams[] = [];
  const io: RemoteSettingsIo = {
    status: () => ({
      BackendState: 'Running',
      Self: { HostName: 'laptop' },
      Peer: { mini: { ID: 'nMini', DNSName: 'mini.tail1.ts.net.', TailscaleIPs: ['100.64.0.7'] } },
    }),
    hello: (_endpoint, auth) => {
      auths.push(auth);
      return Promise.resolve(hellos.shift() ?? { failed: 'no reply scripted' });
    },
    write: (_target, serverKey, params) => {
      expect(serverKey).toBe(SERVER_KEY);
      writes.push(params);
      return Promise.resolve(write);
    },
  };
  return { io, auths, writes };
}

function approvedBuildMachine(): void {
  writeFileSync(
    buildMachinesFile(),
    JSON.stringify({
      version: MACHINE_CREDENTIALS_VERSION,
      machines: [
        {
          machine: 'mini',
          transport: 'tailscale',
          address: 'mini.tail1.ts.net',
          state: 'approved',
          requestedAt: '2026-12-01T00:00:00.000Z',
          serverKey: SERVER_KEY,
          deviceId: 'build12',
        },
      ],
    }),
  );
}

test('asks for settings approval with a --settings setup command, then writes once approved', async () => {
  const notYet = fakeIo([{ error: { code: 'unknown-secret', message: 'not yet' } }], { result: WRITTEN });
  await expect(writeRemoteSetting('mini', SET, '9.9.9', notYet.io)).rejects.toMatchObject({
    code: 'STIM_SETTINGS_REFUSED',
    message: 'mini has not approved this machine for settings yet.',
    remedy: expect.stringMatching(
      /STIM_SETUP_TICKET=\S+ .*npx --yes stim@9\.9\.9 setup .*--settings\nThen run this command again\.$/,
    ),
  });
  expect(notYet.auths).toEqual([expect.objectContaining({ access: 'settings', ticket: expect.any(String) })]);
  expect(notYet.writes).toEqual([]);

  const later = fakeIo([approved], { result: WRITTEN });
  expect(await writeRemoteSetting('mini', SET, '9.9.9', later.io)).toEqual(WRITTEN);
  expect(later.writes).toEqual([SET]);
  expect(readSettingsMachines()).toEqual([expect.objectContaining({ machine: 'mini', state: 'approved' })]);
});

test('asks with its own ticket while a build request to the same machine is pending', async () => {
  const buildTicket = 'b'.repeat(42) + 'A';
  writeFileSync(
    buildMachinesFile(),
    JSON.stringify({
      version: MACHINE_CREDENTIALS_VERSION,
      machines: [
        {
          machine: 'mini',
          transport: 'tailscale',
          address: 'mini.tail1.ts.net',
          state: 'pending',
          requestedAt: '2026-12-01T00:00:00.000Z',
          ticket: buildTicket,
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      ],
    }),
  );
  const { io, auths } = fakeIo([{ error: { code: 'unknown-secret', message: 'not yet' } }], { result: WRITTEN });
  await expect(writeRemoteSetting('mini', SET, '9.9.9', io)).rejects.toMatchObject({ code: 'STIM_SETTINGS_REFUSED' });
  expect(auths).toEqual([expect.objectContaining({ access: 'settings', ticket: expect.any(String) })]);
  expect(auths[0]).not.toMatchObject({ ticket: buildTicket });
});

test('passes on a refusal the machine answered, such as a gate setting', async () => {
  const refusal = { code: 'STIM_SETTING_NOT_REMOTE', message: 'server.acceptClientBuilds is a gate', remedy: 'there' };
  const { io } = fakeIo([approved], { result: refusal });
  await expect(writeRemoteSetting('mini', SET, '9.9.9', io)).rejects.toMatchObject(refusal);
});

test.each([
  ['knows no settings.write', [approved], { error: { code: 'unknown-method', message: 'Unknown method' } }],
  [
    'refuses settings access as unknown',
    [
      { error: { code: 'unknown-secret', message: 'no such ticket' } },
      { error: { code: 'bad-request', message: 'params.access is build, device-host or test.' } },
    ],
    { result: WRITTEN },
  ],
] as const)('a machine whose Stim %s must update first', async (_, hellos, write) => {
  approvedBuildMachine();
  const { io } = fakeIo([...hellos], write);
  await expect(writeRemoteSetting('mini', SET, '9.9.9', io)).rejects.toMatchObject({
    code: 'STIM_SETTINGS_REFUSED',
    message: 'mini runs a Stim that does not take settings from another machine. Update Stim there first.',
    remedy: expect.stringContaining('stim remote update mini --to 9.9.9'),
  });
});

test('refuses a machine that is not in remote.machines before any traffic', async () => {
  const { io, auths } = fakeIo([approved], { result: WRITTEN });
  await expect(writeRemoteSetting('other', SET, '9.9.9', io)).rejects.toMatchObject({ code: 'STIM_BAD_ARG' });
  expect(auths).toEqual([]);
});
