import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  argentArgs,
  argentHelpOrVersion,
  planArgent,
  type ArgentWorkspaceDevice,
} from '@stim-cli/agent-driver-argent/plan';
import { resolveArgentBin } from '../devices/local-agent-drivers.ts';
import { resetExecutor, setExecutor } from '../exec.ts';

const sim: ArgentWorkspaceDevice = {
  platform: 'ios',
  slot: 'default',
  kind: 'owned',
  id: 'SIM-1',
  name: 'stim-app',
};
const emulator: ArgentWorkspaceDevice = {
  platform: 'android',
  slot: 'default',
  kind: 'owned',
  id: 'emulator-5554',
  name: 'stim-app',
  avdName: 'stim-app',
};
const tablet: ArgentWorkspaceDevice = { ...sim, slot: 'tablet', id: 'SIM-2' };
const phone: ArgentWorkspaceDevice = {
  platform: 'ios',
  slot: 'default',
  kind: 'physical',
  id: 'PHONE-1',
  name: 'Phone',
};
const web: ArgentWorkspaceDevice = { platform: 'web', slot: 'default', kind: 'owned', id: 'PAGE-1', name: null };

function build(devices: ArgentWorkspaceDevice[], argv: string[]) {
  const plan = planArgent(devices, argv);
  if ('refusal' in plan) return plan;
  return argentArgs(plan);
}

describe('planArgent and argentArgs', () => {
  test.each([
    ['direct tool', [sim], ['describe', '--json'], ['run', 'describe', '--json', '--udid', 'SIM-1']],
    ['explicit run subcommand', [sim], ['run', 'ui-tree'], ['run', 'ui-tree', '--udid', 'SIM-1']],
    [
      'slotted simulator',
      [sim, tablet],
      ['screenshot', '--slot', 'tablet', '--out', './a.png'],
      ['run', 'screenshot', '--out', './a.png', '--udid', 'SIM-2'],
    ],
    [
      'android emulator',
      [sim, emulator],
      ['--platform', 'android', 'keyboard', '--text', 'hi'],
      ['run', 'keyboard', '--text', 'hi', '--udid', 'emulator-5554'],
    ],
    [
      'open-url keeps --url',
      [sim],
      ['open-url', '--url', 'myapp://home'],
      ['run', 'open-url', '--url', 'myapp://home', '--udid', 'SIM-1'],
    ],
    ['screen recording start', [sim], ['screen-recording-start'], ['run', 'screen-recording-start', '--udid', 'SIM-1']],
    [
      'matching udid stripped and re-injected',
      [sim, emulator],
      ['describe', '--udid', 'SIM-1'],
      ['run', 'describe', '--udid', 'SIM-1'],
    ],
    [
      'matching --args udid accepted',
      [sim],
      ['gesture-tap', '--args', '{"udid":"SIM-1","x":0.5,"y":0.5}'],
      ['run', 'gesture-tap', '--args', '{"udid":"SIM-1","x":0.5,"y":0.5}', '--udid', 'SIM-1'],
    ],
  ])('plans safe device tool: %s', (_label, devices, argv, expectedArgs) => {
    expect(build(devices, argv)).toMatchObject({ args: expectedArgs });
  });

  test.each([
    ['boot-device', 'stim revive'],
    ['stop-all-simulator-servers', 'stim stop'],
    ['stop-simulator-server', 'stim stop'],
    ['stop-metro', 'stim start'],
    ['update-argent', '@swmansion/argent'],
    ['list-devices', 'stim status --current --json'],
    ['release-device', 'stim stop'],
    ['boot-macos', 'stim macos'],
    ['debugger-connect', 'stim guide agent device'],
    ['network-logs', 'stim guide agent device'],
    ['run-sequence', 'stim guide agent device'],
    ['e2e-execute', 'stim guide agent device'],
    ['server', 'stim guide agent device'],
    ['link', 'stim guide agent device'],
  ])('refuses unsafe or non-device tool %s with STIM_BAD_ARG', (tool, remedyText) => {
    for (const argv of [[tool], ['run', tool, '--json']]) {
      expect(planArgent([sim], argv)).toMatchObject({
        refusal: { code: 'STIM_BAD_ARG', remedy: expect.stringContaining(remedyText) },
      });
    }
  });

  test.each([
    ['--udid', ['describe', '--udid', 'OTHER']],
    ['--udid=', ['describe', '--udid=OTHER']],
    ['--udid before tool', ['--udid', 'OTHER', 'describe']],
    ['--device-id', ['describe', '--device-id', 'OTHER']],
    ['--device_id', ['describe', '--device_id', 'OTHER']],
    ['--device', ['describe', '--device', 'OTHER']],
    ['-d', ['describe', '-d', 'OTHER']],
    ['--serial', ['describe', '--serial', 'emulator-5556']],
    ['--udid-json', ['describe', '--udid-json', '"OTHER"']],
    ['--args udid', ['describe', '--args', '{"udid":"OTHER"}']],
    ['--args device_id', ['describe', '--args', '{"device_id":"OTHER"}']],
    ['--args stdin', ['describe', '--args', '-']],
    ['kv udid=', ['describe', 'udid=OTHER']],
    ['kv device_id= after --json', ['describe', '--json', 'device_id=OTHER']],
    ['conflicting selectors', ['describe', '--udid', 'SIM-1', '--device-id', 'OTHER']],
    ['foreign --tools-url', ['describe', '--tools-url', 'http://other:3000']],
    ['foreign --argent-home', ['describe', '--argent-home', '/tmp/other']],
  ])('refuses foreign device or server override (%s)', (_label, argv) => {
    expect(planArgent([sim, emulator], argv)).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', remedy: expect.any(String) },
    });
  });

  test('selects platforms, slots, leased phones, and refuses unsupported platforms or remote devices', () => {
    expect(planArgent([sim, emulator], ['describe'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', remedy: 'Pass --platform ios or --platform android.' },
    });
    expect(build([sim, phone], ['describe'])).toMatchObject({ deviceId: 'PHONE-1' });
    expect(planArgent([sim], ['describe', '--platform', 'macos'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', remedy: expect.stringContaining('stim guide macos') },
    });
    expect(planArgent([sim], ['describe', '--platform', 'web'])).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', remedy: expect.stringContaining('stim guide web') },
    });
    expect(planArgent([web], ['describe'])).toMatchObject({
      refusal: { code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('stim guide web') },
    });
    expect(planArgent([{ ...sim, kind: 'hosted', id: null }], ['describe'])).toMatchObject({
      refusal: { code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('stim agent-device') },
    });
    expect(planArgent([{ ...sim, kind: 'eas', id: null }], ['describe'])).toMatchObject({
      refusal: { code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('stim agent-device') },
    });

    const stoppedEmu: ArgentWorkspaceDevice = { ...emulator, id: null };
    const planned = planArgent([stoppedEmu], ['describe']);
    expect(planned).toMatchObject({ device: stoppedEmu, tool: 'describe' });
    if ('refusal' in planned) throw new Error('expected plan for stopped owned emulator');
    expect(argentArgs(planned)).toMatchObject({
      refusal: { code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('stim android') },
    });
  });

  test.each([
    [
      'tap via flags',
      ['gesture-tap', '--x', '0.5', '--y', '0.25'],
      { kind: 'tap', from: { x: 0.5, y: 0.25 }, durationMs: 0 },
    ],
    [
      'tap via --args with flag override',
      ['gesture-tap', '--args', '{"x":0.2,"y":0.7}', '--x=0.8'],
      { kind: 'tap', from: { x: 0.8, y: 0.7 }, durationMs: 0 },
    ],
    ['tap out of range yields null', ['gesture-tap', '--x', '1.5', '--y', '0.5'], null],
    [
      'swipe via fromX/fromY/toX/toY',
      ['gesture-swipe', '--fromX', '0.5', '--fromY', '0.8', '--toX', '0.5', '--toY', '0.2', '--durationMs', '450'],
      { kind: 'swipe', from: { x: 0.5, y: 0.8 }, to: { x: 0.5, y: 0.2 }, durationMs: 450 },
    ],
    [
      'swipe via --args with default duration',
      ['gesture-swipe', '--args', '{"fromX":0.1,"fromY":0.2,"toX":0.9,"toY":0.8}'],
      { kind: 'swipe', from: { x: 0.1, y: 0.2 }, to: { x: 0.9, y: 0.8 }, durationMs: 300 },
    ],
    [
      'swipe via x/y/x2/y2 fallback',
      ['gesture-swipe', '--x', '0.2', '--y', '0.9', '--x2', '0.2', '--y2', '0.1'],
      { kind: 'swipe', from: { x: 0.2, y: 0.9 }, to: { x: 0.2, y: 0.1 }, durationMs: 300 },
    ],
    ['non-gesture tool yields null', ['describe'], null],
  ])('extracts normalized gesture: %s', (_label, argv, expected) => {
    const plan = planArgent([sim], argv);
    if ('refusal' in plan) throw new Error(plan.refusal.message);
    expect(plan.gesture).toEqual(expected);
  });
});

describe('argentHelpOrVersion', () => {
  test('handles version, general help, safe tool help, and refuses unsafe tool help', () => {
    expect(argentHelpOrVersion(['--version'])).toEqual({ args: ['--version'] });
    expect(argentHelpOrVersion(['-v'])).toEqual({ args: ['--version'] });
    expect(argentHelpOrVersion([])).toEqual({ args: ['run', '--help'] });
    expect(argentHelpOrVersion(['--help'])).toEqual({ args: ['run', '--help'] });
    expect(argentHelpOrVersion(['run', '--help'])).toEqual({ args: ['run', '--help'] });
    expect(argentHelpOrVersion(['gesture-tap', '--help'])).toEqual({ args: ['run', 'gesture-tap', '--help'] });
    expect(argentHelpOrVersion(['run', 'describe', '-h'])).toEqual({ args: ['run', 'describe', '--help'] });
    expect(argentHelpOrVersion(['boot-device', '--help'])).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });
    expect(argentHelpOrVersion(['describe'])).toBeNull();
  });
});

describe('resolveArgentBin', () => {
  test('prefers project-local node_modules/.bin/argent walking up from workspace root over PATH', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'stim-argent-bin-'));
    const appDir = join(workspace, 'apps', 'mobile');
    mkdirSync(appDir, { recursive: true });
    setExecutor({ findExecutable: (name) => (name === 'argent' ? '/usr/local/bin/argent' : null) });
    onTestFinished(() => {
      resetExecutor();
      rmSync(workspace, { recursive: true, force: true });
    });

    expect(resolveArgentBin({}, { projectRoot: appDir })).toBe('/usr/local/bin/argent');

    const binDir = join(workspace, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const localBin = join(binDir, process.platform === 'win32' ? 'argent.cmd' : 'argent');
    writeFileSync(localBin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') chmodSync(localBin, 0o755);

    expect(resolveArgentBin({}, { projectRoot: appDir })).toBe(localBin);

    setExecutor({ findExecutable: () => null });
    rmSync(binDir, { recursive: true, force: true });
    expect(resolveArgentBin({}, { projectRoot: appDir })).toBeNull();
  });
});
