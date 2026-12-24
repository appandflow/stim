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

const iosHosted: AgentDeviceWorkspaceDevice = { ...macosHosted, platform: 'ios', bundleId: 'com.acme.app' };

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
  test('plans local macOS commands with --platform macos, --surface app only on open, and isolated bundleId scoping', () => {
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

    const snapshot = unwrap(planAgentDevice([macosOwned], ['snapshot', '-i', '--surface', 'app']));
    expect(localAgentDeviceArgs(snapshot, 'ws-1', '/tmp/eas-remote.json')).toEqual({
      args: ['snapshot', '-i', '--platform', 'macos', '--session', 'ws-1'],
      session: 'ws-1',
    });

    expect(planAgentDevice([macosOwned], ['open', 'com.apple.Finder'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('dev.stim.fixture.abc123') },
    });

    expect(planAgentDevice([macosOwned], ['launch', 'com.apple.Finder'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('dev.stim.fixture.abc123') },
    });

    expect(planAgentDevice([macosOwned], ['relaunch', 'com.apple.Finder'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('dev.stim.fixture.abc123') },
    });

    const bareLaunch = unwrap(planAgentDevice([macosOwned], ['launch']));
    expect(bareLaunch.command).toBe('open');
    expect(bareLaunch.args).toEqual(['launch', 'dev.stim.fixture.abc123']);
    expect(localAgentDeviceArgs(bareLaunch, 'ws-1', '/tmp/eas-remote.json')).toMatchObject({
      args: ['launch', 'dev.stim.fixture.abc123', '--platform', 'macos', '--surface', 'app', '--session', 'ws-1'],
    });

    expect(planAgentDevice([macosOwned], ['close', 'com.apple.Safari'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });

    expect(planAgentDevice([macosOwned], ['snapshot', '--surface', 'desktop'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('--surface desktop') },
    });
  });

  test('refuses batch, replay and test on a local macOS app only', () => {
    for (const args of [
      ['batch', '--steps', '[{"command":"snapshot"}]'],
      ['--steps', '[{"command":"snapshot"}]', 'batch'],
      ['replay', './flow.ad'],
      ['test', './suite'],
    ]) {
      expect({ args, ...planAgentDevice([macosOwned], args) }).toMatchObject({
        args,
        refusal: { code: 'STIM_BAD_ARG', remedy: 'Run each step as its own stim agent-device command.' },
      });
    }
    expect('refusal' in planAgentDevice([macosHosted], ['batch', '--steps', '[{"command":"snapshot"}]'])).toBe(false);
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

  test('keeps APKSim sessions on the workspace daemon', () => {
    const device: AgentDeviceWorkspaceDevice = {
      platform: 'android',
      slot: 'default',
      kind: 'owned',
      id: 'apksim:demo',
      name: 'demo',
    };
    const plan = unwrap(planAgentDevice([device], ['open', 'dev.fixture', '--session', 'custom']));
    expect(localAgentDeviceArgs(plan, 'ws-1', '/tmp/eas.json')).toEqual({
      args: ['open', 'dev.fixture', '--platform', 'android', '--serial', 'apksim:demo', '--session', 'custom'],
      session: 'custom',
    });
    const redirected = unwrap(planAgentDevice([device], ['snapshot', '--state-dir', '/tmp/other']));
    expect(localAgentDeviceArgs(redirected, 'ws-1', '/tmp/eas.json')).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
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

  test('preserves --session ordering on capture commands without mistaking the session name for an output path', () => {
    const bareShotWithSession = prepareHostedAgentDeviceClientArgs(planFor(['screenshot', '--session', 's1']));
    expect(bareShotWithSession.artifact).toEqual({ kind: 'screenshot', destPath: null, ext: '.png' });
    expect(bareShotWithSession.args).toEqual(['screenshot', '--session', 's1']);

    const scaledShotWithSession = prepareHostedAgentDeviceClientArgs(
      planFor(['screenshot', '--scale', '0.5', '--session', 's1']),
    );
    expect(scaledShotWithSession.artifact).toEqual({ kind: 'screenshot', destPath: null, ext: '.png' });
    expect(scaledShotWithSession.args).toEqual(['screenshot', '--scale', '0.5', '--session', 's1']);

    const recStartWithSession = prepareHostedAgentDeviceClientArgs(
      planFor(['record', 'start', '--fps', '30', '--session', 's1']),
    );
    expect(recStartWithSession.artifact).toEqual({ kind: 'record-start', destPath: null, ext: '.mp4' });
    expect(recStartWithSession.args).toEqual(['record', 'start', '--fps', '30', '--session', 's1']);

    const explicitPathWithSession = prepareHostedAgentDeviceClientArgs(
      planFor(['screenshot', './shot.jpg', '--session', 's1']),
    );
    expect(explicitPathWithSession.artifact).toEqual({ kind: 'screenshot', destPath: './shot.jpg', ext: '.jpg' });
    expect(explicitPathWithSession.args).toEqual(['screenshot', '--session', 's1']);
  });

  test('treats --help and -h on capture commands as read-only without artifact expectations', () => {
    for (const argv of [
      ['screenshot', '--help'],
      ['screenshot', '-h'],
      ['record', '--help'],
      ['record', 'start', '--help'],
      ['record', 'stop', '-h'],
    ]) {
      const prepared = prepareHostedAgentDeviceClientArgs(planFor(argv));
      expect(prepared.artifact, `expected null artifact for ${JSON.stringify(argv)}`).toBeNull();
      expect(prepared.args).toEqual(argv);
    }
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

    expect(
      unwrap(planHostedAgentDevice(macosTarget, ['click', '@e3', '--surface', 'app'], { artifactPath })).args,
    ).toEqual(['click', '@e3', '--platform', 'macos', '--session', 'stim-hosted']);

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

  test.each([
    [['open', '--relaunch']],
    [['open', 'dev.stim.fixture.hosted1', '--relaunch=true']],
    [['launch', '--relaunch']],
    [['relaunch']],
    [['Relaunch', 'dev.stim.fixture.hosted1']],
  ])('refuses to relaunch a hosted macOS app, on the host and before the request is sent: %j', (args) => {
    expect(planHostedAgentDevice(macosTarget, args, { artifactPath })).toMatchObject({
      refusal: {
        code: 'STIM_BAD_ARG',
        remedy:
          'Run `stim macos --remote <machine>` to restart the app inside its session, then `stim agent-device open --platform macos` to attach to it.',
      },
    });
    expect(planAgentDevice([macosHosted], args)).toMatchObject({
      refusal: {
        code: 'STIM_BAD_ARG',
        remedy:
          'Run `stim macos --remote mac-mini` to restart the app inside its session, then `stim agent-device open --platform macos` to attach to it.',
      },
    });
  });

  test.each([
    [macosTarget, macosHosted, ['open', '--json --relaunch']],
    [macosTarget, macosHosted, ['open', '--relaunch ']],
    [iosTarget, iosHosted, ['snapshot', '--json --state-dir=/tmp/other']],
    [iosTarget, iosHosted, ['snapshot', '--json\t--session other']],
    [iosTarget, iosHosted, ['snapshot', '--daemon-auth-token fixture-token']],
  ])(
    'refuses several flags in one argument on a hosted device without printing it (case %#)',
    (target, device, args) => {
      for (const planned of [planHostedAgentDevice(target, args, { artifactPath }), planAgentDevice([device], args)]) {
        expect(planned).toMatchObject({
          refusal: {
            code: 'STIM_BAD_ARG',
            message: 'Refused argument 2 after stim agent-device: a hosted device takes one flag per argument.',
          },
        });
        expect(JSON.stringify(planned)).not.toContain(args[1]);
      }
    },
  );

  test.each([
    [['fill', '@e1', 'use --relaunch']],
    [['fill', '@e1', 'a - b']],
    [['wait', '--text=two words --relaunch']],
  ])('keeps text with spaces on a hosted device: %j', (args) => {
    expect(unwrap(planHostedAgentDevice(macosTarget, args, { artifactPath })).args).toEqual(
      expect.arrayContaining(args),
    );
    expect(unwrap(planAgentDevice([macosHosted], args)).args).toEqual(expect.arrayContaining(args));
  });

  test('refuses full host-path/XCTest/device-set flags, fullscreen aliases, diff screenshot, leading-token bypasses, and duplicate/foreign flags', () => {
    for (const args of [
      // Host-path / XCTest / device-set flags
      ['snapshot', '--derived-data', '/tmp/dd'],
      ['snapshot', '--xctest-runner', '/tmp/runner'],
      ['snapshot', '--runner-app', '/tmp/runner.app'],
      ['snapshot', '--device-set', '/tmp/simset'],
      ['snapshot', '--ios-simulator-device-set', '/tmp/simset'],
      ['snapshot', '--ios-xctestrun-file', '/tmp/test.xctestrun'],
      ['snapshot', '--ios-xctest-derived-data-path', '/tmp/dd'],
      ['snapshot', '--ios-xctest-env-dir', '/tmp/env'],
      ['snapshot', '--android-device-allowlist', 'emulator-5554'],
      ['snapshot', '--project-root', '/tmp/proj'],
      ['snapshot', '--runtime-file', '/tmp/rt.json'],
      // Fullscreen aliases & baseline alias
      ['screenshot', '--full'],
      ['screenshot', '-f'],
      ['screenshot', '-if'],
      ['diff', 'snapshot', '-b', '/etc/passwd'],
      ['diff', 'snapshot', '--baseline', '/etc/passwd'],
      // diff screenshot and host file paths
      ['diff', 'screenshot'],
      ['diff', 'screenshot', '/tmp/current.png'],
      ['diff', 'snapshot', '/tmp/extra.txt'],
      // Leading-token bypasses (mixed case, underscored refused command, unknown leading token)
      ['SHUTDOWN', 'snapshot'],
      ['INSTALL', '/tmp/a.app', 'snapshot'],
      ['install_source', 'snapshot'],
      ['unknown_prefix', 'snapshot'],
      // Duplicate --steps
      [
        'batch',
        '--steps',
        JSON.stringify([{ command: 'shutdown' }]),
        '--steps',
        JSON.stringify([{ command: 'snapshot' }]),
      ],
      // Repeated --app with host path on iOS
      ['settings', 'appearance', 'dark', '--app', '/etc/passwd', '--app', 'com.acme.app'],
      ['settings', 'appearance', 'dark', '--target-app', '/etc/passwd'],
    ]) {
      const planned = planHostedAgentDevice(iosTarget, args, { artifactPath });
      expect('refusal' in planned, `expected refusal for ${JSON.stringify(args)}`).toBe(true);
    }

    // Hosted macOS refuses foreign --app / --target-app on any command including open/close/snapshot
    for (const args of [
      ['snapshot', '--app', 'com.apple.Finder'],
      ['open', '--app', 'com.apple.Finder'],
      ['close', '--target-app', 'com.apple.Safari'],
      ['open', '--app', 'com.apple.Finder', '--app', 'dev.stim.fixture.hosted1'],
    ]) {
      expect('refusal' in planHostedAgentDevice(macosTarget, args, { artifactPath })).toBe(true);
    }

    // diff snapshot is allowed; value flags (--fps, --scale, etc.) parse accurately
    expect('refusal' in planHostedAgentDevice(iosTarget, ['diff', 'snapshot'], { artifactPath })).toBe(false);
    expect(
      'refusal' in
        planHostedAgentDevice(iosTarget, ['record', 'start', '--fps', '30', '--quality', 'high'], { artifactPath }),
    ).toBe(false);
    expect(
      'refusal' in
        planHostedAgentDevice(
          iosTarget,
          ['screenshot', '--scale', '0.5', '--pixel-density', '2', '--screen-mask', 'black', '--crop-on', '@e1'],
          { artifactPath },
        ),
    ).toBe(false);
    const shotWithScale = prepareHostedAgentDeviceClientArgs(
      unwrap(planAgentDevice([macosHosted], ['screenshot', '--scale', '0.5', './shot.png'])),
    );
    expect(shotWithScale.artifact).toEqual({ kind: 'screenshot', destPath: './shot.png', ext: '.png' });
    expect(shotWithScale.args).toEqual(['screenshot', '--scale', '0.5']);
  });

  test('validates real agent-device batch step.input payloads and rejects unsafe input keys and targets', () => {
    for (const steps of [
      // Non-object input
      [{ command: 'snapshot', input: 'bad' }],
      // Per-step runtime override
      [{ command: 'snapshot', input: {}, runtime: { metroHost: '1.2.3.4' } }],
      // Refused keys inside step.input
      [{ command: 'snapshot', input: { out: '/tmp/leak.txt' } }],
      [{ command: 'snapshot', input: { iosXctestDerivedDataPath: '/tmp/dd' } }],
      [{ command: 'snapshot', input: { 'derived-data': '/tmp/dd' } }],
      [{ command: 'snapshot', input: { deviceSet: '/tmp/simset' } }],
      [{ command: 'close', input: { shutdown: true } }],
      [{ command: 'open', input: { app: '/Applications/Calc.app' } }],
      [{ command: 'open', input: { app: 'com.acme.app', url: 'https://evil.example' } }],
      [{ command: 'push', input: { app: 'com.acme.app', payload: '/etc/passwd' } }],
      [{ command: 'push', input: { app: 'com.acme.app', payloadFile: '/etc/passwd' } }],
      [{ command: 'perf', input: { kind: 'trace' } }],
      [{ command: 'diff', input: { kind: 'screenshot', baseline: '/etc/passwd' } }],
      [{ command: 'diff', input: { kind: 'screenshot' } }],
      [{ command: 'settings', input: { setting: 'permission', target: 'accessibility' } }],
    ]) {
      const planned = planHostedAgentDevice(iosTarget, ['batch', '--steps', JSON.stringify(steps)], { artifactPath });
      expect('refusal' in planned, `expected refusal for batch ${JSON.stringify(steps)}`).toBe(true);
    }

    // Hosted macOS batch open/close scoping & surface refusal
    for (const steps of [
      [{ command: 'open', input: { app: 'com.apple.Finder' } }],
      [{ command: 'open', input: {} }],
      [{ command: 'close', input: { app: 'com.apple.Finder' } }],
      [{ command: 'snapshot', input: { surface: 'desktop' } }],
    ]) {
      const planned = planHostedAgentDevice(macosTarget, ['batch', '--steps', JSON.stringify(steps)], { artifactPath });
      expect('refusal' in planned, `expected macOS refusal for batch ${JSON.stringify(steps)}`).toBe(true);
    }

    // Valid structured batch inputs pass
    for (const steps of [
      [{ command: 'snapshot', input: { interactiveOnly: true } }],
      [{ command: 'diff', input: { kind: 'snapshot' } }],
      [{ command: 'push', input: { bundleId: 'com.acme.app', payload: { aps: { alert: 'hi' } } } }],
      [{ command: 'perf', input: { kind: 'frames' } }],
    ]) {
      const planned = planHostedAgentDevice(iosTarget, ['batch', '--steps', JSON.stringify(steps)], { artifactPath });
      expect('refusal' in planned, `expected pass for batch ${JSON.stringify(steps)}`).toBe(false);
    }

    expect(
      planHostedAgentDevice(
        macosTarget,
        ['batch', '--steps', JSON.stringify([{ command: 'open', input: { app: 'dev.stim.fixture.hosted1' } }])],
        { artifactPath },
      ),
    ).toMatchObject({
      refusal: {
        code: 'STIM_BAD_ARG',
        remedy: 'Run `stim agent-device open --platform macos` first, then batch the remaining steps.',
      },
    });
    expect(
      planHostedAgentDevice(
        macosTarget,
        ['batch', '--session', 'qa', '--steps', JSON.stringify([{ command: ' Relaunch ' }, { command: 'snapshot' }])],
        { artifactPath },
      ),
    ).toMatchObject({
      refusal: {
        code: 'STIM_BAD_ARG',
        remedy:
          'Run `stim macos --remote <machine>` to restart the app inside its session, then `stim agent-device open --platform macos --session qa` to attach to it, then batch the remaining steps.',
      },
    });
  });

  test('closes leading value-flag command hijacking on hosted iOS, Android, and macOS', () => {
    for (const target of [iosTarget, androidTarget, macosTarget]) {
      for (const args of [
        ['--language', 'snapshot', 'open', 'com.apple.Finder'],
        ['--reason', 'snapshot', 'takeover'],
        ['--ttl-ms', '5000', 'takeover'],
        ['--aws-project-arn', 'arn:aws:devicefarm:us-west-2:123:project:abc', 'snapshot'],
        ['--provider-device-type', 'iphone', 'snapshot'],
        ['--shard-all', 'snapshot'],
        ['--future-unlisted-flag', 'snapshot', 'open', 'com.apple.Finder'],
        ['--depth', '3', 'snapshot'],
      ]) {
        const planned = planHostedAgentDevice(target, args, { artifactPath });
        expect('refusal' in planned, `expected refusal on ${target.platform} for ${JSON.stringify(args)}`).toBe(true);
      }

      // Allowlisted leading boolean flags still work.
      const allowed = planHostedAgentDevice(target, ['--json', 'snapshot', '-i'], { artifactPath });
      expect('refusal' in allowed, `expected --json snapshot -i to pass on ${target.platform}`).toBe(false);
    }
  });

  test('normalizes launch/relaunch/tap/long-press aliases consistently on hosted iOS, Android, and macOS', () => {
    for (const args of [
      ['launch', '/Applications/Calculator.app'],
      ['relaunch', 'https://evil.example'],
      ['batch', '--steps', JSON.stringify([{ command: 'launch', input: { app: '/Applications/Calculator.app' } }])],
      [
        'batch',
        '--steps',
        JSON.stringify([{ command: 'relaunch', input: { app: 'com.acme.app', url: 'https://evil.example' } }]),
      ],
    ]) {
      expect('refusal' in planHostedAgentDevice(iosTarget, args, { artifactPath })).toBe(true);
      expect('refusal' in planHostedAgentDevice(androidTarget, args, { artifactPath })).toBe(true);
    }

    // Hosted macOS refuses foreign bundleId on launch/relaunch (direct and batch) and injects isolated bundleId on bare launch.
    expect(planHostedAgentDevice(macosTarget, ['launch', 'com.apple.Finder'], { artifactPath })).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });
    expect(planHostedAgentDevice(macosTarget, ['relaunch', 'com.apple.Finder'], { artifactPath })).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG' },
    });
    expect(
      planHostedAgentDevice(
        macosTarget,
        ['batch', '--steps', JSON.stringify([{ command: 'launch', input: { app: 'com.apple.Finder' } }])],
        { artifactPath },
      ),
    ).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });

    const macBareLaunch = unwrap(planHostedAgentDevice(macosTarget, ['launch'], { artifactPath }));
    expect(macBareLaunch.command).toBe('open');
    expect(macBareLaunch.args).toEqual(expect.arrayContaining(['dev.stim.fixture.hosted1', '--surface', 'app']));

    const tapPlan = unwrap(planHostedAgentDevice(macosTarget, ['tap', '@e1'], { artifactPath }));
    expect(tapPlan.command).toBe('press');
    expect(tapPlan.target).toBe('@e1');

    const longPressPlan = unwrap(planHostedAgentDevice(iosTarget, ['long-press', '@e2'], { artifactPath }));
    expect(longPressPlan.command).toBe('longpress');
    expect(longPressPlan.target).toBe('@e2');
  });

  test('--help and -h on screenshot and record never create artifact ops, inject temp paths, or touch recordings', () => {
    const active = { driver: 'agent-device' as const, agentSession: 's1', tempPath: '/host/rec.mp4', ext: '.mp4' };
    for (const args of [
      ['screenshot', '--help'],
      ['screenshot', '-h'],
      ['record', '--help'],
      ['record', 'start', '--help'],
      ['record', 'start', '-h'],
      ['record', 'stop', '--help'],
      ['record', 'stop', '-h'],
    ]) {
      const noActive = unwrap(planHostedAgentDevice(iosTarget, args, { artifactPath, activeRecording: null }));
      expect(noActive.artifactOp, `expected null artifactOp for ${JSON.stringify(args)}`).toBeNull();
      expect(noActive.args.join(' ')).not.toContain(artifactDir);

      const withActive = unwrap(planHostedAgentDevice(iosTarget, args, { artifactPath, activeRecording: active }));
      expect(
        withActive.artifactOp,
        `expected null artifactOp with active recording for ${JSON.stringify(args)}`,
      ).toBeNull();
      expect(withActive.args.join(' ')).not.toContain(artifactDir);
    }
  });

  test('refuses --provider-network-logs and --provider-no-resign-app as CLI flags and batch step keys', () => {
    for (const args of [
      ['snapshot', '--provider-network-logs'],
      ['snapshot', '--provider-no-resign-app'],
      ['batch', '--steps', JSON.stringify([{ command: 'snapshot', input: { providerNetworkLogs: true } }])],
      ['batch', '--steps', JSON.stringify([{ command: 'snapshot', flags: { providerNoResignApp: true } }])],
    ]) {
      expect('refusal' in planHostedAgentDevice(iosTarget, args, { artifactPath })).toBe(true);
    }
  });
});
