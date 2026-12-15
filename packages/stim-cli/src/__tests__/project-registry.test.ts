import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectRegistry, type ProjectIntegration } from '../integrations/project-registry.ts';
import {
  configuredProjectPlugins,
  projectIntegrations,
  projectPluginAt,
  projectRegistry,
} from '../integrations/projects.ts';
import { findServerWorkspace, noProjectRefusal } from '../workspace/project.ts';
import { upsertProject } from '../workspace/config.ts';
import { getExecutor } from '../exec.ts';
import { testContext } from './_context.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';
import { writeNativeXcodeProject } from './_native-xcode-project.ts';

const NITRO_UI_DIR = fileURLToPath(new URL('../../../plugin-nitro-ui', import.meta.url));

const testIos: ProjectIntegration = {
  id: 'test-ios',
  inspect(root) {
    if (!existsSync(join(root, 'App.xcodeproj'))) return null;
    return {
      root: 'candidate',
      application: true,
      platforms: () => ['ios'],
      validate: (operation) => (operation === 'ios' ? null : undefined),
    };
  },
};

const testAndroid: ProjectIntegration = {
  id: 'test-android',
  inspect(root) {
    if (!existsSync(join(root, 'build.gradle.kts'))) return null;
    return {
      root: 'candidate',
      application: true,
      platforms: () => ['android'],
      validate: (operation) => (operation === 'android' ? null : undefined),
    };
  },
};

const registry = createProjectRegistry([...projectIntegrations, testIos, testAndroid]);
let dir: string;
let home: string;

function write(path: string, text = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function packageAt(root: string, app = true) {
  write(
    join(root, 'package.json'),
    JSON.stringify(app ? { dependencies: { 'react-native': '0.81.0' } } : { name: 'tools' }),
  );
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-project-registry-')));
  home = mkdtempSync(join(tmpdir(), 'stim-home-'));
  process.env.STIM_HOME = home;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

test('a shared Cargo binary only advertises the configured desktop targets when specified', () => {
  write(join(dir, 'Cargo.toml'), '[package]\nname = "viewer"\nversion = "0.1.0"\n');
  write(join(dir, 'src/main.rs'));
  const context = { projectPath: dir, gitCommonDir: null, repoRoot: null };
  const linux = { product: 'viewer' };
  const windows = { executable: 'viewer.exe', buildCommand: 'build' };
  expect(projectRegistry.detectProject(dir, { context, settings: { linux } }).platforms).toEqual(['linux']);
  expect(projectRegistry.detectProject(dir, { context, settings: { windows } }).platforms).toEqual(['windows']);
  expect(projectRegistry.detectProject(dir, { context, settings: { linux, windows } }).platforms).toEqual([
    'windows',
    'linux',
  ]);
  expect(projectRegistry.detectProject(dir, { context, settings: {} }).platforms).toEqual(['windows', 'linux']);
});

test('RN admission is independent of advertised platforms and composes with SwiftPM and configured web', () => {
  packageAt(dir);
  expect(
    projectRegistry.detectProject(dir, {
      context: { projectPath: dir, gitCommonDir: null, repoRoot: null },
      settings: {},
    }).platforms,
  ).toEqual([]);
  expect(projectRegistry.projectProblem(dir, 'ios')).toBeNull();
  expect(projectRegistry.projectProblem(dir, 'android')).toBeNull();
  write(join(dir, 'Package.swift'));
  const settings = { macos: { product: 'App', infoPlist: 'Info.plist' }, web: { url: 'http://localhost:8000' } };
  expect(
    projectRegistry.detectProject(dir, {
      context: { projectPath: dir, gitCommonDir: null, repoRoot: null },
      settings: settings,
    }).platforms,
  ).toEqual(['macos', 'web']);
  expect(projectRegistry.projectProblem(dir, 'dev-server')).toBeNull();

  write(join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '57.0.0' } }));
  write(join(dir, 'app.json'), JSON.stringify({ expo: { platforms: ['web'] } }));
  expect(
    projectRegistry.detectProject(dir, {
      context: { projectPath: dir, gitCommonDir: null, repoRoot: null },
      settings: {},
    }).platforms,
  ).toEqual(['web']);
  expect(projectRegistry.projectProblem(dir, 'ios')).toBeNull();
  expect(projectRegistry.projectProblem(dir, 'android')).toBeNull();
});

test('an Exact app needs the exact plugin installed, which then serves iOS only, while an Expo app.json stays React Native', () => {
  const exact = join(dir, 'exact');
  write(join(exact, 'package.json'), JSON.stringify({ name: 'shop', private: true }));
  write(join(exact, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' }, host: { ios: {} } }));
  write(join(exact, 'exact.mjs'));
  const detect = (root: string) =>
    projectRegistry.detectProject(root, {
      context: { projectPath: root, gitCommonDir: null, repoRoot: null },
      settings: {},
    });
  const off = {
    kind: 'not-an-app',
    message: `${exact} is an Exact project, which the plugin @stim-cli/plugin-exact serves, and that plugin is not installed.`,
    remedy: 'Install it with stim plugin add @stim-cli/plugin-exact, then run this again.',
  };
  for (const operation of ['ios', 'android', 'dev-server'] as const)
    expect(projectRegistry.projectProblem(exact, operation)).toEqual(off);
  expect(detect(exact)).toEqual({ platforms: [], devServer: false });

  installKnownPlugin('exact', home);
  setPlugins('exact');
  const ios = projectRegistry.selectIos(exact);
  expect('id' in ios ? [ios.id, ios.iosModulePackage] : ios.problem.message).toEqual([
    'plugin-project',
    '@stim-cli/plugin-exact',
  ]);
  const iosOnly = {
    kind: 'not-an-app',
    message: `The plugin @stim-cli/plugin-exact builds the Exact project at ${exact} for iOS only.`,
    remedy: "Run stim ios to build and run it on this workspace's simulator. Use Exact's own tools for anything else.",
  };
  expect(projectRegistry.projectProblem(exact, 'android')).toEqual(iosOnly);
  expect(projectRegistry.projectProblem(exact, 'dev-server')).toEqual(iosOnly);
  expect(detect(exact)).toEqual({ platforms: ['ios'], devServer: false });

  const expo = join(dir, 'expo');
  write(join(expo, 'package.json'), JSON.stringify({ dependencies: { expo: '57.0.0' } }));
  write(join(expo, 'app.json'), JSON.stringify({ expo: {} }));
  const expoIos = projectRegistry.selectIos(expo);
  expect('id' in expoIos ? expoIos.id : expoIos.problem.message).toBe('react-native');
  expect(detect(expo).devServer).toBe(true);
  write(join(expo, 'package.json'), '{ "dependencies": ');
  expect(detect(expo).devServer).toBe(true);
});

test.each([
  ['without', {}],
  ['with', { 'package.json': JSON.stringify({ name: 'shop', private: true }) }],
])(
  'an Exact app %s its own package.json inside a React Native app is its own root, whether the plugin is on or off',
  (_, own: Record<string, string>) => {
    packageAt(dir);
    const exact = join(dir, 'apps', 'shop');
    for (const [name, text] of Object.entries({
      ...own,
      'exact.mjs': '',
      'app.json': JSON.stringify({ app: { id: 'com.example.shop' } }),
    }))
      write(join(exact, name), text);
    const off = {
      message: `${exact} is an Exact project, which the plugin @stim-cli/plugin-exact serves, and that plugin is not installed.`,
      remedy: 'Install it with stim plugin add @stim-cli/plugin-exact, then run this again.',
    };
    expect(projectRegistry.findProjectRoot(join(exact, 'logic'))).toBe('package.json' in own ? exact : null);
    expect(noProjectRefusal(join(exact, 'logic'))).toEqual({ code: 'STIM_NO_PROJECT', ...off });
    expect(projectRegistry.projectProblem(exact, 'ios')).toEqual({ kind: 'not-an-app', ...off });

    installKnownPlugin('exact', home);
    setPlugins('exact');
    expect(projectRegistry.findProjectRoot(join(exact, 'logic'))).toBe(exact);
    const ios = projectRegistry.selectIos(exact);
    expect('id' in ios ? ios.id : ios.problem.message).toBe('plugin-project');
  },
);

test.each([['an Xcode container', { 'App.xcodeproj/project.pbxproj': '' }]])(
  'a Godot marker beside %s, with the godot plugin off, leaves the folder to the native integration',
  (_, files: Record<string, string>) => {
    const game = join(dir, 'game');
    for (const [name, text] of Object.entries({ ...files, 'project.godot': '' })) write(join(game, name), text);
    expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBe(game);
  },
);

test('symlinks resolve native ownership and workspace identity by canonical paths', () => {
  const app = join(dir, 'app');
  packageAt(app);
  const native = join(app, 'native-project');
  write(join(native, 'App.xcodeproj'));
  symlinkSync(native, join(app, 'ios'), 'junction');
  const alias = join(dir, 'alias');
  symlinkSync(app, alias, 'junction');
  expect(registry.findProjectRoot(join(alias, 'ios'))).toBe(app);
  expect(registry.projectProblem(join(alias, 'ios'), 'ios')?.remedy).toContain(app);
  expect(registry.projectProblem(alias, 'ios')).toBeNull();
});

test('unreadable relevant manifests refuse instead of falling back to another integration or registered app', () => {
  packageAt(dir);
  getExecutor().runFile('git', ['-C', dir, 'init', '-q'], { timeoutMs: 60_000 });
  upsertProject(dir, {});
  const nested = join(dir, 'nested');
  write(join(nested, 'package.json'), '{');
  write(join(nested, 'App.xcodeproj'));
  expect(registry.findProjectRoot(nested)).toBe(nested);
  const problem = registry.projectProblem(nested, 'ios');
  expect(problem?.kind).toBe('unreadable');
  expect(problem?.message).toContain(join(nested, 'package.json'));
  expect(problem?.remedy).toMatch(/Fix the JSON/);
  expect(findServerWorkspace(nested, registry)).toEqual({ root: nested, from: null });
});

function projectPlugin(name: string, project: unknown, kinds: unknown = { project: 1 }): string {
  const plugin = join(home, name);
  write(join(plugin, 'package.json'), JSON.stringify({ name, stimPlugin: { kinds, project } }));
  return plugin;
}

function setPlugins(...plugins: string[]) {
  write(join(home, 'config.json'), JSON.stringify({ plugins }));
}

const godot = { id: 'godot', name: 'Godot', markers: ['project.godot', 'export_presets.cfg'] };
const exportApk = ['godot', '--path', '{root}', '--export-debug', 'Android', '{output}'];
const androidTarget = (build: Record<string, unknown>) => ({
  ...godot,
  targets: { android: { build: { debug: exportApk, output: 'apk', ...build } } },
});

const exportApp = ['godot', '--path', '{root}', '--export-debug', 'macOS', '{output}'];
const macosTarget = (build: Record<string, unknown>) => ({
  ...godot,
  targets: { macos: { build: { debug: exportApp, output: 'app', ...build } } },
});

test('a plugins entry makes a folder holding every marker a project with no build or run, until the entry leaves the setting', () => {
  const game = join(dir, 'game');
  write(join(game, 'project.godot'));
  write(join(game, 'scenes', 'main.tscn'));
  const plugin = projectPlugin('stim-plugin-godot', godot);
  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBeNull();

  setPlugins(plugin);
  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBeNull();

  write(join(game, 'export_presets.cfg'));
  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBe(game);
  expect(projectRegistry.keepsWorkspace(game)).toBe(true);
  expect(projectRegistry.isMobileProject(game)).toBe(false);
  for (const operation of ['ios', 'android', 'macos', 'dev-server'] as const) {
    const problem = projectRegistry.projectProblem(game, operation);
    expect(problem?.kind).toBe('not-an-app');
    expect(problem?.message).toBe(
      `The plugin stim-plugin-godot recognises ${game} as a Godot project and adds no build or run for it.`,
    );
    expect(problem?.remedy).toContain("Godot's own tools");
  }

  setPlugins();
  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBeNull();
  expect(projectRegistry.keepsWorkspace(game)).toBe(false);
});

test('a plugin marker in a React Native app keeps the built-in build and run', () => {
  packageAt(dir);
  write(join(dir, 'project.godot'));
  setPlugins(projectPlugin('stim-plugin-godot', { ...godot, markers: ['project.godot'] }));
  expect(projectRegistry.selectIos(dir)).toMatchObject({ id: 'react-native' });
  expect(projectRegistry.selectAndroid(dir)).toMatchObject({ id: 'react-native' });
  expect(projectRegistry.projectProblem(dir, 'dev-server')).toBeNull();
  expect(projectRegistry.projectProblem(dir, 'macos')?.message).toContain('adds no build or run for it');
});

test('a declared Android target serves android only, and yields it to a bundled integration in the same root', () => {
  const game = join(dir, 'game');
  write(join(game, 'project.godot'));
  setPlugins(projectPlugin('stim-plugin-godot', { ...androidTarget({}), markers: ['project.godot'] }));
  expect(projectRegistry.selectAndroid(game)).toMatchObject({ id: 'plugin-project' });
  expect(
    projectRegistry.detectProject(game, {
      context: { projectPath: game, gitCommonDir: null, repoRoot: null },
      settings: {},
    }),
  ).toEqual({ platforms: ['android'], devServer: false });
  for (const operation of ['ios', 'macos', 'dev-server'] as const)
    expect(projectRegistry.projectProblem(game, operation)).toMatchObject({
      kind: 'not-an-app',
      message: `The plugin stim-plugin-godot builds the Godot project at ${game} for Android only.`,
    });

  packageAt(game);
  expect(projectRegistry.selectAndroid(game)).toMatchObject({ id: 'react-native' });
  expect(projectRegistry.selectDoctor(game).problem).toBeNull();
});

test('a declared macOS target serves macos, and a Swift package in the same root keeps its own macOS build', async () => {
  const game = join(dir, 'game');
  write(join(game, 'project.godot'));
  setPlugins(projectPlugin('stim-plugin-godot', { ...macosTarget({}), markers: ['project.godot'] }, { project: 2 }));
  expect(projectRegistry.selectMacos(game)).toHaveProperty('load');
  expect(
    projectRegistry.detectProject(game, {
      context: { projectPath: game, gitCommonDir: null, repoRoot: null },
      settings: {},
    }).platforms,
  ).toEqual(['macos']);
  expect(projectRegistry.projectProblem(game, 'android')).toMatchObject({
    message: `The plugin stim-plugin-godot builds the Godot project at ${game} for macOS only.`,
    remedy: "Run stim macos to build and run it on this Mac. Use Godot's own tools for anything else.",
  });

  write(join(game, 'Package.swift'));
  const selected = projectRegistry.selectMacos(game);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  await expect((await selected.load()).prepare(testContext({ projectRoot: game, cwd: game }), {})).rejects.toThrow(
    'Set macos.product and macos.infoPlist explicitly',
  );
});

test.each([
  [
    'the id of a bundled integration',
    { ...godot, id: 'react-native' },
    { project: 1 },
    /"react-native" is the id of a project integration Stim bundles/,
  ],
  ['an id that is not lowercase', { ...godot, id: 'Godot' }, { project: 1 }, /stimPlugin\.project\.id is "Godot"/],
  ['a name that spans lines', { ...godot, name: 'Godot\nEngine' }, { project: 1 }, /stimPlugin\.project\.name/],
  [
    'a marker in a subfolder',
    { ...godot, markers: ['addons/plugin.cfg'] },
    { project: 1 },
    /holds "addons\/plugin\.cfg"/,
  ],
  ['a glob marker', { ...godot, markers: ['*.godot'] }, { project: 1 }, /holds "\*\.godot"/],
  ['a marker that is not a string', { ...godot, markers: ['project.godot', 7] }, { project: 1 }, /holds 7/],
  ['no marker', { ...godot, markers: [] }, { project: 1 }, /markers must be an array of 1 to 16 file names/],
  ['no project block', undefined, { project: 1 }, /stimPlugin\.project must be an object/],
  [
    'a target other than android',
    { ...godot, targets: { ios: { build: { debug: exportApk, output: 'apk' } } } },
    { project: 1 },
    /targets declares "ios"; android is the only target/,
  ],
  [
    'a build command with no {output}',
    androidTarget({ debug: ['godot', '--export-debug', 'Android', 'game.apk'] }),
    { project: 1 },
    /build\.debug names \{output\} as a whole argument 0 times/,
  ],
  [
    'a build command with two {output}',
    androidTarget({ release: [...exportApk, '{output}'] }),
    { project: 1 },
    /build\.release names \{output\} as a whole argument 2 times/,
  ],
  [
    'a placeholder Stim does not fill',
    androidTarget({ debug: ['godot', '--export-debug', '{preset}', '{output}'] }),
    { project: 1 },
    /build\.debug holds "\{preset\}"; \{root\} and \{output\} are the only placeholders/,
  ],
  [
    'a placeholder inside a longer argument',
    androidTarget({ debug: ['godot', '--path={root}', '{output}'] }),
    { project: 1 },
    /build\.debug holds "--path=\{root\}"; \{root\} and \{output\} are the only placeholders, each as a whole argument/,
  ],
  [
    'an executable at a relative path',
    androidTarget({ debug: ['tools/export.sh', '{output}'] }),
    { project: 1 },
    /build\.debug starts with "tools\/export\.sh"; the executable is an absolute path or a bare command name/,
  ],
  [
    'an executable relative to a drive',
    androidTarget({ debug: ['C:godot', '{output}'] }),
    { project: 1 },
    /build\.debug starts with "C:godot"; the executable is an absolute path or a bare command name/,
  ],
  [
    'an executable with surrounding space',
    androidTarget({ debug: [' ', '{output}'] }),
    { project: 1 },
    /build\.debug starts with " "; the executable is an absolute path or a bare command name/,
  ],
  [
    'an output that is not an APK',
    androidTarget({ output: 'aab' }),
    { project: 1 },
    /build\.output is "aab"; it must be "apk"/,
  ],
  [
    'a target field this Stim does not know',
    androidTarget({ needsBootedDevice: true }),
    { project: 1 },
    /android holds "needsBootedDevice", which this stim does not know(?!; stim engine update)/,
  ],
  [
    'a macOS target under kinds.project 1',
    macosTarget({}),
    { project: 1 },
    /targets declares "macos"; android is the only target/,
  ],
  [
    'a macOS output that is not an app bundle',
    macosTarget({ output: 'dmg' }),
    { project: 2 },
    /macos\.build\.output is "dmg"; it must be "app"/,
  ],
  [
    'a macOS executable at a relative path',
    macosTarget({ debug: ['tools/export.sh', '{output}'] }),
    { project: 2 },
    /macos\.build\.debug starts with "tools\/export\.sh"; the executable is an absolute path or a bare command name/,
  ],
  [
    'a macOS target field this Stim does not know',
    macosTarget({ sign: true }),
    { project: 2 },
    /macos holds "sign", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'a macOS resource named with a path',
    { ...godot, targets: { macos: { build: { debug: exportApp, output: 'app' }, resources: { '../x.cfg': '' } } } },
    { project: 2 },
    /macos\.resources holds "\.\.\/x\.cfg"; each key is a plain file name/,
  ],
  [
    'two macOS resources whose names differ only in case',
    {
      ...godot,
      targets: {
        macos: { build: { debug: exportApp, output: 'app' }, resources: { 'override.cfg': '', 'Override.cfg': '' } },
      },
    },
    { project: 2 },
    /macos\.resources holds "Override\.cfg" and another name that differs only in case/,
  ],
  [
    'a macOS resource that is not text',
    { ...godot, targets: { macos: { build: { debug: exportApp, output: 'app' }, resources: { 'x.cfg': 7 } } } },
    { project: 2 },
    /macos\.resources holds "x\.cfg"; each key is a plain file name and each value a string/,
  ],
  [
    'a target this Stim does not build under kinds.project 2',
    { ...godot, targets: { windows: {} } },
    { project: 2 },
    /targets declares "windows"; android, ios and macos are the targets this stim builds; stim engine update moves to a newer stim/,
  ],
  ['another integer', godot, { project: 4 }, /speaks project 4, this stim speaks 1, 2 and 3/],
  [
    'a project field this Stim does not know under kinds.project 3',
    { ...godot, sweeper: 'sweep.mjs' },
    { project: 3 },
    /stimPlugin\.project holds "sweeper", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'an Android target field this Stim does not know under kinds.project 3',
    androidTarget({ needsBootedDevice: true }),
    { project: 3 },
    /android holds "needsBootedDevice", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'an iOS target field under kinds.project 3',
    { ...godot, module: 'plugin.mjs', targets: { ios: { build: {} } } },
    { project: 3 },
    /targets\.ios holds "build", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'a build output field this Stim does not know under kinds.project 3',
    { ...godot, outputs: [{ dir: 'target', beside: ['project.godot'], cleaner: 'sweep.mjs' }] },
    { project: 3 },
    /outputs\[0\] holds "cleaner", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'a cache field this Stim does not know under kinds.project 3',
    { ...godot, caches: [{ inHome: ['.cache', 'godot'], label: 'Godot cache', note: '', path: 'x' }] },
    { project: 3 },
    /caches\[0\] holds "path", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'a headroom platform this Stim does not know under kinds.project 3',
    { ...godot, headroomGb: { macos: 2 } },
    { project: 3 },
    /headroomGb declares "macos"; ios and android are the platforms; stim engine update moves to a newer stim/,
  ],
  [
    'package dependencies under kinds.project 2',
    { ...godot, packageDependencies: ['nitro-ui-core'] },
    { project: 2 },
    /stimPlugin\.project\.packageDependencies needs "stimPlugin": \{ "kinds": \{ "project": 3 \} \}/,
  ],
  [
    'owned folders under kinds.project 2',
    { ...godot, ownedDirs: ['ios'] },
    { project: 2 },
    /stimPlugin\.project\.ownedDirs needs "stimPlugin": \{ "kinds": \{ "project": 3 \} \}/,
  ],
  [
    'a package dependency that is not an npm name',
    { ...godot, packageDependencies: ['Nitro UI'] },
    { project: 3 },
    /packageDependencies must be an array of 1 to 8 npm package names/,
  ],
  [
    'an owned folder below the project root',
    { ...godot, ownedDirs: ['ios/Pods'] },
    { project: 3 },
    /ownedDirs must be an array of 1 to 4 file names/,
  ],
  [
    'iOS launch arguments under kinds.project 2',
    { ...godot, module: 'plugin.mjs', targets: { ios: { launch: { arguments: ['-Flag'] } } } },
    { project: 2 },
    /targets\.ios\.launch needs "stimPlugin": \{ "kinds": \{ "project": 3 \} \}/,
  ],
  [
    'Android launch extras under kinds.project 1',
    { ...godot, targets: { android: { build: { debug: exportApk, output: 'apk' }, launch: { extras: { K: 'v' } } } } },
    { project: 1 },
    /targets\.android\.launch needs "stimPlugin": \{ "kinds": \{ "project": 3 \} \}/,
  ],
  [
    'an iOS launch field this Stim does not know under kinds.project 3',
    { ...godot, module: 'plugin.mjs', targets: { ios: { launch: { devServerFlags: ['{devServerUrl}'] } } } },
    { project: 3 },
    /targets\.ios\.launch holds "devServerFlags", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'devServerArguments without a devServer',
    { ...godot, module: 'plugin.mjs', targets: { ios: { launch: { devServerArguments: ['{devServerUrl}'] } } } },
    { project: 3 },
    /targets\.ios\.launch\.devServerArguments needs stimPlugin\.project\.devServer/,
  ],
  [
    'devServerExtras without a devServer',
    {
      ...godot,
      module: 'plugin.mjs',
      targets: { android: { launch: { devServerExtras: { Url: '{devServerUrl}' } } } },
    },
    { project: 3 },
    /targets\.android\.launch\.devServerExtras needs stimPlugin\.project\.devServer/,
  ],
  [
    'a devServer under kinds.project 2',
    { ...godot, devServer: { command: ['srv'], ready: { path: '/' } } },
    { project: 2 },
    /stimPlugin\.project\.devServer needs "stimPlugin": \{ "kinds": \{ "project": 3 \} \}/,
  ],
  [
    'a devServer key this Stim does not know',
    { ...godot, devServer: { command: ['srv'], ready: { path: '/' }, stop: 'SIGINT' } },
    { project: 3 },
    /devServer holds "stop", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'deviceLogErrors under kinds.project 2',
    { ...godot, deviceLogErrors: { patterns: ['Error:'] } },
    { project: 2 },
    /stimPlugin\.project\.deviceLogErrors needs "stimPlugin": \{ "kinds": \{ "project": 3 \} \}/,
  ],
  [
    'a deviceLogErrors pattern that is not a regular expression',
    { ...godot, deviceLogErrors: { patterns: ['Error: ('] } },
    { project: 3 },
    /deviceLogErrors\.patterns holds "Error: \(", which is not a regular expression/,
  ],
  [
    'more than 8 deviceLogErrors patterns',
    { ...godot, deviceLogErrors: { patterns: Array(9).fill('Error:') } },
    { project: 3 },
    /deviceLogErrors\.patterns must be an array of 1 to 8 regular expressions/,
  ],
  [
    'a deviceLogErrors level other than error or fatal',
    { ...godot, deviceLogErrors: { patterns: ['Error:'], level: 'warn' } },
    { project: 3 },
    /deviceLogErrors\.level is "warn"; it must be "error" or "fatal"/,
  ],
  [
    'a devServer without ready',
    { ...godot, devServer: { command: ['srv'] } },
    { project: 3 },
    /devServer\.ready must be an object with path/,
  ],
  [
    'a devServer ready key this Stim does not know',
    { ...godot, devServer: { command: ['srv'], ready: { path: '/', timeoutMs: 1000 } } },
    { project: 3 },
    /devServer\.ready holds "timeoutMs", which this stim does not know; stim engine update moves to a newer stim/,
  ],
  [
    'a devServer ready path that does not start with a slash',
    { ...godot, devServer: { command: ['srv'], ready: { path: 'client.js' } } },
    { project: 3 },
    /devServer\.ready\.path is "client\.js"; it starts with \//,
  ],
  [
    'a devServer command argument holding {output}',
    { ...godot, devServer: { command: ['srv', '{output}'], ready: { path: '/' } } },
    { project: 3 },
    /devServer\.command holds "\{output\}"; \{root\} and \{port\} are the only placeholders/,
  ],
  [
    'a devServer env value holding a placeholder Stim does not fill',
    { ...godot, devServer: { command: ['srv'], env: { URL: '{host}' }, ready: { path: '/' } } },
    { project: 3 },
    /devServer\.env\.URL holds \{host\}, a placeholder this stim does not fill there/,
  ],
  [
    'a devServer env name that is not a variable name',
    { ...godot, devServer: { command: ['srv'], env: { 'A-B': 'x' }, ready: { path: '/' } } },
    { project: 3 },
    /devServer\.env holds "A-B"; a variable name matches/,
  ],
  [
    'an extra in both extras and devServerExtras',
    {
      ...godot,
      module: 'plugin.mjs',
      devServer: { command: ['srv'], ready: { path: '/' } },
      targets: { android: { launch: { extras: { Url: 'x' }, devServerExtras: { Url: '{devServerUrl}' } } } },
    },
    { project: 3 },
    /names the extra "Url" in both extras and devServerExtras/,
  ],
  [
    'a placeholder in an iOS launch argument',
    { ...godot, module: 'plugin.mjs', targets: { ios: { launch: { arguments: ['-Url', 'http://{host}'] } } } },
    { project: 3 },
    /launch\.arguments\[1\] holds \{host\}, a placeholder this stim does not fill there; stim engine update/,
  ],
  [
    'more than 16 iOS launch arguments',
    { ...godot, module: 'plugin.mjs', targets: { ios: { launch: { arguments: Array(17).fill('-x') } } } },
    { project: 3 },
    /launch\.arguments must be an array of at most 16 strings/,
  ],
  [
    'an iOS launch argument with a control character',
    { ...godot, module: 'plugin.mjs', targets: { ios: { launch: { arguments: ['a\u0000b'] } } } },
    { project: 3 },
    /launch\.arguments\[0\] must be a string of at most 256 characters with no control character/,
  ],
  [
    'an Android extra whose name is not an extra name',
    {
      ...godot,
      targets: { android: { build: { debug: exportApk, output: 'apk' }, launch: { extras: { 'a b': 'v' } } } },
    },
    { project: 3 },
    /launch\.extras holds "a b"; an extra's name matches/,
  ],
  [
    'an Android extra that is not a string',
    { ...godot, targets: { android: { build: { debug: exportApk, output: 'apk' }, launch: { extras: { K: 1 } } } } },
    { project: 3 },
    /launch\.extras\.K must be a string of at most 256 characters/,
  ],
  [
    'an iOS target with no module',
    { ...godot, targets: { ios: {} } },
    { project: 2 },
    /module is missing; stimPlugin\.project\.targets\.ios is built by the module it names/,
  ],
  [
    'an Android target with no build under kinds.project 2',
    { ...godot, module: 'plugin.mjs', targets: { android: {} } },
    { project: 2 },
    /targets\.android must be an object with a build object$/,
  ],
  [
    'an Android target the module builds, with no module',
    { ...godot, targets: { android: {} } },
    { project: 3 },
    /module is missing; stimPlugin\.project\.targets\.android without build is built by the module it names/,
  ],
  [
    'a module with no iOS target whose path climbs out of the plugin directory',
    { ...godot, module: '../plugin.mjs' },
    { project: 2 },
    /module is "\.\.\/plugin\.mjs"; it must be a relative path inside the plugin directory/,
  ],
  [
    'a module path that climbs out of the plugin directory',
    { ...godot, module: '../plugin.mjs', targets: { ios: {} } },
    { project: 2 },
    /module is "\.\.\/plugin\.mjs"; it must be a relative path inside the plugin directory/,
  ],
  [
    'an absolute module path',
    { ...godot, module: '/tmp/plugin.mjs', targets: { ios: {} } },
    { project: 2 },
    /module is "\/tmp\/plugin\.mjs"; it must be a relative path/,
  ],
  [
    'an iOS target with fields',
    { ...godot, module: 'plugin.mjs', targets: { ios: { build: {} } } },
    { project: 2 },
    /targets\.ios must be an empty object/,
  ],
  [
    'build outputs under kinds.project 1',
    { ...godot, outputs: [{ dir: 'target', beside: ['project.godot'] }] },
    { project: 1 },
    /stimPlugin\.project\.outputs needs "stimPlugin": \{ "kinds": \{ "project": 2 \} \}/,
  ],
  [
    'a build output with an empty beside list',
    { ...godot, outputs: [{ dir: 'target', beside: [] }] },
    { project: 2 },
    /outputs\[0\]\.beside must be an array of 1 to 16 file names/,
  ],
  [
    'a build output below the project root',
    { ...godot, outputs: [{ dir: 'build/out', beside: ['project.godot'] }] },
    { project: 2 },
    /outputs\[0\]\.dir must be the name of a folder directly in the project root/,
  ],
  [
    'a build output field this Stim does not know',
    { ...godot, outputs: [{ dir: 'target', beside: ['project.godot'], cleaner: 'sweep.mjs' }] },
    { project: 2 },
    /outputs\[0\] holds "cleaner", which this stim does not know(?!; stim engine update)/,
  ],
  [
    'a cache outside the home folder',
    { ...godot, caches: [{ inHome: ['..', 'etc'], label: 'Godot cache', note: '' }] },
    { project: 2 },
    /caches\[0\]\.inHome must be an array of 1 to 8 file names/,
  ],
  [
    'a headroom for a platform plugins do not build',
    { ...godot, headroomGb: { macos: 3 } },
    { project: 2 },
    /headroomGb declares "macos"; ios and android are the platforms/,
  ],
  [
    'a headroom of no GB',
    { ...godot, headroomGb: { android: 0 } },
    { project: 2 },
    /headroomGb\.android must be a number of GB above 0 and at most 1024/,
  ],
  ['another kind only', godot, { transport: 1 }, /is not a project plugin/],
])('a project plugin that declares %s is skipped, with the reason', (_, project, kinds, reason) => {
  for (const marker of ['project.godot', 'export_presets.cfg', 'addons/plugin.cfg']) write(join(dir, marker));
  setPlugins(projectPlugin('stim-plugin-godot', project, kinds));
  expect(projectRegistry.findProjectRoot(dir)).toBeNull();
  expect(configuredProjectPlugins()).toEqual([
    expect.objectContaining({ project: null, problem: expect.stringMatching(reason) }),
  ]);
});

test('kinds.project 2 ignores a project field it does not know, which kinds.project 3 refuses', () => {
  for (const marker of godot.markers) write(join(dir, marker));
  for (const [project, accepted] of [
    [2, true],
    [3, false],
  ] as const) {
    setPlugins(projectPlugin('stim-plugin-godot', { ...godot, sweeper: 'sweep.mjs' }, { project }));
    expect(projectRegistry.findProjectRoot(dir)).toBe(accepted ? dir : null);
  }
});

test('kinds.project 3 reads iOS launch arguments and Android launch extras as written', () => {
  for (const marker of godot.markers) write(join(dir, marker));
  const launch = {
    ios: { launch: { arguments: ['-DevServerURL', 'http://localhost:8081', ''] } },
    android: {
      build: { debug: exportApk, output: 'apk' },
      launch: { extras: { 'app.devServerUrl': "it's http://localhost:8081" } },
    },
  };
  setPlugins(projectPlugin('stim-plugin-godot', { ...godot, module: 'plugin.mjs', targets: launch }, { project: 3 }));
  expect(configuredProjectPlugins()).toEqual([
    expect.objectContaining({
      problem: null,
      project: expect.objectContaining({ targets: expect.objectContaining(launch) }),
    }),
  ]);
});

test('packageDependencies makes a folder a project only when its package.json declares one of them', () => {
  const app = join(dir, 'app');
  write(join(app, 'app.json'), '{}');
  const nitro = { id: 'nitro-ui', name: 'NitroUI', markers: ['app.json'], packageDependencies: ['nitro-ui-core'] };
  setPlugins(projectPlugin('stim-plugin-nitro-ui', nitro, { project: 3 }));
  expect(projectPluginAt(app)).toBeNull();
  for (const [manifest, matches] of [
    ['{', false],
    [JSON.stringify({ dependencies: { 'nitro-ui': '1.0.0' } }), false],
    [JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }), true],
    [JSON.stringify({ devDependencies: { 'nitro-ui-core': '1.0.0' } }), true],
    [JSON.stringify({ peerDependencies: { 'nitro-ui-core': '1.0.0' } }), true],
  ] as const) {
    write(join(app, 'package.json'), manifest);
    expect(projectPluginAt(app)?.name ?? null).toBe(matches ? 'NitroUI' : null);
  }
});

test('a NitroUI app whose plugin is not installed refuses with its stim plugin add command, and an app.json alone does not', () => {
  const app = join(dir, 'app');
  write(join(app, 'app.json'), '{}');
  write(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }));
  const off = {
    kind: 'not-an-app',
    message: `${app} is a NitroUI project, which the plugin @stim-cli/plugin-nitro-ui serves, and that plugin is not installed.`,
    remedy: 'Install it with stim plugin add @stim-cli/plugin-nitro-ui, then run this again.',
  };
  for (const operation of ['ios', 'android', 'dev-server'] as const)
    expect(projectRegistry.projectProblem(app, operation)).toEqual(off);

  write(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui': '1.0.0' } }));
  expect(projectRegistry.projectProblem(app, 'ios')?.message).not.toContain('NitroUI');
});

test('the ios/ and android/ projects of a NitroUI app refuse as its root does until a plugin serves it', () => {
  const app = join(dir, 'app');
  write(join(app, 'app.json'), '{}');
  write(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }));
  write(join(app, '.git'));
  mkdirSync(join(app, 'ios'));
  writeNativeXcodeProject(join(app, 'ios'), 'NitroUI');
  for (const name of ['settings.gradle.kts', 'gradlew']) write(join(app, 'android', name));
  const off = projectRegistry.projectProblem(app, 'ios');
  expect(off?.remedy).toBe('Install it with stim plugin add @stim-cli/plugin-nitro-ui, then run this again.');
  for (const [folder, operation] of [
    ['ios', 'ios'],
    ['ios', 'dev-server'],
    ['android', 'android'],
  ] as const)
    expect(projectRegistry.projectProblem(join(app, folder), operation)).toEqual(off);
  const resolved = { context: { projectPath: join(app, 'android'), gitCommonDir: null, repoRoot: null }, settings: {} };
  expect(projectRegistry.detectProject(join(app, 'android'), resolved).platforms).toEqual([]);
  expect(projectRegistry.keepsWorkspace(join(app, 'ios'))).toBe(true);
  write(join(app, 'ios', 'Vendor', '.git'));
  writeNativeXcodeProject(join(app, 'ios', 'Vendor'), 'Vendor');
  expect(projectRegistry.projectProblem(join(app, 'ios', 'Vendor'), 'ios')).toEqual(off);
  renameSync(join(app, 'android'), join(app, 'native-android'));
  symlinkSync(join(app, 'native-android'), join(app, 'android'), 'junction');
  expect(projectRegistry.projectProblem(join(app, 'android'), 'android')).toEqual(off);

  const nitro = { id: 'nitro-ui', name: 'NitroUI', markers: ['app.json'], packageDependencies: ['nitro-ui-core'] };
  setPlugins(projectPlugin('stim-plugin-nitro-ui', nitro, { project: 3 }));
  expect(projectRegistry.projectProblem(join(app, 'android'), 'android')).toBeNull();
  setPlugins();
  write(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui': '1.0.0' } }));
  expect(projectRegistry.projectProblem(join(app, 'android'), 'android')).toBeNull();
});

test('an ios/ of a NitroUI app without a runnable target keeps its problem from before for stim ios while the plugin is off', () => {
  const app = join(dir, 'app');
  write(join(app, 'app.json'), '{}');
  write(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }));
  mkdirSync(join(app, 'ios'));
  writeNativeXcodeProject(join(app, 'ios'), 'NitroUI', 'iphoneos', 'framework');
  expect(projectRegistry.projectProblem(join(app, 'ios'), 'ios')?.remedy).not.toContain('stim plugin add');
  expect(projectRegistry.keepsWorkspace(join(app, 'ios'))).toBe(false);
});

test('an iOS export or Gradle project inside a Godot project stays a native project while the plugin is off', () => {
  const game = join(dir, 'game');
  write(join(game, 'project.godot'));
  write(join(game, '.git'));
  mkdirSync(join(game, 'export', 'ios'), { recursive: true });
  writeNativeXcodeProject(join(game, 'export', 'ios'), 'Game');
  for (const name of ['settings.gradle', 'gradlew']) write(join(game, 'android', 'build', name));
  expect(projectRegistry.projectProblem(game, 'ios')?.remedy).toBe(
    'Install it with stim plugin add @stim-cli/plugin-godot, then run this again.',
  );
  expect(projectRegistry.projectProblem(join(game, 'export', 'ios'), 'ios')).toBeNull();
  expect(projectRegistry.projectProblem(join(game, 'android', 'build'), 'android')).toBeNull();
  const resolved = {
    context: { projectPath: join(game, 'export', 'ios'), gitCommonDir: null, repoRoot: null },
    settings: {},
  };
  expect(projectRegistry.detectProject(join(game, 'export', 'ios'), resolved).platforms).toEqual(['ios']);
});

test.each([
  ['packages/plugin-nitro-ui, which owns', true],
  ['a plugin that does not own', false],
] as const)('%s ios/ and android/, decides the root found from them and from a folder inside', (_, owns) => {
  const app = join(dir, 'app');
  write(join(app, 'app.json'), '{}');
  write(join(app, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }));
  write(join(app, 'ios', 'App.xcodeproj', 'project.pbxproj'));
  for (const name of ['settings.gradle.kts', 'gradlew']) write(join(app, 'android', name));
  write(join(app, 'android', 'package.json'), JSON.stringify({ name: 'gradle-tools' }));
  write(join(app, 'ios', 'Tools', 'Package.swift'));
  const nitro = { id: 'nitro-ui', name: 'NitroUI', markers: ['app.json'], packageDependencies: ['nitro-ui-core'] };
  setPlugins(owns ? NITRO_UI_DIR : projectPlugin('stim-plugin-nitro-ui', nitro, { project: 3 }));
  expect(configuredProjectPlugins()).toEqual([expect.objectContaining({ problem: null })]);
  expect(projectRegistry.pluginDevServer(app)?.devServer ?? null).toEqual(
    owns
      ? {
          command: ['bun', 'node_modules/nitro-ui-cli/src/bin.js', 'start'],
          env: { NITRO_DEV_SERVER_URL: 'http://localhost:{port}' },
          ready: { path: '/client.js' },
        }
      : null,
  );
  for (const [folder, operation] of [
    ['ios', 'ios'],
    ['android', 'android'],
    [join('ios', 'Tools'), 'macos'],
  ] as const) {
    const at = join(app, folder);
    expect(projectRegistry.findProjectRoot(at)).toBe(owns ? app : at);
    expect(
      projectRegistry.projectProblem(at, operation)?.message.includes(`belongs to the project at ${app}`) ?? false,
    ).toBe(owns);
  }
  expect(projectRegistry.projectProblem(app, 'ios')?.message ?? null).toBe(
    owns
      ? null
      : `The plugin stim-plugin-nitro-ui recognises ${app} as a NitroUI project and adds no build or run for it.`,
  );
  expect(projectRegistry.projectProblem(app, 'android')?.message ?? null).toBe(
    owns
      ? null
      : `The plugin stim-plugin-nitro-ui recognises ${app} as a NitroUI project and adds no build or run for it.`,
  );
});

test('a package.json edit is read without a settings change, and a second plugin cannot take an accepted id', () => {
  write(join(dir, 'project.godot'));
  write(join(dir, 'export_presets.cfg'));
  const first = join(home, 'first');
  write(join(first, 'package.json'), '{ "name": "first", "stimPlugin": ');
  const second = projectPlugin('second', { ...godot, name: 'Second' });
  setPlugins(first, second);
  expect(configuredProjectPlugins()[0]?.problem).toMatch(/package\.json is not valid JSON/);
  expect(projectRegistry.projectProblem(dir, 'ios')?.message).toContain('as a Second project');

  projectPlugin('first', godot);
  expect(projectRegistry.projectProblem(dir, 'ios')?.message).toContain('as a Godot project');
  expect(configuredProjectPlugins()[1]).toMatchObject({
    project: null,
    problem: `stimPlugin.project.id "godot" is the id of the plugin at ${first}`,
  });
});

test('an installed plugin is active only when named, by short or package name, and holds its id against a later directory', () => {
  const game = join(dir, 'game');
  write(join(game, 'project.godot'));
  const clone = projectPlugin('stim-plugin-godot', { ...androidTarget({}), markers: ['project.godot'] });
  const installed = installKnownPlugin('godot', home);
  expect(projectRegistry.findProjectRoot(game)).toBeNull();

  for (const name of ['godot', '@stim-cli/plugin-godot']) {
    setPlugins(name);
    expect(projectRegistry.selectAndroid(game)).toMatchObject({ id: 'plugin-project' });
    expect(projectRegistry.projectProblem(game, 'ios')?.message).toBe(
      `The plugin @stim-cli/plugin-godot builds the Godot project at ${game} for Android and macOS only.`,
    );
  }

  setPlugins('godot', '@stim-cli/plugin-godot', 'godt', '@stim-cli/plugin-godt', clone);
  expect(configuredProjectPlugins()).toEqual([
    expect.objectContaining({ reference: 'godot', problem: null, project: expect.objectContaining({ id: 'godot' }) }),
    expect.objectContaining({
      reference: '@stim-cli/plugin-godot',
      project: null,
      problem: 'The earlier entry godot already turns on the plugin @stim-cli/plugin-godot',
    }),
    expect.objectContaining({
      reference: 'godt',
      project: null,
      problem:
        'godt names no installed plugin and no plugin Stim knows; install the plugin with stim plugin add and its full npm package name',
    }),
    expect.objectContaining({
      reference: '@stim-cli/plugin-godt',
      project: null,
      problem: '@stim-cli/plugin-godt is not installed; install it with stim plugin add @stim-cli/plugin-godt',
    }),
    expect.objectContaining({
      reference: clone,
      project: null,
      problem: `stimPlugin.project.id "godot" is the id of the plugin ${installed}`,
    }),
  ]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a plugins entry Stim cannot read is skipped with its reason, and detection goes on',
  () => {
    packageAt(dir);
    write(join(dir, 'project.godot'));
    const locked = projectPlugin('locked', godot);
    const open = projectPlugin('open', { ...godot, id: 'open', name: 'Open', markers: ['project.godot'] });
    setPlugins(locked, open);
    chmodSync(locked, 0o000);
    try {
      expect(projectRegistry.selectIos(dir)).toMatchObject({ id: 'react-native' });
      expect(projectRegistry.projectProblem(dir, 'macos')?.message).toContain('as a Open project');
      expect(configuredProjectPlugins()).toEqual([
        expect.objectContaining({
          project: null,
          problem: expect.stringMatching(/has no readable package\.json: EACCES/),
        }),
        expect.objectContaining({ problem: null }),
      ]);
    } finally {
      chmodSync(locked, 0o755);
    }
    expect(configuredProjectPlugins()[0]).toMatchObject({ problem: null, project: { id: 'godot' } });
  },
);
