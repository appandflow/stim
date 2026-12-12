import { join } from 'node:path';
import {
  localAgentDeviceArgs,
  planAgentDevice,
  planHostedAgentDevice,
  prepareHostedAgentDeviceClientArgs,
  type AgentDeviceWorkspaceDevice,
} from '../plan.ts';

const iosOwned: AgentDeviceWorkspaceDevice = {
  platform: 'ios',
  slot: 'default',
  kind: 'owned',
  id: '11111111-2222-3333-4444-555555555555',
  name: 'iPhone 16',
};

const macosOwned: AgentDeviceWorkspaceDevice = {
  platform: 'macos',
  slot: 'default',
  kind: 'owned',
  id: 'dev.stim.fixture.abc123',
  name: 'Fixture',
  bundleId: 'dev.stim.fixture.abc123',
};

const macosHosted: AgentDeviceWorkspaceDevice = {
  platform: 'macos',
  slot: 'default',
  kind: 'hosted',
  id: null,
  name: 'Fixture',
  bundleId: 'dev.stim.fixture.hosted1',
  machine: 'mac-mini',
  session: '12345678-1234-1234-1234-123456789abc',
  agent: { driver: 'agent-device', command: 'stim agent-device' },
};

const easIos: AgentDeviceWorkspaceDevice = {
  platform: 'ios',
  slot: 'default',
  kind: 'eas',
  id: null,
  name: 'EAS Simulator',
  remoteConfig: '/tmp/eas-remote.json',
  sessionId: 'eas-sess-1',
};

function unwrap<T extends object>(value: T | { refusal: { code: string; message: string; remedy: string } }): T {
  if ('refusal' in value) throw new Error(`unexpected refusal: ${value.refusal.code}: ${value.refusal.message}`);
  return value;
}

describe('planAgentDevice + localAgentDeviceArgs', () => {
  test('plans local macOS app commands with --platform macos --surface app and isolated bundleId scoping', () => {
    const bareOpen = unwrap(planAgentDevice([macosOwned], ['open']));
    expect(bareOpen.device).toEqual(macosOwned);
    expect(bareOpen.command).toBe('open');
    expect(bareOpen.args).toEqual(['open', 'dev.stim.fixture.abc123']);
    expect(localAgentDeviceArgs(bareOpen, 'ws-1', '/tmp/eas-remote.json')).toEqual({
      args: ['open', 'dev.stim.fixture.abc123', '--platform', 'macos', '--surface', 'app', '--session', 'ws-1'],
      session: 'ws-1',
    });

    const matchingOpen = unwrap(planAgentDevice([macosOwned], ['open', 'dev.stim.fixture.abc123', '--surface', 'app']));
    expect(matchingOpen.args).toEqual(['open', 'dev.stim.fixture.abc123']);

    expect(planAgentDevice([macosOwned], ['open', 'com.apple.Finder'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('dev.stim.fixture.abc123') },
    });

    expect(planAgentDevice([macosOwned], ['close', 'com.apple.Safari'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });

    expect(planAgentDevice([macosOwned], ['snapshot', '--surface', 'desktop'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('--surface desktop') },
    });
  });

  test('selects macOS via --platform macos alongside iOS and preserves EAS remote-config', () => {
    expect(
      unwrap(planAgentDevice([iosOwned, macosOwned], ['--platform', 'macos', 'snapshot', '-i'])).device.platform,
    ).toBe('macos');
    expect(unwrap(planAgentDevice([macosHosted], ['snapshot'])).device.kind).toBe('hosted');

    const eas = unwrap(planAgentDevice([easIos], ['snapshot', '-i']));
    expect(localAgentDeviceArgs(eas, 'ws-1', '/tmp/eas-remote.json')).toEqual({
      args: ['snapshot', '-i', '--remote-config', '/tmp/eas-remote.json'],
      session: null,
    });
  });

  test('refuses lifecycle commands and isolated daemon flags on macOS', () => {
    expect(planAgentDevice([iosOwned], ['boot'])).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });
    expect(planAgentDevice([iosOwned], ['shutdown'])).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });
    const macStateDir = unwrap(planAgentDevice([macosOwned], ['snapshot', '--state-dir', '/tmp/other']));
    expect(localAgentDeviceArgs(macStateDir, 'ws-1', '/tmp/eas.json')).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });
  });
});

describe('prepareHostedAgentDeviceClientArgs', () => {
  const planFor = (argv: string[]) => unwrap(planAgentDevice([macosHosted], argv));

  test('extracts screenshot and record start/stop output destinations without sending client host paths', () => {
    const shot = prepareHostedAgentDeviceClientArgs(planFor(['screenshot', './proof/home.png', '--json']));
    expect(shot.artifact).toEqual({ kind: 'screenshot', destPath: './proof/home.png', ext: '.png' });
    expect(shot.args).toEqual(['screenshot', '--json']);

    const bareShot = prepareHostedAgentDeviceClientArgs(planFor(['screenshot']));
    expect(bareShot.artifact).toEqual({ kind: 'screenshot', destPath: null, ext: '.png' });
    expect(bareShot.args).toEqual(['screenshot']);

    const recStart = prepareHostedAgentDeviceClientArgs(planFor(['record', 'start', 'out/demo.mp4', '--fps', '30']));
    expect(recStart.artifact).toEqual({ kind: 'record-start', destPath: 'out/demo.mp4', ext: '.mp4' });
    expect(recStart.args).toEqual(['record', 'start', '--fps', '30']);

    const recStop = prepareHostedAgentDeviceClientArgs(planFor(['record', 'stop']));
    expect(recStop.artifact).toEqual({ kind: 'record-stop', destPath: null });
    expect(recStop.args).toEqual(['record', 'stop']);

    const snap = prepareHostedAgentDeviceClientArgs(planFor(['snapshot', '-i']));
    expect(snap.artifact).toBeNull();
    expect(snap.args).toEqual(['snapshot', '-i']);
  });
});

describe('planHostedAgentDevice', () => {
  const artifactDir = '/host/session/agent-artifacts';
  const artifactPath = (kind: 'screenshot' | 'recording', ext: string) => join(artifactDir, `${kind}-1${ext}`);
  const iosTarget = {
    platform: 'ios' as const,
    session: '12345678-1234-1234-1234-123456789abc',
    udid: '11111111-2222-3333-4444-555555555555',
    bundleId: 'com.acme.app',
  };
  const androidTarget = {
    platform: 'android' as const,
    session: '12345678-1234-1234-1234-123456789abc',
    serial: 'emulator-5554',
    avdName: 'stim-avd',
    bundleId: 'com.acme.app',
  };
  const macosTarget = {
    platform: 'macos' as const,
    session: '12345678-1234-1234-1234-123456789abc',
    bundleId: 'dev.stim.fixture.hosted1',
    pid: 4242,
  };

  test('pins device selection and rewrites screenshot/recording outputs to session-private paths on iOS/Android', () => {
    const snap = unwrap(planHostedAgentDevice(iosTarget, ['snapshot', '-i'], { artifactPath }));
    expect(snap.args).toEqual([
      'snapshot',
      '-i',
      '--platform',
      'ios',
      '--udid',
      iosTarget.udid,
      '--session',
      'stim-hosted',
    ]);
    expect(snap.artifactOp).toBeNull();

    const shot = unwrap(planHostedAgentDevice(androidTarget, ['screenshot'], { artifactPath, artifactExt: '.jpg' }));
    expect(shot.artifactOp).toEqual({
      kind: 'screenshot',
      tempPath: join(artifactDir, 'screenshot-1.jpg'),
      ext: '.jpg',
    });
    expect(shot.args).toContain(join(artifactDir, 'screenshot-1.jpg'));
    expect(shot.args).toContain('--serial');
    expect(shot.args).toContain('emulator-5554');

    const recStart = unwrap(planHostedAgentDevice(iosTarget, ['record', 'start'], { artifactPath }));
    expect(recStart.artifactOp).toEqual({
      kind: 'record-start',
      tempPath: join(artifactDir, 'recording-1.mp4'),
      ext: '.mp4',
    });
  });

  test('refuses harmful commands, foreign selectors, host paths, unsafe push/perf, and unsafe batch steps', () => {
    for (const args of [
      ['boot'],
      ['shutdown'],
      ['install', '/tmp/a.app'],
      ['proxy'],
      ['daemon', 'stop'],
      ['snapshot', '--udid', 'other'],
      ['snapshot', '--out', '/etc/passwd'],
      ['snapshot', '--state-dir', '/tmp/other'],
      ['screenshot', '/tmp/escape.png'],
      ['open', '/Applications/Calculator.app'],
      ['push', 'com.acme.app', '/etc/passwd'],
      ['perf', 'trace', '/tmp/out.trace'],
      ['batch', '--steps', JSON.stringify([{ command: 'shutdown' }])],
      ['batch', '--steps', JSON.stringify([{ command: 'snapshot', out: '/tmp/leak.txt' }])],
      ['batch', '--steps', JSON.stringify([{ command: 'snapshot', flags: { out: '/tmp/leak.txt' } }])],
    ]) {
      const planned = planHostedAgentDevice(iosTarget, args, { artifactPath });
      expect('refusal' in planned, `expected refusal for ${JSON.stringify(args)}`).toBe(true);
    }

    expect(
      'refusal' in
        planHostedAgentDevice(iosTarget, ['push', 'com.acme.app', '{"aps":{"alert":"hi"}}'], { artifactPath }),
    ).toBe(false);
    expect('refusal' in planHostedAgentDevice(iosTarget, ['perf', 'frames'], { artifactPath })).toBe(false);
    expect(
      'refusal' in
        planHostedAgentDevice(iosTarget, ['batch', '--steps', JSON.stringify([{ command: 'snapshot' }])], {
          artifactPath,
        }),
    ).toBe(false);
  });

  test('enforces hosted macOS allowlist and isolated bundleId scoping', () => {
    const openBare = unwrap(planHostedAgentDevice(macosTarget, ['open'], { artifactPath }));
    expect(openBare.args).toEqual([
      'open',
      'dev.stim.fixture.hosted1',
      '--platform',
      'macos',
      '--surface',
      'app',
      '--session',
      'stim-hosted',
    ]);

    expect(planHostedAgentDevice(macosTarget, ['open', 'com.apple.TextEdit'], { artifactPath })).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });
    expect(planHostedAgentDevice(macosTarget, ['record', 'start'], { artifactPath })).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });
    expect(
      planHostedAgentDevice(macosTarget, ['batch', '--steps', JSON.stringify([{ command: 'logs' }])], { artifactPath }),
    ).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });
  });
});
