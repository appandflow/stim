import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteGcItem, validGcItem } from '../commands/gc/item.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { testContext } from './_context.ts';

test.each([
  { item: { kind: 'runtime', id: '7C099809-1234-5678-9ABC-DEF012345678' }, valid: true },
  { item: { kind: 'runtime', id: 'all' }, valid: false },
  { item: { kind: 'runtime', id: '--outdated' }, valid: false },
  { item: { kind: 'runtime', id: '' }, valid: false },
  { item: { kind: 'runtime', id: 'IMG-1', extra: true }, valid: false },
  { item: { kind: 'system-image', package: 'system-images;android-36;google_apis;arm64-v8a' }, valid: true },
  { item: { kind: 'system-image', package: 'system-images;android-34;google_apis_playstore;x86_64' }, valid: true },
  { item: { kind: 'system-image', package: 'platforms;android-36' }, valid: false },
  { item: { kind: 'system-image', package: 'system-images;android-36;../escape;arm64-v8a' }, valid: false },
  { item: { kind: 'system-image', package: 'system-images;android-36;google_apis;arm64-v8a', extra: 1 }, valid: false },
])('validGcItem($item) -> $valid', ({ item, valid }) => {
  expect(validGcItem(item)).toBe(valid);
});

const assets = vi.hoisted(() => ({ root: '/nonexistent' }));
vi.mock('../commands/gc/inventory.ts', async (importOriginal) => {
  const inventory = await importOriginal<typeof import('../commands/gc/inventory.ts')>();
  return { ...inventory, runtimeAssets: (root = assets.root) => inventory.runtimeAssets(root) };
});

describe.skipIf(process.platform !== 'darwin')('deleteGcItem runtime', () => {
  const calls: string[][] = [];
  let simsJson = '';
  let runtimesJson = '';

  const image = (version: string, overrides: Record<string, unknown> = {}) => ({
    identifier: `IMG-${version}`,
    runtimeIdentifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replaceAll('.', '-')}`,
    version,
    deletable: true,
    sizeBytes: 8_710_000_000,
    platformIdentifier: 'com.apple.platform.iphonesimulator',
    ...overrides,
  });

  const devicesOf = (runtimeId: string, isAvailable = true) =>
    JSON.stringify({
      devices: {
        [runtimeId]: [{ udid: 'U1', name: 'My iPhone', state: 'Shutdown', deviceTypeIdentifier: 'x', isAvailable }],
      },
    });

  const unscoped = () => testContext({ env: { ...process.env, STIM_HOME: undefined } });

  beforeEach(() => {
    calls.length = 0;
    runtimesJson = JSON.stringify({ 'IMG-18.3.1': image('18.3.1'), 'IMG-27.1': image('27.1') });
    simsJson = devicesOf('com.apple.CoreSimulator.SimRuntime.iOS-27-1');
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        if (args[1] === 'list') return simsJson;
        if (args[1] === 'runtime' && args[2] === 'list') return runtimesJson;
        return '';
      },
    });
  });

  afterEach(() => {
    resetExecutor();
  });

  test('deletes an unused iOS simulator runtime via xcrun simctl runtime delete', async () => {
    const result = await deleteGcItem({ kind: 'runtime', id: 'IMG-18.3.1' }, unscoped());
    expect(result.refusal).toBeUndefined();
    expect(result.failures).toBe(0);
    expect(result.results).toEqual([
      expect.objectContaining({
        kind: 'runtime',
        status: 'done',
        id: 'IMG-18.3.1',
        bytes: 8_710_000_000,
      }),
    ]);
    expect(calls).toContainEqual(['xcrun', 'simctl', 'runtime', 'delete', 'IMG-18.3.1']);
  });

  test('counts nothing as freed when macOS keeps the files of the deleted runtime', async () => {
    runtimesJson = JSON.stringify({ 'IMG-18.3.1': image('18.3.1', { build: 'B1' }), 'IMG-27.1': image('27.1') });
    const home = mkdtempSync(join(tmpdir(), 'stim-runtime-item-'));
    vi.stubEnv('STIM_HOME', home);
    assets.root = join(home, 'assets');
    mkdirSync(join(assets.root, 'a1.asset'), { recursive: true });
    writeFileSync(join(assets.root, 'a1.asset', 'Info.plist'), '<key>Build</key><string>B1</string>');
    try {
      const deleting = deleteGcItem({ kind: 'runtime', id: 'IMG-18.3.1' }, unscoped());
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await deleting).results).toEqual([
        expect.objectContaining({ status: 'done', bytes: 0, detail: expect.stringContaining('macOS keeps its files') }),
      ]);
    } finally {
      vi.unstubAllEnvs();
      assets.root = '/nonexistent';
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { name: 'an available simulator uses it', available: true },
    { name: 'an unavailable simulator uses it', available: false },
  ])('refuses without deleting when $name', async ({ available }) => {
    simsJson = devicesOf('com.apple.CoreSimulator.SimRuntime.iOS-18-3-1', available);
    const result = await deleteGcItem({ kind: 'runtime', id: 'IMG-18.3.1' }, unscoped());
    expect(result.refusal).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('in use by 1 simulator'),
    });
    expect(calls.some((call) => call.includes('delete'))).toBe(false);
  });

  test('refuses when simctl does not mark the runtime deletable or it is missing', async () => {
    runtimesJson = JSON.stringify({ 'IMG-18.3.1': image('18.3.1', { deletable: false }) });
    const notDeletable = await deleteGcItem({ kind: 'runtime', id: 'IMG-18.3.1' }, unscoped());
    expect(notDeletable.refusal).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('cannot be deleted'),
    });

    const missing = await deleteGcItem({ kind: 'runtime', id: 'IMG-MISSING' }, unscoped());
    expect(missing.refusal).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('not a registered'),
    });
    expect(calls.some((call) => call.includes('delete'))).toBe(false);
  });

  test('fails closed when listing simulators or runtimes fails', async () => {
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        throw new Error('simctl timed out');
      },
    });
    const result = await deleteGcItem({ kind: 'runtime', id: 'IMG-18.3.1' }, unscoped());
    expect(result.refusal).toMatchObject({
      code: 'STIM_GC_FAILED',
      message: expect.stringContaining('simctl timed out'),
    });
    expect(calls.some((call) => call.includes('delete'))).toBe(false);
  });

  test('refuses in a scoped STIM_HOME without calling simctl', async () => {
    const result = await deleteGcItem(
      { kind: 'runtime', id: 'IMG-18.3.1' },
      testContext({ env: { ...process.env, STIM_HOME: '/tmp/scoped-home' } }),
    );
    expect(result.refusal).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining('STIM_HOME') });
    expect(calls).toEqual([]);
  });

  test('records a failed result when simctl runtime delete exits non-zero', async () => {
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        if (args[1] === 'list') return simsJson;
        if (args[1] === 'runtime' && args[2] === 'list') return runtimesJson;
        throw new Error('runtime busy');
      },
    });
    const result = await deleteGcItem({ kind: 'runtime', id: 'IMG-18.3.1' }, unscoped());
    expect(result.refusal).toBeUndefined();
    expect(result.failures).toBe(1);
    expect(result.results).toEqual([
      expect.objectContaining({ kind: 'runtime', status: 'failed', id: 'IMG-18.3.1', detail: 'runtime busy' }),
    ]);
  });
});

describe('deleteGcItem system-image', () => {
  const pkg = 'system-images;android-34;google_apis;arm64-v8a';
  const calls: string[][] = [];
  let root = '';
  let sdk = '';
  let avdHome = '';
  let sdkmanager = '';

  const envOf = (overrides: Record<string, string | undefined> = {}) => ({
    ...process.env,
    STIM_HOME: undefined,
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    ANDROID_AVD_HOME: avdHome,
    ANDROID_USER_HOME: root,
    ...overrides,
  });

  beforeEach(() => {
    calls.length = 0;
    root = mkdtempSync(join(tmpdir(), 'stim-sysimg-item-'));
    sdk = join(root, 'sdk');
    avdHome = join(root, 'avd');
    mkdirSync(join(sdk, 'system-images', 'android-34', 'google_apis', 'arm64-v8a'), { recursive: true });
    writeFileSync(join(sdk, 'system-images', 'android-34', 'google_apis', 'arm64-v8a', 'system.img'), 'payload');
    mkdirSync(join(sdk, 'cmdline-tools', 'latest', 'bin'), { recursive: true });
    sdkmanager = join(
      sdk,
      'cmdline-tools',
      'latest',
      'bin',
      process.platform === 'win32' ? 'sdkmanager.bat' : 'sdkmanager',
    );
    writeFileSync(sdkmanager, '#!/bin/sh\nexit 0\n');
    mkdirSync(avdHome, { recursive: true });
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });
  });

  afterEach(() => {
    resetExecutor();
    rmSync(root, { recursive: true, force: true });
  });

  test('uninstalls an unused Android system image via sdkmanager --uninstall', async () => {
    const avdDir = join(avdHome, 'Pixel_36.avd');
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(avdHome, 'Pixel_36.ini'), `path=${avdDir}\n`);
    writeFileSync(join(avdDir, 'config.ini'), 'image.sysdir.1=system-images/android-36/google_apis/arm64-v8a/\n');

    const result = await deleteGcItem({ kind: 'system-image', package: pkg }, testContext({ env: envOf() }));
    expect(result.refusal).toBeUndefined();
    expect(result.failures).toBe(0);
    expect(result.results).toEqual([expect.objectContaining({ kind: 'runtime', status: 'done', id: pkg })]);
    expect(calls).toContainEqual([sdkmanager, `--sdk_root=${sdk}`, '--uninstall', pkg]);
  });

  test('refuses without uninstalling when an AVD uses the system image', async () => {
    const avdDir = join(avdHome, 'Pixel_34.avd');
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(avdHome, 'Pixel_34.ini'), `path=${avdDir}\n`);
    writeFileSync(join(avdDir, 'config.ini'), 'image.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\n');

    const result = await deleteGcItem({ kind: 'system-image', package: pkg }, testContext({ env: envOf() }));
    expect(result.refusal).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining('in use by 1 AVD') });
    expect(calls).toEqual([]);
  });

  test('fails closed when an AVD has no readable system image in config.ini', async () => {
    const avdDir = join(avdHome, 'Broken.avd');
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(avdHome, 'Broken.ini'), `path=${avdDir}\n`);
    writeFileSync(join(avdDir, 'config.ini'), 'hw.ramSize=2048\n');

    const result = await deleteGcItem({ kind: 'system-image', package: pkg }, testContext({ env: envOf() }));
    expect(result.refusal).toMatchObject({
      code: 'STIM_GC_FAILED',
      message: expect.stringContaining('Broken'),
    });
    expect(calls).toEqual([]);
  });

  test('refuses when the system image is not installed or STIM_HOME is scoped', async () => {
    const missing = await deleteGcItem(
      { kind: 'system-image', package: 'system-images;android-30;google_apis;arm64-v8a' },
      testContext({ env: envOf() }),
    );
    expect(missing.refusal).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining('not installed') });

    const scoped = await deleteGcItem(
      { kind: 'system-image', package: pkg },
      testContext({ env: envOf({ STIM_HOME: join(root, 'scoped-home') }) }),
    );
    expect(scoped.refusal).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining('STIM_HOME') });
    expect(calls).toEqual([]);
  });
});
