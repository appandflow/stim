import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceName } from '../index.ts';
import { readHostedMacosApp } from '../state/macos.ts';
import { parseHostedAgentAccess, parseHostedAgentGrant, parseHostedMacosPlacement } from '../state/hosted-macos.ts';

test('an agent grant accepts none or a valid driver name with optional drivers list', () => {
  expect(parseHostedAgentGrant({ driver: 'none' })).toEqual({ driver: 'none' });
  expect(parseHostedAgentGrant({ driver: 'agent-device' })).toEqual({ driver: 'agent-device' });
  expect(parseHostedAgentGrant({ driver: 'argent' })).toEqual({ driver: 'argent' });
  expect(parseHostedAgentGrant({ driver: 'auto', drivers: ['agent-device', 'argent'] })).toEqual({
    driver: 'auto',
    drivers: ['agent-device', 'argent'],
  });
  for (const value of [
    null,
    {},
    { driver: 'none', drivers: ['agent-device'] },
    { driver: 'Agent Device' },
    { driver: 'agent-device', extra: true },
    { driver: 'auto', drivers: [] },
    { driver: 'auto', drivers: ['none'] },
    { driver: 'auto', drivers: ['Agent Device'] },
    { driver: 'agent-device', path: '/device-host/agent/1234/', token: 'a'.repeat(43) },
  ])
    expect(parseHostedAgentGrant(value)).toBeNull();
});

test('an agent access record accepts none with setting or a driver with command and optional drivers', () => {
  expect(parseHostedAgentAccess({ driver: 'none', setting: 'hosting.agentDriver' })).toEqual({
    driver: 'none',
    setting: 'hosting.agentDriver',
  });
  expect(parseHostedAgentAccess({ driver: 'agent-device', command: 'stim agent-device' })).toEqual({
    driver: 'agent-device',
    command: 'stim agent-device',
  });
  expect(
    parseHostedAgentAccess({
      driver: 'auto',
      drivers: ['agent-device', 'argent'],
      command: 'stim agent-device',
    }),
  ).toEqual({
    driver: 'auto',
    drivers: ['agent-device', 'argent'],
    command: 'stim agent-device',
  });
  // Pre-upgrade persisted records with obsolete remoteConfig normalize cleanly by discarding remoteConfig.
  expect(
    parseHostedAgentAccess({
      driver: 'agent-device',
      command: 'agent-device --remote-config /tmp/cfg.json',
      remoteConfig: '/tmp/cfg.json',
    }),
  ).toEqual({
    driver: 'agent-device',
    command: 'agent-device --remote-config /tmp/cfg.json',
  });
  expect(
    parseHostedMacosPlacement({
      machine: 'tailscale:mac-mini',
      session: '12345678-1234-1234-1234-123456789abc',
      appSlot: 2,
      appAttempt: 'attempt-1',
      bundleId: 'dev.stim.fixture.hosted2',
      agent: {
        driver: 'agent-device',
        remoteConfig: '/tmp/cfg.json',
        command: 'agent-device --remote-config /tmp/cfg.json',
      },
    }),
  ).toEqual({
    machine: 'tailscale:mac-mini',
    session: '12345678-1234-1234-1234-123456789abc',
    appSlot: 2,
    appAttempt: 'attempt-1',
    bundleId: 'dev.stim.fixture.hosted2',
    agent: {
      driver: 'agent-device',
      command: 'agent-device --remote-config /tmp/cfg.json',
    },
  });
  for (const value of [
    { driver: 'none', setting: 'other' },
    { driver: 'agent-device', command: '' },
    { driver: 'agent-device', command: 'stim agent-device', remoteConfig: 123 },
    { driver: 'agent-device', command: 'stim agent-device', unexpected: true },
    { driver: 'auto', drivers: [], command: 'stim agent-device' },
    { driver: 'Agent Device', command: 'stim agent-device' },
  ])
    expect(parseHostedAgentAccess(value)).toBeNull();
});

describe('hosted macOS app state', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-hosted-macos-state-'));
    process.env.STIM_HOME = join(home, 'server-home');
  });
  afterEach(() => {
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  test('finds the worker record through a symlink using the canonical workspace hash and not the server home', () => {
    const worker = join(home, 'worker');
    mkdirSync(join(worker, 'macos-app'), { recursive: true });
    const alias = join(home, 'alias');
    symlinkSync(worker, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const state = join(worker, 'workspaces', workspaceName(realpathSync(join(alias, 'macos-app'))));
    mkdirSync(state, { recursive: true });
    const record = {
      launchId: 'launch-1',
      arguments: [],
      product: 'Fixture',
      bundle: '/app/Fixture.app',
      bundleId: 'dev.stim.fixture.hosted1',
      executable: '/app/Fixture.app/Contents/MacOS/Fixture',
      build: { state: 'ok', startedAt: '2026-10-05T00:00:00Z' },
    };
    writeFileSync(join(state, 'state.json'), JSON.stringify({ macos: record }));
    expect(readHostedMacosApp(alias)).toEqual(record);
  });
});
