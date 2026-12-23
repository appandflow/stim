import { testContext } from './_context.ts';
import * as engineSwitch from '../daemon/engine-switch.ts';
import { takeLock } from '../engine-store/locks.ts';
import { withFingerprintOwnership } from '../engine/fingerprint-ownership.ts';
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveAndroidBuildPlan,
  resolveAndroidRunPlan,
  type AndroidPlanInputs,
  type AndroidPlanDependencies,
} from '../commands/android/plan.ts';
import { androidAvdConfigSettingError } from '../workspace/settings.ts';

import { planAndroid, type AndroidPlanOptions } from '../commands/android/next-build.ts';
import type { AndroidPlanDeps } from '../integrations/react-native-android-plan.ts';
import { reactNativeAndroidProject } from '../integrations/react-native-android.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { buildCacheKey } from '../cache/build-cache.ts';
import { getProject, saveConfig, upsertProject } from '../workspace/config.ts';
import { hostSystemImageArch } from '../devices/android.ts';
import { readProductFlavors } from '../integrations/react-native-build.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-android-plan-'));
  process.env.STIM_HOME = join(root, 'state');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function inputs(overrides: Partial<AndroidPlanInputs> = {}): AndroidPlanInputs {
  return {
    settings: {},
    settingsContext: { projectPath: root, gitCommonDir: null, repoRoot: null },
    slot: 'default',
    variant: null,
    systemImage: null,
    device: null,
    wait: undefined,
    waitConflict: false,
    remote: null,
    buildCache: true,
    ...overrides,
  };
}

function inspection(events: string[]): AndroidPlanDependencies {
  return {
    runtimeKind: ({ release }) => (release ? 'embedded-js' : 'metro'),
    warn: (label) => events.push(`warning:${label}`),
    parkedLimit: () => {
      events.push('pool');
      return { max: 0, error: null };
    },
    resolveCompilerCache: ({ optimizations }) => {
      events.push('compiler');
      return { cas: null, optimizations, warning: 'compiler warning' };
    },
    resolveCacheProvider: () => {
      events.push('provider');
      return null;
    },
    validateAvdConfig: (settings, projectPath) => {
      events.push('avd');
      return androidAvdConfigSettingError(settings, projectPath);
    },
    readFlavors: (projectPath) => {
      events.push('flavors');
      return readProductFlavors(projectPath);
    },
    detectExpo: () => {
      events.push('expo');
      return false;
    },
    listSystemImages: () => {
      events.push('images');
      return [{ api: 36, tag: 'google_apis', arch: 'arm64-v8a', pkg: 'installed-image' }];
    },
    listDeviceProfiles: () => {
      events.push('profiles');
      return ['pixel_6', 'pixel_fold', '7.6in Foldable'];
    },
  };
}

test.each([
  { device: true },
  { remote: 'other-mac' },
  { slot: 'tablet' },
  { systemImage: 'image' },
  { buildMachine: 'other-mac' },
])('APKSim refuses incompatible targets before discovery: %o', async (args) => {
  const events: string[] = [];
  const result = await resolveAndroidRunPlan(
    inputs({ settings: { android: { runtime: 'apksim' } }, ...args }),
    inspection(events),
  );
  expect(result).toMatchObject({
    ok: false,
    code: 'STIM_BAD_ARG',
    message: expect.stringContaining('APKSim'),
    remedy: expect.stringContaining('emulator'),
  });
  expect(events).not.toContain('images');
  expect(events).not.toContain('profiles');
});

test('build planning refuses a custom Gradle layout on an Expo app and passes it to the compiler cache', async () => {
  mkdirSync(join(root, 'native', 'app'), { recursive: true });
  writeFileSync(join(root, 'native', 'settings.gradle'), '');
  writeFileSync(join(root, 'native', 'app', 'build.gradle'), '');
  const settings = { android: { gradleRoot: 'native' } };
  const refused = await resolveAndroidBuildPlan(inputs({ settings }), {
    ...inspection([]),
    variantProblem: () => null,
    detectExpo: () => true,
  });
  assert(!refused.ok);
  expect(refused).toMatchObject({
    code: 'STIM_BAD_ARG',
    message: expect.stringContaining('bare React Native apps only'),
  });

  const layouts: unknown[] = [];
  const planned = await resolveAndroidBuildPlan(inputs({ settings }), {
    ...inspection([]),
    variantProblem: () => null,
    detectExpo: () => false,
    resolveCompilerCache: ({ optimizations, layout }) => {
      layouts.push(layout);
      return { cas: null, optimizations, warning: null };
    },
  });
  assert(planned.ok);
  expect(layouts).toEqual([expect.objectContaining({ gradleRoot: realpathSync(join(root, 'native')), custom: true })]);
});

describe('planAndroid', () => {
  const HASH = 'f'.repeat(40);
  const ARM = { api: 36, tag: 'google_apis', arch: 'arm64-v8a', pkg: 'system-images;android-36;google_apis;arm64-v8a' };
  const X86 = { api: 35, tag: 'google_apis', arch: 'x86_64', pkg: 'system-images;android-35;google_apis;x86_64' };
  let app: string;

  beforeEach(() => {
    app = realpathSync(mkdtempSync(join(tmpdir(), 'stim-android-next-')));
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({ name: 'fixture', dependencies: { 'react-native': '0.81.0' } }),
    );
  });

  afterEach(() => {
    rmSync(app, { recursive: true, force: true });
  });

  async function plan(opts: AndroidPlanOptions, deps: Partial<AndroidPlanDeps> = {}) {
    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (line) => logs.push(String(line));
    console.error = (line) => errors.push(String(line));
    let exitCode: typeof process.exitCode;
    try {
      await planAndroid(
        { json: true, ...opts },
        {
          findRoot: () => app,
          projectRegistry: {
            selectAndroid(path) {
              const selected = projectRegistry.selectAndroid(path);
              return 'problem' in selected
                ? selected
                : {
                    id: selected.id,
                    load: async (resolved) =>
                      reactNativeAndroidProject(path, resolved, {
                        plan: {
                          fingerprint: async () => ({
                            schema: 2,
                            hash: HASH,
                            platform: 'android',
                            native: 'tracked',
                            inputs: [],
                            nativePackages: [],
                            configModules: [],
                            config: null,
                            portable: true,
                            outsideLinks: [],
                            opaque: [],
                            from: 'evaluated',
                            sourceSkips: 0,
                            fingerprintConfigKeys: [],
                          }),
                          listSystemImages: () => [ARM, X86],
                          avdSystemImage: () => null,
                          avdDirectory: () => null,
                          listAvds: () => [],
                          loadProjectProvider: async () => ({ none: true }),
                          planPrebuild: () => 'none',
                          ...deps,
                        },
                      }),
                  };
            },
          },
        },
      );
    } finally {
      exitCode = process.exitCode;
      console.log = origLog;
      console.error = origErr;
      process.exitCode = previousExitCode;
    }
    assert.equal(logs.length, 1);
    const [line] = logs;
    assert(line);
    return { payload: JSON.parse(line), exitCode, errors };
  }

  test('preserves the retry remedy when the engine store is busy during fingerprinting', async () => {
    const store = join(root, 'engine-store');
    const engine = vi.spyOn(engineSwitch, 'ownStoreEngine').mockReturnValue({ root: store, build: '0123456789ab' });
    const lock = await takeLock(store, '.lock.sock');
    try {
      expect(lock).not.toBeNull();
      let fingerprinting = false;
      let settled = false;
      const planned = plan(
        {},
        {
          fingerprint: async (path) => {
            fingerprinting = true;
            return withFingerprintOwnership(
              testContext({ home: join(root, 'home'), projectRoot: path }),
              path,
              async () => {
                throw new Error('fingerprinting must not run while the engine store is locked');
              },
            );
          },
        },
      ).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(fingerprinting).toBe(true));
      for (let attempt = 0; attempt < 240; attempt++) {
        if (settled) break;
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(50);
      }
      const { payload, exitCode } = await planned;
      expect(exitCode).toBe(1);
      expect(payload).toMatchObject({
        code: 'STIM_NO_FINGERPRINT',
        message: expect.stringContaining('the engine store is busy'),
        remedy:
          'Wait a few seconds while another Stim command uses or switches the engine, then retry the same Stim command.',
      });
    } finally {
      await lock?.release();
      engine.mockRestore();
    }
  });

  test('plan reports the evaluator refusal and its redacted diagnostic', async () => {
    const { payload, exitCode, errors } = await plan(
      {},
      {
        fingerprint: async () => ({
          uncertain: 'config evaluator exited 1',
          evaluator: 'config',
          remedy: 'Fix the app config.',
          stderrTail: ['config failed: ***'],
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(payload).toMatchObject({
      code: 'STIM_NO_FINGERPRINT',
      message: expect.stringContaining('config evaluator exited 1'),
      remedy: 'Fix the app config.',
    });
    expect(errors.join('\n')).toContain('config failed: ***');
  });

  test('APKSim plans a local build and device with automatic placement', async () => {
    writeFileSync(join(app, '.stim.json'), JSON.stringify({ android: { runtime: 'apksim', remote: 'auto' } }));
    const preflight = vi.spyOn(await import('../apksim/runtime.ts'), 'apkSimPreflight').mockReturnValue(null);
    onTestFinished(() => {
      preflight.mockRestore();
    });
    const { payload } = await plan({});
    expect(payload).toMatchObject({ placement: 'this machine', buildPlacement: { preference: 'local' } });
  });

  test('plan honors explicit local device and build flags over remote settings without starting a runtime', async () => {
    saveConfig({ version: 2, projects: {}, repos: {}, remote: { build: 'remote-only' } });
    writeFileSync(join(app, '.stim.json'), JSON.stringify({ android: { remote: 'unreachable-mini' } }));
    const { payload, exitCode } = await plan({ remote: 'local', remoteBuild: 'local' });
    expect(exitCode).toBeUndefined();
    expect(payload).toMatchObject({
      placement: 'this machine',
      buildPlacement: { preference: 'local', reason: 'builds on this machine' },
      cacheKey: buildCacheKey('android', HASH, { variant: 'debug', abi: hostSystemImageArch() }),
    });
    expect(getProject(app)?.platforms).toBeUndefined();
  });

  test.each(['flag', 'setting'])(
    'the remote backend from the %s is refused: a plan cannot read its ABI',
    async (origin) => {
      writeFileSync(join(app, '.stim.json'), JSON.stringify({ android: { remote: 'proxy' } }));
      const { payload, exitCode } = await plan(origin === 'flag' ? { remote: 'proxy' } : {});
      expect(exitCode).toBe(1);
      expect(payload).toMatchObject({ code: 'STIM_BAD_ARG' });
      expect(payload.message).toContain(origin === 'flag' ? '--remote is proxy' : 'android.remote is proxy');
      expect(payload.remedy).toContain('--remote local');
      expect((await plan({ remote: 'local' })).exitCode).toBeUndefined();
    },
  );

  test('a recorded AVD that no longer exists keys by the image a new emulator would use', async () => {
    upsertProject(app, { platforms: { android: { avdName: 'stim-fixture', owned: true } } });
    const { payload } = await plan({ systemImage: X86.pkg }, { avdSystemImage: () => ARM.pkg });
    expect(payload.cacheKey).toBe(buildCacheKey('android', HASH, { variant: 'debug', abi: 'x86_64' }));
  });

  test.each([
    { variant: 'debug', remote: undefined },
    { variant: 'release', remote: undefined },
    { variant: 'debug', remote: 'auto' },
  ])('an explicit --system-image refuses to replace an AVD that finished a boot (%j)', async ({ variant, remote }) => {
    if (remote) writeFileSync(join(app, '.stim.json'), JSON.stringify({ android: { remote } }));
    upsertProject(app, { platforms: { android: { avdName: 'stim-fixture', owned: true } } });
    const before = getProject(app);
    const { payload, exitCode } = await plan(
      { systemImage: X86.pkg, variant },
      { avdDirectory: () => join(app, 'avd'), avdSystemImage: () => ARM.pkg },
    );
    expect(exitCode).toBe(1);
    expect(payload).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining('never finished a boot') });
    expect(getProject(app)).toEqual(before);
  });

  test('with no installed system image and android.installImages never, the plan refuses with the install command', async () => {
    writeFileSync(join(app, '.stim.json'), JSON.stringify({ android: { installImages: 'never' } }));
    const { payload, exitCode } = await plan({}, { listSystemImages: () => [] });
    expect(exitCode).toBe(1);
    expect(payload).toMatchObject({ code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('sdkmanager') });
  });

  test('--device refuses because a plan does not choose a device', async () => {
    const { payload, exitCode } = await plan({ device: 'emulator-5554' });
    expect(exitCode).toBe(1);
    expect(payload).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining('--device') });
  });
});

describe('a profile the emulator gates on foldable image support', () => {
  const arch = hostSystemImageArch();
  const image = (api: number, tag = 'google_apis') => ({
    api,
    tag,
    arch,
    pkg: `system-images;android-${api};${tag};${arch}`,
  });
  const foldable = new Set([image(34).pkg]);
  const plan = async (
    overrides: Partial<AndroidPlanInputs>,
    {
      images = [image(30), image(33), image(34)],
      owned = null as ReturnType<NonNullable<AndroidPlanDependencies['ownedAvd']>>,
    } = {},
  ) =>
    resolveAndroidRunPlan(inputs(overrides), {
      ...inspection([]),
      listSystemImages: () => images,
      listDeviceProfiles: () => ['pixel_6', 'pixel_fold', 'resizable', '7.6in Foldable'],
      supportsFold: (pkg) => foldable.has(pkg),
      ownedAvd: () => owned,
    });

  test("checks the slot's existing AVD instead of the default image unless --system-image names one", async () => {
    const owned = { avdName: 'stim-app-fold', systemImage: image(30).pkg, deviceProfile: 'pixel_fold' };
    const refused = await plan({}, { owned });
    assert(!refused.ok);
    expect(refused.message).toContain(`emulator stim-app-fold uses device profile pixel_fold on ${image(30).pkg}`);
    expect(refused.remedy).toMatch(/replaces stim-app-fold if that emulator never finished a boot.*--slot <name>/);
    expect((await plan({ systemImage: image(34).pkg }, { owned })).ok).toBe(true);
    expect(await plan({ systemImage: image(30).pkg }, { owned })).toMatchObject({
      ok: false,
      message: expect.stringContaining('emulator stim-app-fold'),
    });
    expect((await plan({ deviceProfile: 'pixel_6' }, { owned })).ok).toBe(true);
    expect((await plan({}, { owned: { ...owned, systemImage: image(34).pkg } })).ok).toBe(true);
  });
});

test('a local release build asks its path preflight about every ABI', async () => {
  const asked: unknown[] = [];
  await resolveAndroidRunPlan(inputs({ variant: 'productionRelease' }), {
    ...inspection([]),
    preflight: (target) => {
      asked.push(target);
      return { code: 'STIM_PATH_TOO_LONG', reason: 'too long', remedy: 'move it' };
    },
  });
  expect(asked).toEqual([{ abi: null, variant: 'productionRelease' }]);
});
