import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentDriverSetting,
  localAgentDriverLookups,
  resolveArgentInvocation,
  resolveLocalAgentDriver,
} from '../devices/local-agent-drivers.ts';
import { reportIosResult, type ReportIosResultArgs } from '../commands/ios/result.ts';
import { reportAndroidResult, type ReportAndroidResultArgs } from '../commands/android/result.ts';
import { agentDriverState } from '../status.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';

test.each([
  ['auto', false, false, 'agent-device', 0, 1],
  ['auto', true, false, 'agent-device', 0, 1],
  ['auto', false, true, 'argent', 1, 1],
  ['auto', true, true, 'agent-device', 1, 1],
  ['argent', false, false, 'argent', 0, 0],
  ['argent', true, false, 'argent', 0, 0],
  ['agent-device', false, true, 'agent-device', 0, 0],
] as const)(
  'resolveLocalAgentDriver(%s, agent-device=%s, argent=%s) -> %s',
  (choice, agentDeviceInstalled, argentInstalled, expected, agentDeviceCalls, argentCalls) => {
    const agentDeviceLookup = vi.fn<() => boolean>(() => agentDeviceInstalled);
    const argentLookup = vi.fn<() => boolean>(() => argentInstalled);
    expect(
      resolveLocalAgentDriver(choice, {
        'agent-device': agentDeviceLookup,
        argent: argentLookup,
      }),
    ).toBe(expected);
    expect(agentDeviceLookup).toHaveBeenCalledTimes(agentDeviceCalls);
    expect(argentLookup).toHaveBeenCalledTimes(argentCalls);
  },
);

test('agentDriverSetting prefers STIM_AGENT_DRIVER over resolved settings and ignores invalid values', () => {
  expect(agentDriverSetting({}, {})).toBe('auto');
  expect(agentDriverSetting({ agentDriver: 'argent' }, {})).toBe('argent');
  expect(agentDriverSetting({ agentDriver: 'argent' }, { STIM_AGENT_DRIVER: ' agent-device ' })).toBe('agent-device');
  expect(agentDriverSetting({ agentDriver: 'argent' }, { STIM_AGENT_DRIVER: 'unknown' })).toBe('argent');
  expect(agentDriverSetting({ agentDriver: 'unknown' }, { STIM_AGENT_DRIVER: 'bogus' })).toBe('auto');
});

test('localAgentDriverLookups honors STIM_AGENT_DEVICE_BIN and executor PATH lookup for argent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-driver-lookup-'));
  const bin = join(dir, 'agent-device');
  writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  chmodSync(bin, 0o755);
  mockFixedAgentDeviceMissing();
  setExecutor({
    findExecutable: (name, opts) => (name === 'argent' && opts?.env?.PATH === dir ? join(dir, 'argent') : null),
  });
  onTestFinished(() => {
    resetExecutor();
    rmSync(dir, { recursive: true, force: true });
  });

  const onlyArgent = localAgentDriverLookups({ PATH: dir });
  expect(onlyArgent['agent-device']()).toBe(false);
  expect(onlyArgent.argent()).toBe(true);
  expect(resolveLocalAgentDriver('auto', onlyArgent)).toBe('argent');

  const both = localAgentDriverLookups({ PATH: dir, STIM_AGENT_DEVICE_BIN: bin });
  expect(both['agent-device']()).toBe(true);
  expect(both.argent()).toBe(true);
  expect(resolveLocalAgentDriver('auto', both)).toBe('agent-device');
});

test('auto picks argent when STIM_AGENT_DEVICE_BIN is invalid even if agent-device is on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-driver-invalid-bin-'));
  mockFixedAgentDeviceMissing();
  setExecutor({
    findExecutable: (name, opts) =>
      opts?.env?.PATH === dir && (name === 'agent-device' || name === 'argent') ? join(dir, name) : null,
  });
  onTestFinished(() => {
    resetExecutor();
    rmSync(dir, { recursive: true, force: true });
  });

  const lookups = localAgentDriverLookups({
    PATH: dir,
    STIM_AGENT_DEVICE_BIN: join(dir, 'missing-agent-device'),
  });
  expect(lookups['agent-device']()).toBe(false);
  expect(lookups.argent()).toBe(true);
  expect(resolveLocalAgentDriver('auto', lookups)).toBe('argent');
});

test('project-local Argent in node_modules triggers auto when neither tool is on PATH', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'stim-driver-project-argent-'));
  const appDir = join(workspace, 'apps', 'mobile');
  mkdirSync(appDir, { recursive: true });
  mockFixedAgentDeviceMissing();
  setExecutor({ findExecutable: () => null });
  onTestFinished(() => {
    resetExecutor();
    rmSync(workspace, { recursive: true, force: true });
  });

  expect(resolveLocalAgentDriver('auto', localAgentDriverLookups({}, { projectRoot: appDir }))).toBe('agent-device');

  const binDir = join(workspace, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, process.platform === 'win32' ? 'argent.cmd' : 'argent');
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') chmodSync(binPath, 0o755);
  expect(resolveLocalAgentDriver('auto', localAgentDriverLookups({}, { projectRoot: appDir }))).toBe('argent');

  rmSync(binDir, { recursive: true, force: true });
  const pkgDir = join(workspace, 'node_modules', '@swmansion', 'argent');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@swmansion/argent' }));
  expect(resolveLocalAgentDriver('auto', localAgentDriverLookups({}, { projectRoot: appDir }))).toBe('argent');
});

test.skipIf(process.platform === 'win32')('non-executable project-local argent bin does not trigger auto', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'stim-driver-nonexec-argent-'));
  const binDir = join(workspace, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, 'argent');
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
  chmodSync(binPath, 0o644);
  mockFixedAgentDeviceMissing();
  setExecutor({ findExecutable: () => null });
  onTestFinished(() => {
    resetExecutor();
    rmSync(workspace, { recursive: true, force: true });
  });

  expect(resolveLocalAgentDriver('auto', localAgentDriverLookups({}, { projectRoot: workspace }))).toBe('agent-device');
});

test('resolveArgentInvocation resolves Windows .cmd shim without trailing slash after %~dp0', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-driver-cmd-shim-')));
  const distDir = join(dir, '@swmansion', 'argent', 'dist');
  const binDir = join(dir, '.bin');
  mkdirSync(distDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const cliJs = join(distDir, 'cli.js');
  writeFileSync(cliJs, 'console.log("ok");\n');
  const cmdShim = join(binDir, 'argent.cmd');
  writeFileSync(cmdShim, '@ECHO off\r\n"%~dp0..\\@swmansion\\argent\\dist\\cli.js" %*\r\n');
  setExecutor({ findExecutable: (name) => (name === 'argent' ? cmdShim : null) });
  onTestFinished(() => {
    resetExecutor();
    rmSync(dir, { recursive: true, force: true });
  });

  expect(resolveArgentInvocation({})).toEqual({
    command: process.execPath,
    args: [cliJs],
  });
});

test('agentDriverState honors a passed env.PATH differing from process.env.PATH and probes PATH live', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-driver-state-'));
  const emptyBin = join(dir, 'empty');
  const argentBin = join(dir, 'argent-bin');
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(argentBin, { recursive: true });
  const argentBinPath = join(argentBin, process.platform === 'win32' ? 'argent.cmd' : 'argent');
  writeFileSync(argentBinPath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') chmodSync(argentBinPath, 0o755);
  mockFixedAgentDeviceMissing();
  vi.stubEnv('PATH', emptyBin);
  const pathext = process.platform === 'win32' ? { PATHEXT: '.CMD;.EXE;.BAT' } : {};
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  expect(agentDriverState({}, { PATH: argentBin, ...pathext })).toEqual({ setting: 'auto', resolved: 'argent' });
  vi.stubEnv('PATH', argentBin);
  expect(agentDriverState({}, { PATH: emptyBin, ...pathext })).toEqual({ setting: 'auto', resolved: 'agent-device' });
  expect(agentDriverState({}, { PATH: argentBin, ...pathext })).toEqual({ setting: 'auto', resolved: 'argent' });
  rmSync(argentBinPath);
  expect(agentDriverState({}, { PATH: argentBin, ...pathext })).toEqual({ setting: 'auto', resolved: 'agent-device' });
});

function iosResultArgs(
  root: string,
  overrides: Partial<ReportIosResultArgs> = {},
): {
  args: ReportIosResultArgs;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const args: ReportIosResultArgs = {
    output: (stream, text) => {
      if (stream === 'stdout') stdout.push(text);
      else stderr.push(text);
    },
    root,
    udid: 'SIM-UDID-1',
    device: { deviceName: 'iPhone 17 Pro', deviceType: 'iPhone 17 Pro', runtime: 'iOS 26.2', owned: true },
    agentDevicePlacement: { physical: false, adapter: null, device: { owned: true } },
    json: false,
    release: false,
    metroCheck: true,
    metroPort: 8082,
    logsDir: join(root, 'logs'),
    storeHash: 'hash',
    storeKey: 'key',
    cacheHit: 'local',
    missReason: null,
    compilationCache: { status: 'not-run', hits: 0, cacheableTasks: 0, hitRatePercent: null },
    useBuildCache: true,
    waitedForBuild: null,
    appPath: join(root, 'App.app'),
    bundleId: 'com.example.app',
    configuration: 'Debug',
    buildScheme: 'App',
    installSkipped: false,
    installedOnly: true,
    launchState: true,
    elapsed: () => 1200,
    startedAt: '2026-12-09T00:00:00.000Z',
    providerName: null,
    closeWriter: () => {},
    webPreviewUrl: null,
    recordRun: () => {},
    ...overrides,
  };
  return { args, stdout, stderr };
}

function androidResultArgs(overrides: Partial<ReportAndroidResultArgs> = {}): {
  args: ReportAndroidResultArgs;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const args: ReportAndroidResultArgs = {
    root: '/tmp/stim-app',
    serial: 'emulator-5554',
    agentDevicePlacement: { physical: false, adapter: null, device: { owned: true } },
    json: false,
    useBuildCache: true,
    variant: 'debug',
    release: false,
    metroCheck: true,
    metroPort: 8082,
    logsDir: '/tmp/stim-logs',
    apkPath: '/tmp/app.apk',
    androidPackage: 'com.example.app',
    installSkipped: false,
    record: { avdName: 'stim-app', cacheHit: 'local', cacheSkipped: false, fingerprint: 'fp', cacheKey: 'key' },
    waitedForBuild: null,
    remote: null,
    providerName: null,
    launchState: true,
    launched: {},
    ccache: { status: 'not-run', hits: 0, misses: 0, hitRatePercent: null },
    durationMs: 1200,
    writer: {
      file: '',
      written: 0,
      dropped: 0,
      lastError: null,
      close: () => ({ file: '', written: 0, dropped: 0, lastError: null }),
      write: () => true,
    },
    emit: (line) => stdout.push(line),
    out: (line) => stderr.push(line),
    recordRun: () => {},
    ...overrides,
  };
  return { args, stdout, stderr };
}

test('reportIosResult switches local owned simulator hint for argent while leaving hosted and EAS untouched', () => {
  const home = mkdtempSync(join(tmpdir(), 'stim-ios-result-home-'));
  const root = join(home, 'app');
  vi.stubEnv('STIM_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const localArgent = iosResultArgs(root, { agentDriver: () => 'argent' });
  reportIosResult(localArgent.args);
  expect(localArgent.stdout[0]).toContain('stim argent describe --platform ios --udid SIM-UDID-1');
  expect(localArgent.stdout[0]).not.toContain('stim agent-device open');

  const localArgentSlotted = iosResultArgs(root, { slot: 'tablet', agentDriver: () => 'argent' });
  reportIosResult(localArgentSlotted.args);
  expect(localArgentSlotted.stdout[0]).toContain('stim argent describe --platform ios --udid SIM-UDID-1 --slot tablet');

  const localArgentJson = iosResultArgs(root, { json: true, agentDriver: () => 'argent' });
  reportIosResult(localArgentJson.args);
  expect(localArgentJson.stderr).toEqual([
    expect.stringContaining('stim argent describe --platform ios --udid SIM-UDID-1'),
  ]);

  const unverifiedLookup = vi.fn<() => 'agent-device' | 'argent'>(() => 'argent');
  for (const launchState of ['unverified', 'bundling'] as const) {
    const skippedJson = iosResultArgs(root, {
      json: true,
      launchState,
      agentDriver: unverifiedLookup,
    });
    reportIosResult(skippedJson.args);
    expect(skippedJson.stderr).toEqual([]);
  }
  expect(unverifiedLookup).not.toHaveBeenCalled();

  const localDefault = iosResultArgs(root, { agentDriver: () => 'agent-device' });
  reportIosResult(localDefault.args);
  expect(localDefault.stdout[0]).toContain('stim agent-device open com.example.app --platform ios --udid SIM-UDID-1');

  const hostedLookup = vi.fn<() => 'agent-device' | 'argent'>(() => 'argent');
  const hosted = iosResultArgs(root, {
    agentDriver: hostedLookup,
    host: {
      machine: 'mini',
      selected: 'mini',
      session: 'sess-1',
      state: 'ready',
      device: { name: 'iPhone 17 Pro', runtime: 'iOS 26.2' },
      agent: {
        driver: 'agent-device',
        remoteConfig: '/tmp/remote.json',
        command: 'stim agent-device <command>',
      },
    },
  });
  reportIosResult(hosted.args);
  expect(hostedLookup).not.toHaveBeenCalled();
  expect(hosted.stdout[0]).toContain('stim agent-device <command>');
  expect(hosted.stdout[0]).not.toContain('Argent');

  const easLookup = vi.fn<() => 'agent-device' | 'argent'>(() => 'argent');
  const eas = iosResultArgs(root, {
    agentDriver: easLookup,
    devicePlacement: { decision: 'eas', reason: 'explicit' },
  });
  reportIosResult(eas.args);
  expect(easLookup).not.toHaveBeenCalled();
  expect(eas.stdout[0]).toContain('stim agent-device <command>');
  expect(eas.stdout[0]).not.toContain('Argent');
});

test('reportAndroidResult switches local owned emulator hint for argent while leaving hosted and EAS untouched', () => {
  const home = mkdtempSync(join(tmpdir(), 'stim-android-result-home-'));
  vi.stubEnv('STIM_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const localArgent = androidResultArgs({ agentDriver: () => 'argent' });
  reportAndroidResult(localArgent.args);
  expect(localArgent.stdout[0]).toContain('stim argent describe --platform android --udid emulator-5554');
  expect(localArgent.stdout[0]).not.toContain('stim agent-device open');

  const localArgentSlotted = androidResultArgs({ slot: 'tablet', agentDriver: () => 'argent' });
  reportAndroidResult(localArgentSlotted.args);
  expect(localArgentSlotted.stdout[0]).toContain(
    'stim argent describe --platform android --udid emulator-5554 --slot tablet',
  );

  const localArgentJson = androidResultArgs({ json: true, agentDriver: () => 'argent' });
  reportAndroidResult(localArgentJson.args);
  expect(localArgentJson.stderr).toEqual([
    expect.stringContaining('stim argent describe --platform android --udid emulator-5554'),
  ]);

  const unverifiedLookup = vi.fn<() => 'agent-device' | 'argent'>(() => 'argent');
  for (const launchState of ['unverified', 'bundling'] as const) {
    const skippedJson = androidResultArgs({ json: true, launchState, agentDriver: unverifiedLookup });
    reportAndroidResult(skippedJson.args);
    expect(skippedJson.stderr).toEqual([]);
  }
  expect(unverifiedLookup).not.toHaveBeenCalled();

  const localDefault = androidResultArgs({ agentDriver: () => 'agent-device' });
  reportAndroidResult(localDefault.args);
  expect(localDefault.stdout[0]).toContain(
    'stim agent-device open com.example.app --platform android --serial emulator-5554',
  );
  expect(localDefault.stdout[0]).not.toContain('argent');

  const hostedLookup = vi.fn<() => 'agent-device' | 'argent'>(() => 'argent');
  const hosted = androidResultArgs({
    agentDriver: hostedLookup,
    host: {
      machine: 'mini',
      selected: 'mini',
      session: 'sess-1',
      state: 'ready',
      device: { name: 'Pixel 6', systemImage: 'system-images;android-35;google_apis;arm64-v8a', api: 35 },
      agent: {
        driver: 'agent-device',
        remoteConfig: '/tmp/remote.json',
        command: 'stim agent-device <command>',
      },
    },
  });
  reportAndroidResult(hosted.args);
  expect(hostedLookup).not.toHaveBeenCalled();
  expect(hosted.stdout[0]).toContain('stim agent-device <command>');
  expect(hosted.stdout[0]).not.toContain('stim argent');

  const easLookup = vi.fn<() => 'agent-device' | 'argent'>(() => 'argent');
  const eas = androidResultArgs({
    agentDriver: easLookup,
    record: {
      avdName: 'stim-app',
      cacheHit: 'local',
      cacheSkipped: false,
      fingerprint: 'fp',
      cacheKey: 'key',
      devicePlacement: { decision: 'eas', reason: 'explicit' },
    },
  });
  reportAndroidResult(eas.args);
  expect(easLookup).not.toHaveBeenCalled();
  expect(eas.stdout[0]).toContain('stim agent-device <command>');
  expect(eas.stdout[0]).not.toContain('stim argent');
});
