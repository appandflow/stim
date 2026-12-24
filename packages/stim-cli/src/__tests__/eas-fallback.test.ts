import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';
import { checkEasFallback, parseSimulatorAvailability } from '../engine/eas-fallback.ts';
import { findAgentDevice } from '../exec.ts';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NAG = [
  `${String.fromCodePoint(0x2605)} eas-cli@24.12.0 is now available.`,
  'To upgrade, run:',
  'npm install -g eas-cli',
  'Proceeding with outdated version.',
  '',
].join('\n');

test('availability output from eas-cli 24.8 decides whether EAS Simulator can be used', () => {
  expect(parseSimulatorAvailability({ stdout: '{\n  "available": true,\n  "accountName": "app_and_flow"\n}' })).toEqual(
    {
      usable: true,
    },
  );
  expect(parseSimulatorAvailability({ stdout: '{"available": false, "accountName": "someone"}' })).toMatchObject({
    usable: false,
    code: 'eas-not-enabled',
  });
  expect(
    parseSimulatorAvailability({
      failure: `${NAG}(node:65425) [DEP0040] DeprecationWarning: The \`punycode\` module is deprecated.\n(Use \`node --trace-deprecation ...\` to show where the warning was created)\nRun this command inside a project directory.\n    Error: simulator:availability command failed.\n`,
    }),
  ).toEqual({
    usable: false,
    code: 'eas-unavailable',
    reason: 'eas simulator:availability failed: Run this command inside a project directory.',
  });
  expect(parseSimulatorAvailability({ failure: `${NAG}Not logged in\n` })).toMatchObject({ code: 'eas-logged-out' });
  expect(parseSimulatorAvailability({ failure: '', timedOut: true })).toMatchObject({ code: 'eas-unavailable' });
  expect(parseSimulatorAvailability({ stdout: 'oops' })).toMatchObject({ code: 'eas-unavailable' });
});

const session = {
  platform: 'ios' as const,
  sessionId: 'drs_1',
  startedAt: null,
  webPreviewUrl: null,
  deviceType: 'iPhone 17',
};

const usable = {
  root: '/project',
  platform: 'ios' as const,
  slot: 'default',
  release: false,
  isExpo: false,
  tunnelMode: null,
  publicUrl: null,
  localOnlyFlags: [],
  env: {},
  resolveBin: () => ({ file: '/bin/eas', source: 'path' as const }),
  readVersion: () => 'eas-cli/24.8.0 darwin-arm64 node-v22.22.2',
  agentDeviceInstalled: () => true,
  onPath: (bin: string) => bin === 'ngrok',
  readTunnel: () => null,
  readSession: () => null,
  metroPort: () => 8081,
};

test.skipIf(process.platform === 'win32')('EAS fallback checks agent-device on the caller PATH', async () => {
  mockFixedAgentDeviceMissing();
  const root = mkdtempSync(join(tmpdir(), 'stim-eas-agent-device-'));
  try {
    const env = { PATH: root, STIM_AGENT_DEVICE_BIN: join(root, 'missing-agent-device') };
    const check = () =>
      checkEasFallback({
        ...usable,
        root,
        env,
        agentDeviceInstalled: undefined,
        availability: async () => ({ stdout: '{"available":true}' }),
      });
    expect(await check()).toMatchObject({ usable: false, code: 'eas-no-agent-device' });
    writeFileSync(join(root, 'agent-device'), '#!/bin/sh\n', { mode: 0o700 });
    expect(await check()).toEqual({ usable: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'findAgentDevice falls back from a missing explicit path to fixed folders and then PATH',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-find-agent-device-')));
    try {
      const missing = join(root, 'missing-agent-device');
      const fixedDir = join(root, '.local', 'bin');
      mkdirSync(fixedDir, { recursive: true });
      const fixedBin = join(fixedDir, 'agent-device');
      writeFileSync(fixedBin, '#!/bin/sh\n', { mode: 0o700 });
      expect(findAgentDevice({ HOME: root, PATH: root, STIM_AGENT_DEVICE_BIN: missing })).toEqual({
        command: fixedBin,
        args: [],
        source: 'fixed-folder',
        missingExplicit: missing,
      });

      mockFixedAgentDeviceMissing();
      const failures: string[] = [];
      expect(
        findAgentDevice({ HOME: root, PATH: root, STIM_AGENT_DEVICE_BIN: missing }, undefined, (reason) =>
          failures.push(reason),
        ),
      ).toBeNull();
      expect(failures).toEqual([expect.stringContaining('STIM_AGENT_DEVICE_BIN')]);

      const pathBin = join(root, 'agent-device');
      writeFileSync(pathBin, '#!/bin/sh\n', { mode: 0o700 });
      expect(findAgentDevice({ HOME: root, PATH: root, STIM_AGENT_DEVICE_BIN: missing })).toEqual({
        command: pathBin,
        args: [],
        source: 'path',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('a run that --remote eas would refuse falls through before asking EAS', async () => {
  const availability = vi.fn<(bin: string) => Promise<{ stdout: string }>>(async () => ({
    stdout: '{"available": true}',
  }));
  const check = (overrides: Partial<Parameters<typeof checkEasFallback>[0]>) =>
    checkEasFallback({ ...usable, availability, ...overrides });
  const cases: [Partial<Parameters<typeof checkEasFallback>[0]>, string][] = [
    [{ slot: 'tablet' }, 'eas-named-slot'],
    [{ localOnlyFlags: ['--runtime'] }, 'eas-local-flags'],
    [{ agentDeviceInstalled: () => false }, 'eas-no-agent-device'],
    [{ resolveBin: () => null }, 'eas-no-cli'],
    [{ readVersion: () => 'eas-cli/21.5.0 darwin-arm64' }, 'eas-cli-too-old'],
    [{ readVersion: () => 'eas-cli/22.1.0 darwin-arm64', deviceTypeFlag: 'iPhone 17' }, 'eas-cli-too-old'],
    [{ onPath: () => false }, 'eas-metro-unreachable'],
    [{ tunnelMode: 'tailscale', onPath: () => true }, 'eas-metro-unreachable'],
    [{ tunnelMode: 'expo', isExpo: true }, 'eas-metro-unreachable'],
    [{ tunnelMode: 'off' }, 'eas-metro-unreachable'],
    [{ platform: 'android', readSession: () => session }, 'eas-session-busy'],
    [{ deviceTypeFlag: 'iPad Pro', readSession: () => session }, 'eas-session-busy'],
    [{ deviceTypeFlag: 'iPad Pro', readSession: () => ({ ...session, deviceType: null }) }, 'eas-session-busy'],
  ];
  for (const [overrides, code] of cases) expect(await check(overrides)).toMatchObject({ usable: false, code });
  expect(availability).not.toHaveBeenCalled();

  expect(await check({})).toEqual({ usable: true });
  expect(await check({ readSession: () => session, deviceTypeFlag: 'iPhone 17' })).toEqual({ usable: true });
  expect(await check({ release: true, onPath: () => false })).toEqual({ usable: true });
  expect(
    await check({
      tunnelMode: 'expo',
      isExpo: true,
      readTunnel: () => ({ kind: 'expo', url: 'https://x.exp.direct' }),
    }),
  ).toEqual({ usable: true });
  expect(await check({ onPath: () => false, publicUrl: 'https://metro.example' })).toEqual({
    usable: true,
  });
  expect(availability).toHaveBeenCalledWith('/bin/eas');
});
