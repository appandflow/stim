import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import type { ProjectPluginAndroid, ProjectPluginHost, ProjectPluginIos } from 'stim/plugin';
import { fingerprintNativeInputs } from '../../stim-cli/src/integrations/native-inputs.ts';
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

/**
 * A fake Bun that, like Bun, runs the bunfig.toml preload of its working folder on anything but `--version`. Its
 * `bundle` writes `<assets>/svg/<name>` for each name in the file `svgs-<platform>`, or fails when there is none.
 */
function bun(version: string, prepare = 'exit 0', pair = false): void {
  const bundle = [
    'if [ "$2" = bundle ]; then',
    '  for a; do [ "$p" = --android-assets-dir ] && d=$a; [ "$p" = --platform ] && f=$a; p=$a; done',
    `  [ -f "${root}/svgs-$f" ] || { echo "Could not resolve ./App" >&2; exit 1; }`,
    ...(pair
      ? [
          // Not a mkdir lock: uutils mkdir 0.10.0 (Ubuntu 26.04) exits 0 when another process creates the directory
          // between its stat and mkdir(2), so both bundles can take it (uutils/coreutils#16344). noclobber opens O_EXCL.
          `  k=2; (set -C; : > "${root}/first") 2>/dev/null && k=1; : > "${root}/started-$k"`,
          `  until [ -f "${root}/started-1" ] && [ -f "${root}/started-2" ]; do sleep 0.05; done`,
        ]
      : []),
    `  mkdir -p "$d/svg" && while read -r n; do : > "$d/svg/$n"; done < "${root}/svgs-$f"`,
    ...(pair ? ['  [ "$k" = 2 ] && sleep 0.3'] : []),
    '  exit 0',
    'fi',
  ].join('\n');
  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh\n[ "$1" = --version ] && echo "${version}" && exit 0\n[ -f bunfig.toml ] && echo "$@" >> "${join(root, 'preloaded')}"\n${bundle}\necho "$@" > "${join(root, 'prepared')}"\n${prepare}\n`,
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

describe.skipIf(process.platform === 'win32')('the NitroUI cache plan', () => {
  function pkg(name: string, manifest: Record<string, unknown> = {}, nitro?: Record<string, unknown>): string {
    const dir = join(app, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, ...manifest }));
    if (nitro) writeFileSync(join(dir, 'nitro.json'), JSON.stringify(nitro));
    return dir;
  }

  beforeEach(() => {
    pkg('nitro-ui-cli', {
      bin: { 'nitro-ui': './src/bin.js' },
      dependencies: { 'nitro-ui-core': '0.3.0', 'nitro-hermes': '0.3.0', zod: '4.0.0' },
    });
    pkg('nitro-ui-core', {}, { environment: 'bare' });
    pkg('nitro-hermes', { optionalDependencies: { 'nitro-hermes-darwin-arm64': '1', 'nitro-hermes-linux-x64': '1' } });
    pkg('nitro-hermes-darwin-arm64');
    pkg('zod');
    pkg('nitro-ui-glass', { exports: { '.': './index.js' } }, { environment: 'bare' });
    mkdirSync(join(app, 'node_modules', 'nitro-ui-glass', 'node_modules'));
    pkg('react');
    pkg('worklets', {}, { environment: 'worklet' });
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({
        dependencies: { 'nitro-ui-core': '0.3.0', 'nitro-ui-glass': '0.3.0', react: '19', worklets: '1' },
      }),
    );
    writeFileSync(
      join(app, 'app.json'),
      JSON.stringify({ name: 'Shop', modules: ['Modules/*', 'Modules/Camera', 'node_modules/nitro-ui-glass'] }),
    );
    writeFileSync(join(app, 'ios', 'nitro-ui.json'), JSON.stringify({ version: 2, sdkVersion: '0.3.0' }));
    writeFileSync(join(root, 'svgs-ios'), 'nitro_image_b.svg\nnitro_image_a.svg\n');
    writeFileSync(join(root, 'svgs-android'), 'nitro_image_c.svg\n');
    execFileSync('git', ['init', '-q', app]);
  });

  const iosPlan = () =>
    ios().cache?.({ root: app, scheme: undefined, configuration: null, simulator: null, arch: 'arm64', env: env() });

  test('a Debug build keys the native project, the manifests, each package the build compiles, the module folders and the SVGs its bundle packages', async () => {
    const modules = join(app, 'node_modules');
    expect(
      await ios().cache?.({
        root: app,
        scheme: undefined,
        configuration: null,
        simulator: null,
        arch: 'arm64',
        env: env(),
      }),
    ).toEqual({
      inputs: [
        { name: 'ios', path: 'ios', gitVisible: true },
        { name: 'app.json', path: 'app.json' },
        { name: 'package.json', path: 'package.json' },
        { name: 'bun.lock', path: 'bun.lock', optional: true },
        { name: 'pkg/nitro-ui-cli', path: join(modules, 'nitro-ui-cli') },
        { name: 'pkg/nitro-ui-core', path: join(modules, 'nitro-ui-core') },
        { name: 'pkg/nitro-hermes', path: join(modules, 'nitro-hermes') },
        { name: 'pkg/nitro-hermes-darwin-arm64', path: join(modules, 'nitro-hermes-darwin-arm64') },
        { name: 'pkg/nitro-ui-glass', path: join(modules, 'nitro-ui-glass') },
        { name: 'module/Modules', path: 'Modules', optional: true, gitVisible: true },
        {
          name: 'module/node_modules/nitro-ui-glass',
          path: 'node_modules/nitro-ui-glass',
          optional: true,
          gitVisible: false,
        },
      ],
      excluded: [
        '.nitro',
        'ios/NitroUI.xcodeproj/project.xcworkspace',
        ...['.gradle', '.kotlin', 'build'].map((dir) => join(modules, 'nitro-ui-cli', 'android', 'gradle-plugin', dir)),
        join(modules, 'nitro-ui-glass', 'node_modules'),
      ],
      parameters: {
        bun: '1.3.13',
        sdkVersion: '0.3.0',
        svgs: ['nitro_image_a.svg', 'nitro_image_b.svg'],
        swiftPins: null,
        swiftConfiguration: {},
      },
      environment: [],
      relocatable: true,
    });
  });

  test('an Android debug build keys the Android project with its gitignored local.properties, and the SVGs of an Android bundle', async () => {
    mkdirSync(join(app, 'android'));
    writeFileSync(join(app, '.gitignore'), 'android/local.properties\n');
    writeFileSync(join(app, 'android', 'local.properties'), 'sdk.dir=/sdk\\:here\n');
    const plan = await android().cache?.({
      root: app,
      variant: null,
      release: false,
      abi: 'x86_64',
      env: { ...env(), ANDROID_HOME: '/sdk:here' },
    });
    expect(plan).toMatchObject({
      inputs: expect.arrayContaining([
        { name: 'android', path: 'android', gitVisible: true },
        { name: 'ignored/android/local.properties', path: 'android/local.properties' },
      ]),
      parameters: { svgs: ['nitro_image_c.svg'] },
      environment: ['ORG_GRADLE_PROJECT_nitroUIAbis'],
    });
  });

  test('a gitignored file or folder the build reads is keyed, and the outputs builds, Finder and editors write are not', async () => {
    for (const dir of [
      'ios/Config',
      'ios/NitroUI.xcodeproj/project.xcworkspace',
      'android/app/build/outputs',
      'android/.gradle',
      'Modules/Secret',
      'Modules/Camera/nitrogen/generated',
      'Modules/Camera/.build',
    ])
      mkdirSync(join(app, dir), { recursive: true });
    writeFileSync(
      join(app, '.gitignore'),
      [
        '.DS_Store',
        '*~',
        '.*.swp',
        'android/.gradle/',
        'android/**/build/',
        'android/app/google-services.json',
        'ios/Config/Secrets.xcconfig',
        'Modules/Secret/',
        'ios/NitroUI.xcodeproj/project.xcworkspace/',
      ].join('\n'),
    );
    writeFileSync(join(app, 'Modules', 'Camera', '.gitignore'), 'nitrogen/generated/\n.build/\n.swiftpm/\n');
    for (const file of [
      'ios/Config/Secrets.xcconfig',
      'ios/Config/Base.xcconfig~',
      'ios/Config/.Base.xcconfig.swp',
      'ios/.DS_Store',
      'ios/NitroUI.xcodeproj/project.xcworkspace/contents.xcworkspacedata',
      'android/app/google-services.json',
      'android/app/build/outputs/app.apk',
      'android/.gradle/state',
      'Modules/Secret/Secret.swift',
      'Modules/Camera/nitrogen/generated/Camera.hpp',
      'Modules/Camera/.build/index',
    ])
      writeFileSync(join(app, file), 'x');
    const ignored = (plan: Awaited<ReturnType<typeof iosPlan>>) =>
      plan && 'inputs' in plan ? plan.inputs.filter((input) => input.name.startsWith('ignored/')) : plan;

    expect(ignored(await iosPlan())).toEqual([
      { name: 'ignored/Modules/Secret', path: 'Modules/Secret' },
      { name: 'ignored/ios/Config/Secrets.xcconfig', path: 'ios/Config/Secrets.xcconfig' },
    ]);
    expect(
      ignored(await android().cache?.({ root: app, variant: null, release: false, abi: null, env: env() })),
    ).toEqual([
      { name: 'ignored/Modules/Secret', path: 'Modules/Secret' },
      { name: 'ignored/android/app/google-services.json', path: 'android/app/google-services.json' },
    ]);
  });

  test('a module folder git ignores whole is keyed as one input without the outputs builds write in it', async () => {
    writeFileSync(join(app, 'app.json'), JSON.stringify({ name: 'Shop', modules: ['Modules/*'] }));
    for (const dir of ['Modules/Camera/nitrogen/generated', 'Modules/Camera/.build', 'Modules/Camera/ios'])
      mkdirSync(join(app, dir), { recursive: true });
    writeFileSync(join(app, '.gitignore'), 'Modules/\n');
    writeFileSync(join(app, 'Modules', 'Camera', 'ios', 'Camera.swift'), 'x');
    const plan = await iosPlan();
    expect(plan && 'inputs' in plan && plan.inputs.filter((input) => input.path.startsWith('Modules'))).toEqual([
      { name: 'ignored/Modules', path: 'Modules' },
    ]);
    expect(plan).toMatchObject({
      excluded: expect.arrayContaining(['Modules/Camera/.build', 'Modules/Camera/nitrogen/generated']),
    });
  });

  test('a native project outside the app folder builds uncached', async () => {
    writeFileSync(
      join(app, 'app.json'),
      JSON.stringify({ name: 'Shop', modules: [], android: { project: '../android' } }),
    );
    mkdirSync(join(root, 'android'));
    expect(await android().cache?.({ root: app, variant: null, release: false, abi: null, env: env() })).toEqual({
      ineligible: '../android is outside the app folder, so the plan cannot list its gitignored files',
    });
  });

  test('a git that another repository is pointed at builds uncached', async () => {
    expect(
      await ios().cache?.({
        root: app,
        scheme: undefined,
        configuration: null,
        simulator: null,
        arch: 'arm64',
        env: { ...env(), GIT_DIR: join(app, '.git') },
      }),
    ).toEqual({ ineligible: 'GIT_DIR is set, so git cannot list the gitignored files of this checkout' });
  });

  test('a gitignored file whose name the cache plan cannot key builds uncached', async () => {
    writeFileSync(join(app, '.gitignore'), 'ios/Secret Config.xcconfig\n');
    writeFileSync(join(app, 'ios', 'Secret Config.xcconfig'), 'x');
    expect(await iosPlan()).toEqual({
      ineligible: 'the gitignored ios/Secret Config.xcconfig has a name the cache plan cannot key',
    });
  });

  test('an app outside a git repository is not cached', async () => {
    rmSync(join(app, '.git'), { recursive: true });
    expect(await iosPlan()).toEqual({ ineligible: 'git could not list the gitignored files of the native project' });
  });

  describe('Package.resolved', () => {
    const resolved = (contents: string | { originHash: string; version: string }) => {
      const dir = join(app, 'ios', 'NitroUI.xcodeproj', 'project.xcworkspace', 'xcshareddata', 'swiftpm');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'Package.resolved'),
        typeof contents === 'string'
          ? contents
          : JSON.stringify({
              originHash: contents.originHash,
              pins: [
                {
                  identity: 'simdutf-swift',
                  kind: 'remoteSourceControl',
                  location: 'https://github.com/margelo/simdutf-swift.git',
                  state: { revision: `r${contents.version}`, version: contents.version },
                },
              ],
              version: 3,
            }),
      );
    };

    test('keys its pins, so a worktree whose SwiftPM origin hash differs shares the key', async () => {
      resolved({ originHash: 'checkout-a', version: '1.1.0' });
      const first = await iosPlan();
      expect(first).toMatchObject({
        parameters: { swiftPins: [{ identity: 'simdutf-swift', state: { revision: 'r1.1.0', version: '1.1.0' } }] },
      });
      resolved({ originHash: 'checkout-b', version: '1.1.0' });
      expect(await iosPlan()).toEqual(first);
      resolved({ originHash: 'checkout-b', version: '1.2.0' });
      expect(await iosPlan()).not.toEqual(first);
    });

    test('keys the SwiftPM configuration a pin resolves from, not the files Xcode writes', async () => {
      resolved({ originHash: 'checkout-a', version: '1.1.0' });
      const first = await iosPlan();
      const configuration = join(
        app,
        'ios',
        'NitroUI.xcodeproj',
        'project.xcworkspace',
        'xcshareddata',
        'swiftpm',
        'configuration',
      );
      mkdirSync(configuration);
      expect(await iosPlan()).toEqual(first);
      writeFileSync(join(configuration, 'registries.json'), '{"registries":{"[default]":{"url":"https://a"}}}');
      const second = await iosPlan();
      expect(second).not.toEqual(first);
      writeFileSync(join(configuration, 'registries.json'), '{"registries":{"[default]":{"url":"https://b"}}}');
      const third = await iosPlan();
      expect(third).not.toEqual(second);
      writeFileSync(join(configuration, '.DS_Store'), 'finder');
      writeFileSync(join(configuration, '..', '..', 'IDEWorkspaceChecks.plist'), 'xcode');
      expect(await iosPlan()).toEqual(third);
      writeFileSync(join(root, 'mirrors.json'), '{"object":[]}');
      symlinkSync(join(root, 'mirrors.json'), join(configuration, 'mirrors.json'));
      const linked = await iosPlan();
      expect(linked).not.toEqual(third);
      writeFileSync(join(root, 'mirrors.json'), '{"object":[{"mirror":"https://m"}]}');
      expect(await iosPlan()).not.toEqual(linked);
    });

    test('one Stim cannot read builds uncached', async () => {
      resolved('{');
      expect(await iosPlan()).toEqual({ ineligible: 'Package.resolved holds no pins Stim can read' });
    });
  });

  test('the bytecode Python writes beside the Mbed TLS scripts of a keyed package does not change the key', async () => {
    pkg('nitro-ui-cli', {
      bin: { 'nitro-ui': './src/bin.js' },
      dependencies: { 'nitro-ui-core': '0.3.0', 'nitro-networking': '0.3.0' },
    });
    const mbedtls = join(pkg('nitro-networking'), 'third-party', 'mbedtls');
    const framework = join(mbedtls, 'framework', 'scripts', 'mbedtls_framework');
    mkdirSync(join(mbedtls, 'scripts'), { recursive: true });
    mkdirSync(framework, { recursive: true });
    writeFileSync(join(mbedtls, 'scripts', 'config.py'), 'import framework_scripts_path\n');
    writeFileSync(join(framework, 'config_common.py'), 'MAX = 1\n');
    mkdirSync(join(app, 'android'));
    const plan = await android().cache?.({ root: app, variant: null, release: false, abi: null, env: env() });
    if (!plan || 'ineligible' in plan) throw new Error(`no cache plan: ${JSON.stringify(plan)}`);
    const key = async () =>
      (
        await fingerprintNativeInputs(
          plan.inputs.map((input) => ({
            name: input.name,
            path: resolvePath(app, input.path),
            optional: input.optional,
          })),
          { excluded: (plan.excluded ?? []).map((path) => resolvePath(app, path)), parameters: plan.parameters },
        )
      ).hash;
    const before = await key();

    for (const dir of [join(mbedtls, 'scripts', '__pycache__'), join(framework, '__pycache__')]) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'module.cpython-314.pyc'), 'bytecode');
    }
    expect(await key()).toBe(before);

    writeFileSync(join(framework, 'config_common.py'), 'MAX = 2\n');
    expect(await key()).not.toBe(before);
  });

  test('each plan bundles into its own folder in .nitro, removes the ones a cancelled call left, and keeps a running one', async () => {
    const left = join(app, '.nitro', 'stim-svgs-left');
    const running = join(app, '.nitro', 'stim-svgs-running');
    for (const dir of [left, running]) {
      mkdirSync(join(dir, 'assets', 'svg'), { recursive: true });
      writeFileSync(join(dir, 'assets', 'svg', 'nitro_image_other.svg'), '');
    }
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(left, old, old);
    expect(await iosPlan()).toMatchObject({ parameters: { svgs: ['nitro_image_a.svg', 'nitro_image_b.svg'] } });
    expect(readdirSync(join(app, '.nitro'))).toEqual(['stim-svgs-running']);
  });

  test('a .nitro that links elsewhere is not swept', async () => {
    const shared = join(root, 'shared-nitro');
    mkdirSync(join(shared, 'stim-svgs-other'), { recursive: true });
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(join(shared, 'stim-svgs-other'), old, old);
    symlinkSync(shared, join(app, '.nitro'));
    expect(await iosPlan()).toMatchObject({ parameters: { svgs: ['nitro_image_a.svg', 'nitro_image_b.svg'] } });
    expect(readdirSync(shared)).toEqual(['stim-svgs-other']);
  });

  test('two plans of one app at once each key their own SVGs', async () => {
    bun('1.3.13', 'exit 0', true);
    const plans = await Promise.all([iosPlan(), iosPlan()]);
    for (const plan of plans)
      expect(plan).toMatchObject({ parameters: { svgs: ['nitro_image_a.svg', 'nitro_image_b.svg'] } });
  });

  test('an app whose bundle fails is not cached, with the bundler line', async () => {
    rmSync(join(root, 'svgs-ios'));
    expect(
      await ios().cache?.({
        root: app,
        scheme: undefined,
        configuration: null,
        simulator: null,
        arch: 'arm64',
        env: env(),
      }),
    ).toEqual({ ineligible: 'bundling the app to find its SVGs failed: Could not resolve ./App' });
  });

  test.each([
    [
      'an iOS Release build',
      () =>
        ios().cache?.({
          root: app,
          scheme: undefined,
          configuration: 'Release',
          simulator: null,
          arch: 'all',
          env: env(),
        }),
    ],
    [
      'an Android release build',
      () => android().cache?.({ root: app, variant: null, release: true, abi: null, env: env() }),
    ],
    [
      'another Android variant',
      () => android().cache?.({ root: app, variant: 'staging', release: false, abi: null, env: env() }),
    ],
    [
      'a debug variant from app.json that is not a debug build type',
      () => {
        writeFileSync(join(app, 'app.json'), JSON.stringify({ name: 'Shop', android: { debugVariant: 'staging' } }));
        return android().cache?.({ root: app, variant: null, release: false, abi: null, env: env() });
      },
    ],
  ])('%s is not cached', async (_, plan) => {
    expect(await plan()).toEqual({ ineligible: expect.stringContaining('app JavaScript') });
  });

  test('an Android build whose last local.properties sdk.dir names another SDK than the keyed one is not cached', async () => {
    mkdirSync(join(app, 'android'));
    writeFileSync(join(app, 'android', 'local.properties'), 'sdk.dir=/sdk\nsdk.dir /other/sdk\n');
    expect(
      await android().cache?.({
        root: app,
        variant: null,
        release: false,
        abi: null,
        env: { ...env(), ANDROID_HOME: '/sdk' },
      }),
    ).toEqual({
      ineligible: 'android/local.properties names the Android SDK /other/sdk, and the build is keyed by /sdk',
    });
  });
});
