import { withAmbientContext } from '@stim-cli/core';
import { defaultAndroidSdkRoot } from '@stim-cli/core/toolchain';
import { workspaceNativeRunClaim } from '@stim-cli/core/state';
import { testContext } from './_context.ts';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { buildAndroidOperation } from '../commands/android/build.ts';
import { readAndroidBuildPlan } from '../commands/android/next-build.ts';
import { startsWithoutLookup } from '../integrations/plugin-android.ts';
import { androidBuildToolName } from '../devices/android.ts';
import { getExecutor, resetExecutor, setExecutor, type Executor } from '../exec.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { makeExecutor, makeExitingChild } from './_factories.ts';
import { installPlugin } from './_plugin-fixture.ts';

let directory: string;
let root: string;
let runs: { file: string; args: readonly string[]; cwd: unknown }[];
let exportApk: (output: string) => number;

function write(path: string, content = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function plugin(declared: Record<string, unknown>) {
  const dir = join(directory, 'stim-plugin-game');
  write(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-game',
      stimPlugin: {
        kinds: { project: 1 },
        project: { id: 'game', name: 'Game', markers: ['game.project'], targets: { android: { build: declared } } },
      },
    }),
  );
  write(join(directory, 'state', 'config.json'), JSON.stringify({ plugins: [dir] }));
}

function build(variant?: string, env: NodeJS.ProcessEnv = process.env) {
  const context = testContext({ cwd: root, projectRoot: root, env });
  return withAmbientContext(context, () =>
    buildAndroidOperation(context, root, { remoteBuild: 'local', abi: 'arm64-v8a', ...(variant ? { variant } : {}) }),
  );
}

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-android-')));
  root = join(directory, 'game');
  const sdk = join(directory, 'sdk');
  for (const [key, value] of Object.entries({
    HOME: join(directory, 'home'),
    USERPROFILE: join(directory, 'home'),
    ANDROID_HOME: sdk,
    STIM_HOME: join(directory, 'state'),
    STIM_BUILD_CACHE: join(directory, 'cache'),
  }))
    vi.stubEnv(key, value);
  for (const tool of ['aapt2', 'apksigner']) write(join(sdk, 'build-tools', '36.0.0', androidBuildToolName(tool)));
  write(join(root, 'game.project'));
  plugin({
    debug: ['export-tool', '--path', '{root}', '--debug', '{output}'],
    release: ['export-tool', '--path', '{root}', '--release', '{output}'],
    output: 'apk',
  });
  runs = [];
  exportApk = (output) => {
    write(output, `apk ${runs.length}`);
    return 0;
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useExecutor((name) => join(directory, 'bin', name));
});

function useExecutor(findExecutable: Executor['findExecutable']) {
  setExecutor(
    makeExecutor({
      findExecutable,
      spawn: (file, args = [], options) => {
        runs.push({ file, args, cwd: options?.cwd });
        const code = exportApk(args.at(-1) ?? '');
        return makeExitingChild(code, code === 0 ? '' : 'ERROR: the export preset was not found\n');
      },
      runFileAsync: async (file) => {
        if (file.endsWith(androidBuildToolName('apksigner')))
          return `Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}\n`;
        if (file.endsWith(androidBuildToolName('aapt2')))
          return "package: name='dev.example.game' versionCode='1'\nnative-code: 'arm64-v8a'\n";
        return '';
      },
    }),
  );
}

afterEach(() => {
  resetExecutor();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

test('a declared Android build runs the plugin command in the project root and takes the APK it wrote outside the tree', async () => {
  const debug = await build();
  const output = join(workspaceDir(root), 'plugin-build', 'android-debug.apk');
  expect(runs).toEqual([
    { file: join(directory, 'bin', 'export-tool'), args: ['--path', root, '--debug', output], cwd: root },
  ]);
  expect(debug).toMatchObject({
    androidPackage: 'dev.example.game',
    variant: 'debug',
    cacheHit: false,
    cacheSkipped: true,
    cacheKey: null,
    builtOn: 'here',
  });
  expect(readFileSync(debug.apkPath, 'utf8')).toBe('apk 1');

  await build('release');
  expect(runs[1]?.args).toEqual([
    '--path',
    root,
    '--release',
    join(workspaceDir(root), 'plugin-build', 'android-release.apk'),
  ]);
});

test('a build command that exits 0 without writing its output fails, and an earlier APK does not stand in for it', async () => {
  await build();
  exportApk = () => 0;
  await expect(build()).rejects.toMatchObject({
    code: 'STIM_BUILD_FAILED',
    message: expect.stringMatching(/stim-plugin-game \(export-tool\) exited with code 0 and wrote no APK at /),
  });
});

test('a directory left at the output path is replaced by the APK the next build writes', async () => {
  mkdirSync(join(workspaceDir(root), 'plugin-build', 'android-debug.apk', 'leftover'), { recursive: true });
  const debug = await build();
  expect(readFileSync(debug.apkPath, 'utf8')).toBe('apk 1');
});

test('a build command that exits non-zero fails with its last output', async () => {
  exportApk = () => 1;
  await expect(build()).rejects.toMatchObject({
    code: 'STIM_BUILD_FAILED',
    message: 'The Android build command of the plugin stim-plugin-game (export-tool) exited with code 1.',
    details: { lines: ['ERROR: the export preset was not found'] },
  });
});

test('a variant the plugin declares no command for refuses before anything runs', async () => {
  plugin({ debug: ['export-tool', '{output}'], output: 'apk' });
  await expect(build('release')).rejects.toMatchObject({
    code: 'STIM_BAD_ARG',
    message: 'The plugin stim-plugin-game declares no Android build for the variant "release".',
  });
  expect(runs).toEqual([]);
});

test.skipIf(process.platform === 'win32')(
  'a bare executable name runs the file found on PATH, never one of that name in the project root',
  async () => {
    resetExecutor();
    const lookup = getExecutor().findExecutable;
    for (const dir of [root, join(directory, 'bin')]) {
      write(join(dir, 'export-tool'), '#!/bin/sh\n');
      chmodSync(join(dir, 'export-tool'), 0o755);
    }
    vi.stubEnv('PATH', ['.', '', join(directory, 'bin')].join(delimiter));
    useExecutor(lookup);

    await build();
    expect(runs.map((run) => run.file)).toEqual([join(directory, 'bin', 'export-tool')]);

    rmSync(join(directory, 'bin', 'export-tool'));
    await expect(build()).rejects.toMatchObject({
      code: 'STIM_BUILD_FAILED',
      message: 'The plugin stim-plugin-game could not start export-tool: it is not on PATH.',
    });
    expect(runs).toHaveLength(1);
  },
);

test.each(['remote-only', 'builder.example.ts.net'])(
  'a plan with --remote-build %s refuses, since a plugin build never leaves this machine',
  async (remoteBuild) => {
    const context = testContext({ cwd: root, projectRoot: root });
    const plan = await withAmbientContext(context, () => readAndroidBuildPlan(context, { remoteBuild }));
    expect(plan).toMatchObject({ refusal: { code: 'STIM_OFFLOAD_REFUSED' } });
  },
);

test.each([
  ['win32', 'C:\\Godot\\Godot.EXE', true],
  ['win32', 'C:\\tools\\export.cmd', false],
  ['linux', '/usr/local/bin/godot', true],
] as const)('on %s a plugin build may start %s: %s', (platform, program, allowed) => {
  expect(startsWithoutLookup(program, platform)).toBe(allowed);
});

describe.skipIf(process.platform === 'win32')('a kinds.project 3 module that builds Android', () => {
  const log = () => join(directory, 'module-input.json');
  let inspections = 0;

  beforeEach(() => {
    const dir = join(directory, 'stim-plugin-game');
    write(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'stim-plugin-game',
        stimPlugin: {
          kinds: { project: 3 },
          project: {
            id: 'game',
            name: 'Game',
            markers: ['game.project'],
            module: 'plugin.mjs',
            targets: { android: {} },
          },
        },
      }),
    );
    write(
      join(dir, 'plugin.mjs'),
      `import { existsSync, writeFileSync } from 'node:fs';
export const createProjectPlugin = () => ({
  android: {
    buildTool: 'fixture-gradle',
    variantProblem: (variant) => {
      writeFileSync(${JSON.stringify(join(directory, 'variant-claimed'))}, String(existsSync(${JSON.stringify(workspaceNativeRunClaim(root))})));
      return variant === 'staging' ? { message: 'No staging.', remedy: 'Use debug.' } : null;
    },
    build: ({ root, variant, release, abi, env }) => {
      writeFileSync(${JSON.stringify(log())}, JSON.stringify({ variant, release, abi, ticket: env.STIM_ACCESS_TICKET ?? null }));
      return { argv: [root + '/gradlew', 'assemble'], env };
    },
    result: ({ lines }) => ({ apk: 'out/app.apk', diagnostics: lines.filter((line) => line.startsWith('ERROR')) }),
  },
});
`,
    );
    write(
      join(root, 'gradlew'),
      `#!/bin/sh\necho "$PWD $*" >> ran\nmkdir -p out\necho apk > out/app.apk\n[ -f fail ] || exit 0\necho 'ERROR: the export preset was not found' >&2\nexit 1\n`,
    );
    chmodSync(join(root, 'gradlew'), 0o755);
    vi.stubEnv('STIM_ACCESS_TICKET', 'secret');
  });

  test('runs the argv build returns in the root and installs the APK result names, relative to the root', async () => {
    const debug = await build();
    expect(readFileSync(join(root, 'ran'), 'utf8')).toBe(`${root} assemble\n`);
    expect(JSON.parse(readFileSync(log(), 'utf8'))).toEqual({
      variant: null,
      release: false,
      abi: 'arm64-v8a',
      ticket: null,
    });
    expect(readFileSync(join(directory, 'variant-claimed'), 'utf8')).toBe('true');
    expect(debug).toMatchObject({ androidPackage: 'dev.example.game', cacheSkipped: true, cacheKey: null });
    expect(readFileSync(debug.apkPath, 'utf8')).toBe('apk\n');
  });

  test('a build that exits non-zero fails with the diagnostics result returns, even when it names an APK', async () => {
    write(join(root, 'fail'));
    await expect(build()).rejects.toMatchObject({
      code: 'STIM_BUILD_FAILED',
      message: 'fixture-gradle exited with code 1.',
      details: { diagnostics: ['ERROR: the export preset was not found'] },
    });
  });

  function useCachePlan(plan: string) {
    const source = join(directory, 'stim-plugin-game');
    const module = readFileSync(join(source, 'plugin.mjs'), 'utf8');
    write(join(source, 'plugin.mjs'), module.replace('buildTool:', `cache: () => (${plan}),\n    buildTool:`));
    write(
      join(directory, 'state', 'config.json'),
      JSON.stringify({ plugins: [installPlugin(join(directory, 'state'), source)] }),
    );
    write(join(directory, 'jdk', 'release'), 'JAVA_VERSION="21"\n');
    vi.stubEnv('JAVA_HOME', join(directory, 'jdk'));
    write(join(directory, 'sdk', 'build-tools', '36.0.0', 'source.properties'), 'Pkg.Revision=36.0.0\n');
    const fake = getExecutor();
    resetExecutor();
    const real = getExecutor();
    inspections = 0;
    setExecutor({
      ...fake,
      runFileAsync: (file, args, options) => {
        if (args.includes('--print-certs')) inspections++;
        return (/apksigner|aapt2/.test(file) ? fake : real).runFileAsync(file, args, options);
      },
    });
  }

  test('an installed module with a cache plan stores its debug APK, and an unchanged rebuild runs no build', async () => {
    useCachePlan("{ inputs: [{ name: 'game.project', path: 'game.project' }], relocatable: true }");
    const first = await build();
    expect(first).toMatchObject({
      cacheHit: false,
      cacheSkipped: false,
      cacheKey: expect.stringMatching(/-debug-sim-arm64-v8a$/),
    });
    expect(inspections).toBe(1);
    const second = await build();
    expect(second).toMatchObject({ cacheHit: 'local', cacheKey: first.cacheKey, androidPackage: 'dev.example.game' });
    expect(inspections).toBe(2);
    expect(readFileSync(join(root, 'ran'), 'utf8')).toBe(`${root} assemble\n`);
  });

  test('a declared environment variable keys the value the build receives, including the SDK Stim found', async () => {
    useCachePlan("{ inputs: [{ name: 'game.project', path: 'game.project' }], environment: ['ANDROID_HOME'] }");
    vi.stubEnv('ANDROID_HOME', undefined);
    vi.stubEnv('ANDROID_SDK_ROOT', undefined);
    mkdirSync(dirname(defaultAndroidSdkRoot(process.env)), { recursive: true });
    renameSync(join(directory, 'sdk'), defaultAndroidSdkRoot(process.env));
    const found = await build();
    vi.stubEnv('ANDROID_HOME', defaultAndroidSdkRoot(process.env));
    const named = await build();
    expect(named).toMatchObject({ cacheHit: 'local', cacheKey: found.cacheKey });
  });

  test('a declared environment variable keys the value Windows finds under another case, with the SDK Stim found', async () => {
    useCachePlan("{ inputs: [{ name: 'game.project', path: 'game.project' }], environment: ['GAME_SETTING'] }");
    vi.stubEnv('ANDROID_HOME', undefined);
    vi.stubEnv('ANDROID_SDK_ROOT', undefined);
    mkdirSync(dirname(defaultAndroidSdkRoot(process.env)), { recursive: true });
    renameSync(join(directory, 'sdk'), defaultAndroidSdkRoot(process.env));
    const windows = (value: string): NodeJS.ProcessEnv =>
      new Proxy(
        { ...process.env, Game_Setting: value },
        {
          get: (target, name) =>
            typeof name === 'string'
              ? Object.entries(target).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1]
              : undefined,
        },
      );
    const first = await build(undefined, windows('a'));
    const second = await build(undefined, windows('b'));
    expect(second.cacheKey).not.toBe(first.cacheKey);
    expect(second.cacheHit).toBe(false);
  });

  test('a variant the module refuses fails before anything runs', async () => {
    await expect(build('staging')).rejects.toMatchObject({
      code: 'STIM_BAD_ARG',
      message: 'No staging.',
      remedy: 'Use debug.',
    });
    expect(existsSync(join(root, 'ran'))).toBe(false);
  });
});
