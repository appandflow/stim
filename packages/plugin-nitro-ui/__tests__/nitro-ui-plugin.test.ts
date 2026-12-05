import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectPluginAndroid, ProjectPluginHost, ProjectPluginIos } from 'stim/plugin';
import type * as NitroUiPlugin from '../src/nitro-ui-plugin.ts';

const built = (file: string) => import(new URL(`../dist/${file}`, import.meta.url).href);
const { createProjectPlugin }: typeof NitroUiPlugin = await built('nitro-ui-plugin.mjs');

let root: string;
let app: string;
let bin: string;
const savedPath = process.env.PATH;

function host(): ProjectPluginHost {
  return {
    root: app,
    signal: new AbortController().signal,
    exec: (file, args, { timeoutMs }) =>
      new Promise((resolve, reject) => {
        execFile(
          file,
          [...args],
          { cwd: app, timeout: timeoutMs, env: { PATH: process.env.PATH } },
          (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') reject(error);
            else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
          },
        );
      }),
  };
}

const ios = (): ProjectPluginIos => {
  const plugin = createProjectPlugin(host()).ios;
  if (!plugin) throw new Error('no ios target');
  return plugin;
};

const android = (): ProjectPluginAndroid => {
  const plugin = createProjectPlugin(host()).android;
  if (!plugin) throw new Error('no android target');
  return plugin;
};

/** A fake Bun that, like Bun, runs the bunfig.toml preload of its working folder on anything but `--version`. */
function bun(version: string, prepare = 'exit 0'): void {
  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh\n[ "$1" = --version ] && echo "${version}" && exit 0\n[ -f bunfig.toml ] && echo "$@" >> "${join(root, 'preloaded')}"\necho "$@" > "${join(root, 'prepared')}"\n${prepare}\n`,
  );
  chmodSync(join(bin, 'bun'), 0o755);
}

/** Build settings `xcodebuild -showBuildSettings -json` prints, one row per target. */
function settings(...targets: { target: string; type?: string; product: string }[]): void {
  writeFileSync(
    join(root, 'settings.json'),
    JSON.stringify(
      targets.map(({ target, type = 'com.apple.product-type.application', product }) => ({
        target,
        buildSettings: { PRODUCT_TYPE: type, TARGET_BUILD_DIR: join(root, 'products'), FULL_PRODUCT_NAME: product },
      })),
    ),
  );
}

function pbxproj(...ids: string[]): void {
  writeFileSync(
    join(app, 'ios', 'NitroUI.xcodeproj', 'project.pbxproj'),
    ids.map((id) => `\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${id};\n`).join(''),
  );
}

const env = () => ({ PATH: process.env.PATH });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-nitro-ui-plugin-')));
  app = join(root, 'app');
  bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(app, 'ios', 'NitroUI.xcodeproj'), { recursive: true });
  mkdirSync(join(app, 'node_modules', 'nitro-ui-cli', 'src'), { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '0.3.0' } }));
  writeFileSync(join(app, 'app.json'), JSON.stringify({ name: 'Shop' }));
  writeFileSync(
    join(app, 'node_modules', 'nitro-ui-cli', 'package.json'),
    JSON.stringify({ name: 'nitro-ui-cli', bin: { 'nitro-ui': './src/bin.js' } }),
  );
  pbxproj('com.example.shop', 'com.example.shop');
  bun('1.3.13');
  writeFileSync(
    join(bin, 'xcodebuild'),
    `#!/bin/sh\n[ "$1" = -version ] && exec cat "${join(root, 'xcode-version')}"\nfor arg; do [ "$arg" = -showBuildSettings ] && exec cat "${join(root, 'settings.json')}"; done\nexit 1\n`,
  );
  chmodSync(join(bin, 'xcodebuild'), 0o755);
  writeFileSync(join(root, 'xcode-version'), 'Xcode 27.1\nBuild version 27A9275\n');
  process.env.PATH = `relative-bin:${bin}:/usr/bin:/bin`;
  mkdirSync(join(app, 'relative-bin'));
  writeFileSync(join(app, 'relative-bin', 'bun'), '#!/bin/sh\nexit 3\n');
  chmodSync(join(app, 'relative-bin', 'bun'), 0o755);
});

afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('the NitroUI iOS build', () => {
  test('prepares with the first bun in an absolute PATH folder, then builds the app.json project for the simulator', async () => {
    writeFileSync(
      join(app, 'app.json'),
      JSON.stringify({ name: 'Shop', ios: { project: 'native/Shop.xcodeproj', scheme: 'Shop' } }),
    );
    const { argv } = await ios().build({
      root: app,
      scheme: undefined,
      configuration: 'Release',
      simulator: 'SIM-UDID',
      arch: 'arm64',
      env: env(),
    });
    expect(readFileSync(join(root, 'prepared'), 'utf8').trim()).toBe(
      `${join(app, 'node_modules', 'nitro-ui-cli', 'src', 'bin.js')} prepare`,
    );
    expect(argv).toEqual([
      join(bin, 'xcodebuild'),
      '-project',
      join(app, 'native', 'Shop.xcodeproj'),
      '-scheme',
      'Shop',
      '-configuration',
      'Release',
      '-destination',
      'platform=iOS Simulator,id=SIM-UDID',
      '-derivedDataPath',
      join(app, '.nitro', 'build'),
      'CODE_SIGNING_ALLOWED=NO',
      'ARCHS=arm64',
      'ONLY_ACTIVE_ARCH=YES',
      'build',
    ]);
  });

  test('a build with no simulator and every architecture is a generic Debug build', async () => {
    const { argv } = await ios().build({
      root: app,
      scheme: undefined,
      configuration: null,
      simulator: null,
      arch: 'all',
      env: env(),
    });
    expect(argv.slice(5, 9)).toEqual(['-configuration', 'Debug', '-destination', 'generic/platform=iOS Simulator']);
    expect(argv).not.toContain('ONLY_ACTIVE_ARCH=YES');
  });

  test.each([
    [
      'a Bun too old for prepare',
      () => bun('1.3.5', `echo "undefined is not an object (evaluating 'Bun.JSONC.parse')" >&2; exit 1`),
      "nitro-ui prepare with Bun 1.3.5 at <bin>/bun failed: undefined is not an object (evaluating 'Bun.JSONC.parse'); this Bun has no Bun.JSONC; install a newer one",
    ],
    [
      'no nitro-ui-cli installed',
      () => rmSync(join(app, 'node_modules'), { recursive: true }),
      'nitro-ui-cli is not installed in <app>; run bun install there',
    ],
  ])('%s fails the build before xcodebuild, naming the cause', async (_name, change, message) => {
    change();
    await expect(
      ios().build({ root: app, scheme: undefined, configuration: null, simulator: 'S', arch: 'arm64', env: env() }),
    ).rejects.toThrow(message.replace('<bin>', bin).replace('<app>', app));
  });

  test('a failed build names no app and reports the compiler errors', async () => {
    const plugin = ios();
    await plugin.build({
      root: app,
      scheme: undefined,
      configuration: null,
      simulator: 'S',
      arch: 'arm64',
      env: env(),
    });
    settings({ target: 'NitroUI', product: 'NitroUI.app' });
    mkdirSync(join(root, 'products', 'NitroUI.app'), { recursive: true });
    const failure = '/app/ios/NitroUI/AppDelegate.swift:3:1: error: cannot find type';
    expect(await plugin.result({ lines: ['CompileSwift', failure], exitCode: 65, error: null })).toEqual({
      app: null,
      diagnostics: [failure],
    });
  });

  test.each([
    ['the one app target, whatever its product name', null, [['NitroUI', 'Shop.app']], 'Shop.app'],
    [
      'the ios.target app among several',
      'Widgets',
      [
        ['NitroUI', 'NitroUI.app'],
        ['Widgets', 'Gadgets.app'],
      ],
      'Gadgets.app',
    ],
    [
      'no app when the scheme builds two and app.json names none',
      null,
      [
        ['NitroUI', 'NitroUI.app'],
        ['Widgets', 'Gadgets.app'],
      ],
      null,
    ],
    ['no app when the reported one is missing', null, [['NitroUI', 'Gone.app']], null],
  ] as const)('a successful build names %s, from Xcode build settings', async (_name, target, targets, product) => {
    if (target) writeFileSync(join(app, 'app.json'), JSON.stringify({ name: 'Shop', ios: { target } }));
    const plugin = ios();
    await plugin.build({
      root: app,
      scheme: undefined,
      configuration: null,
      simulator: 'S',
      arch: 'arm64',
      env: env(),
    });
    settings(
      { target: 'NitroUITests', type: 'com.apple.product-type.bundle.unit-test', product: 'NitroUITests.xctest' },
      ...targets.map(([name, bundle]) => ({ target: name, product: bundle })),
    );
    for (const [, bundle] of targets)
      if (bundle !== 'Gone.app') mkdirSync(join(root, 'products', bundle), { recursive: true });
    const result = await plugin.result({ lines: ['** BUILD SUCCEEDED **'], exitCode: 0, error: null });
    expect(result.app).toBe(product && join(root, 'products', product));
    expect(result.diagnostics).toHaveLength(product ? 0 : 1);
  });

  test.each([
    [undefined, 'Release', true],
    ['NitroUI', null, true],
    ['Other', 'Debug', false],
    [undefined, 'Staging', false],
  ])('scheme %s with configuration %s builds: %s', async (scheme, configuration, builds) => {
    expect((await ios().configurationProblem?.(scheme, configuration)) === null).toBe(builds);
  });

  test('the bundle id is the one the Xcode project sets, and none when it sets two', async () => {
    expect(await ios().bundleId?.(app)).toBe('com.example.shop');
    pbxproj('com.example.shop', 'com.example.shop.tests');
    expect(await ios().bundleId?.(app)).toBeNull();
  });

  test('the iOS doctor names an Xcode older than the one NitroUI needs', async () => {
    const codes = async () => ((await ios().doctor?.()) ?? []).flatMap((finding) => finding.code ?? []);
    expect(await codes()).toEqual([]);
    writeFileSync(join(root, 'xcode-version'), 'Xcode 26.4\nBuild version 17E192\n');
    expect(await codes()).toEqual(['nitro-ui-xcode']);
  });

  const doctor = async () => (await createProjectPlugin(host()).doctor?.()) ?? [];
  const breakSetup = () => {
    bun('1.3.5');
    rmSync(join(app, 'node_modules'), { recursive: true });
  };

  test('doctor names a Bun before 1.3.6 and a missing install, and runs no bunfig.toml preload', async () => {
    writeFileSync(join(app, 'bunfig.toml'), 'preload = ["./pre.ts"]\n');
    bun('1.3.6');
    expect(await doctor()).toEqual([]);
    breakSetup();
    expect(await doctor()).toMatchObject([
      { code: 'nitro-ui-install', fix: 'bun install' },
      { code: 'nitro-ui-bun', detail: expect.stringContaining(`Bun 1.3.5 at ${join(bin, 'bun')}`) },
    ]);
    expect(existsSync(join(root, 'preloaded'))).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('the NitroUI Android build', () => {
  /** The `.nitro/android/apks/<variant>.json` that `record<Variant>NitroUIApk` writes. */
  function recorded(variant: string, ...elements: { apk: string; abi?: string }[]): void {
    mkdirSync(join(app, '.nitro', 'android', 'apks'), { recursive: true });
    writeFileSync(
      join(app, '.nitro', 'android', 'apks', `${variant}.json`),
      JSON.stringify({
        applicationId: 'com.example.shop',
        elements: elements.map(({ apk, abi }) => ({
          outputFile: join(root, apk),
          filters: abi ? [{ type: 'ABI', identifier: abi }] : [],
        })),
      }),
    );
  }

  test.each([
    [
      'a Debug build for the emulator ABI runs the app.json debug variant task',
      { project: 'native', module: 'shop', debugVariant: 'freeDebug' },
      { variant: null, release: false, abi: 'x86_64' },
      ['native', ':shop:recordFreeDebugNitroUIApk', '-PnitroUIAbis=x86_64'],
    ],
    [
      'a release build covers every ABI',
      {},
      { variant: 'release', release: true, abi: null },
      ['android', ':app:recordReleaseNitroUIApk'],
    ],
  ])('%s, after nitro-ui prepare', async (_name, config, input, [project, ...args]) => {
    writeFileSync(join(app, 'app.json'), JSON.stringify({ name: 'Shop', android: config }));
    const run = await android().build({ root: app, ...input, env: env() });
    expect(readFileSync(join(root, 'prepared'), 'utf8').trim()).toBe(
      `${join(app, 'node_modules', 'nitro-ui-cli', 'src', 'bin.js')} prepare`,
    );
    expect(run.argv).toEqual([join(app, project ?? '', 'gradlew'), '-p', join(app, project ?? ''), ...args]);
  });

  test('an emulator ABI NitroUI does not build fails before prepare', async () => {
    await expect(
      android().build({ root: app, variant: null, release: false, abi: 'armeabi-v7a', env: env() }),
    ).rejects.toThrow('NitroUI builds only arm64-v8a and x86_64');
    expect(existsSync(join(root, 'prepared'))).toBe(false);
  });

  test.each([
    ['the universal APK for the emulator ABI', 'x86_64', [{ apk: 'universal.apk' }], 'universal.apk'],
    [
      'the split APK for the emulator ABI',
      'x86_64',
      [
        { apk: 'arm.apk', abi: 'arm64-v8a' },
        { apk: 'x86.apk', abi: 'x86_64' },
      ],
      'x86.apk',
    ],
    [
      'no APK for every ABI when the build split them',
      null,
      [
        { apk: 'arm.apk', abi: 'arm64-v8a' },
        { apk: 'x86.apk', abi: 'x86_64' },
      ],
      null,
    ],
    ['no APK when the build recorded none', 'x86_64', null, null],
  ] as const)('a successful build names %s', async (_name, abi, elements, apk) => {
    const plugin = android();
    await plugin.build({ root: app, variant: null, release: false, abi, env: env() });
    if (elements) recorded('debug', ...elements);
    const result = await plugin.result({ lines: ['BUILD SUCCESSFUL in 9s'], exitCode: 0, error: null });
    expect(result.apk).toBe(apk && join(root, apk));
    expect(result.diagnostics).toHaveLength(apk ? 0 : 1);
  });

  test('a failed build names no APK and reports what Gradle says went wrong', async () => {
    const plugin = android();
    await plugin.build({ root: app, variant: null, release: false, abi: 'x86_64', env: env() });
    recorded('debug', { apk: 'stale.apk' });
    const lines = [
      'FAILURE: Build failed with an exception.',
      '',
      '* What went wrong:',
      'NDK not found.',
      '',
      '* Try:',
    ];
    expect(await plugin.result({ lines, exitCode: 1, error: null })).toEqual({
      apk: null,
      diagnostics: ['NDK not found.'],
    });
  });

  test('the Android doctor names an NDK the app module pins that the SDK lacks', async () => {
    const sdk = join(root, 'sdk');
    vi.stubEnv('ANDROID_HOME', sdk);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    writeFileSync(join(app, 'app.json'), JSON.stringify({ name: 'Shop', android: { module: 'shop' } }));
    mkdirSync(join(app, 'android', 'shop'), { recursive: true });
    writeFileSync(join(app, 'android', 'shop', 'build.gradle.kts'), 'android {\n  ndkVersion = "29.0.14206865"\n}\n');
    const codes = async () => ((await android().doctor?.()) ?? []).flatMap((finding) => finding.code ?? []);
    expect(await codes()).toEqual(['nitro-ui-ndk']);
    mkdirSync(join(sdk, 'ndk', '29.0.14206865'), { recursive: true });
    expect(await codes()).toEqual([]);
    const local = join(root, 'local sdk');
    writeFileSync(join(app, 'android', 'local.properties'), `sdk.dir=${local.replaceAll(':', '\\:')}\n`);
    expect(await android().doctor?.()).toContainEqual(
      expect.objectContaining({
        code: 'nitro-ui-ndk',
        fix: `sdkmanager --sdk_root="${local}" --install "ndk;29.0.14206865"`,
      }),
    );
    mkdirSync(join(local, 'ndk', '29.0.14206865'), { recursive: true });
    expect(await codes()).toEqual([]);
  });

  test.each([
    [null, true],
    ['freeRelease', true],
    ['free-release', false],
  ])('variant %s builds: %s', async (variant, builds) => {
    expect((await android().variantProblem?.(variant)) === null).toBe(builds);
  });
});
