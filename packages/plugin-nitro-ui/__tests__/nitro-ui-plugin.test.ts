import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectPluginHost, ProjectPluginIos } from 'stim/plugin';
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

/** A `bun` that prints `version` and whether it has Bun.JSONC for `-e`, and otherwise runs `prepare` as `script`. */
function bun(version: string, jsonc: boolean, prepare = 'exit 0'): void {
  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh\nif [ "$1" = -e ]; then echo "${version} ${jsonc ? 'function' : 'undefined'}"; exit 0; fi\necho "$@" > "${join(root, 'prepared')}"\n${prepare}\n`,
  );
  chmodSync(join(bin, 'bun'), 0o755);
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
  bun('1.3.13', true);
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
      '/usr/bin/xcodebuild',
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
      () => bun('1.3.3', false, `echo "undefined is not an object (evaluating 'Bun.JSONC.parse')" >&2; exit 1`),
      `nitro-ui prepare with Bun 1.3.3 at ${'<bin>'}/bun failed: undefined is not an object (evaluating 'Bun.JSONC.parse')`,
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

  test('only a build that exited 0 names the app it built; a failed one reports the compiler errors', async () => {
    const plugin = ios();
    await plugin.build({
      root: app,
      scheme: undefined,
      configuration: null,
      simulator: 'S',
      arch: 'arm64',
      env: env(),
    });
    const products = join(app, '.nitro', 'build', 'Build', 'Products', 'Debug-iphonesimulator');
    mkdirSync(join(products, 'NitroUI.app'), { recursive: true });
    const failure = '/app/ios/NitroUI/AppDelegate.swift:3:1: error: cannot find type';
    expect(await plugin.result({ lines: ['CompileSwift', failure], exitCode: 65, error: null })).toEqual({
      app: null,
      diagnostics: [failure],
    });
    expect(await plugin.result({ lines: ['** BUILD SUCCEEDED **'], exitCode: 0, error: null })).toEqual({
      app: join(products, 'NitroUI.app'),
      diagnostics: [],
    });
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

  test('doctor names a Bun on PATH that prepare cannot run with, and a missing install', async () => {
    const doctor = async () => (await createProjectPlugin(host()).doctor?.()) ?? [];
    expect(await doctor()).toEqual([]);
    bun('1.3.3', false);
    rmSync(join(app, 'node_modules'), { recursive: true });
    expect(await doctor()).toMatchObject([
      { code: 'nitro-ui-install', fix: 'bun install' },
      { code: 'nitro-ui-bun', detail: expect.stringContaining(`Bun 1.3.3 at ${join(bin, 'bun')}`) },
    ]);
  });
});
