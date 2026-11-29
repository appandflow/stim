import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { projectRegistry } from '../integrations/projects.ts';

let dir: string;
let home: string;

const MARKER = 'stim-sentinel.marker';
const IOS = `{
  cacheIneligible: 'the fixture builds with its own script',
  configurationProblem: (scheme) => (scheme === undefined ? null : { message: 'no schemes', remedy: 'Drop --scheme.' }),
  bundleId: () => BUNDLE_ID,
  simulator: () => null,
  incremental: () => undefined,
  build: ({ root, simulator, env }) => ({ argv: [root + '/build.sh', simulator ?? 'none'], env }),
  result: ({ lines }) => ({ app: lines.at(-1) ?? null, diagnostics: [] }),
  doctor: () => [{ level: 'note', title: 'Fixture app', detail: 'built by build.sh', fix: null }],
}`;

function write(path: string, text = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function plugin(name: string, source: string, project: Record<string, unknown> = {}): string {
  const at = join(home, name);
  write(
    join(at, 'package.json'),
    JSON.stringify({
      name,
      version: '1.2.3',
      stimPlugin: {
        kinds: { project: 2 },
        project: {
          id: name,
          name: 'Fixture',
          markers: [MARKER],
          module: 'plugin.mjs',
          targets: { ios: {} },
          ...project,
        },
      },
    }),
  );
  write(join(at, 'plugin.mjs'), source);
  return at;
}

function setPlugins(...plugins: string[]) {
  write(join(home, 'config.json'), JSON.stringify({ plugins }));
}

function root(name: string, files: Record<string, string>): string {
  const at = join(dir, name);
  for (const [file, text] of Object.entries(files)) write(join(at, file), text);
  return at;
}

const resolved = (at: string) => ({
  context: { projectPath: at, gitCommonDir: null, repoRoot: null },
  settings: {},
});

async function refusal(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (failure: unknown) => failure,
  );
  if (!(error instanceof Error)) throw new Error('expected the load to refuse');
  return error;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-ios-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-home-')));
  process.env.STIM_HOME = home;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

/** Calls every registry method at `at`, every load it hands out, and doctor unscoped and for each platform. */
async function touchEverything(at: string): Promise<void> {
  projectRegistry.findProjectRoot(at);
  projectRegistry.isMobileProject(at);
  projectRegistry.keepsWorkspace(at);
  projectRegistry.detectProject(at, { ...resolved(at), settings: { web: { url: 'http://localhost:8000' } } });
  for (const operation of ['ios', 'android', 'macos', 'dev-server', 'web'] as const)
    projectRegistry.projectProblem(at, operation);
  const ios = projectRegistry.selectIos(at);
  const android = projectRegistry.selectAndroid(at);
  const macos = projectRegistry.selectMacos(at);
  const web = projectRegistry.selectWeb(at);
  const loads = [
    'load' in ios ? () => ios.load({}) : null,
    'load' in android ? () => android.load(resolved(at)) : null,
    'load' in macos ? () => macos.load() : null,
    'load' in web ? () => web.load() : null,
    () => projectRegistry.selectDoctor(at).load(),
    () => projectRegistry.selectDoctor(at, 'ios').load(),
    () => projectRegistry.selectDoctor(at, 'android').load(),
  ];
  for (const load of loads) await load?.().catch(() => undefined);
}

const sentinelSource = (sentinel: string) =>
  `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'imported');\nthrow new Error('the sentinel module ran');\n`;

test('no module is imported in a root of another project type, by any registry method or load it hands out', async () => {
  const sentinel = join(home, 'imported');
  setPlugins(plugin('sentinel', sentinelSource(sentinel)));
  const rn = JSON.stringify({ dependencies: { 'react-native': '0.81.0' } });
  const expo = { 'package.json': JSON.stringify({ dependencies: { expo: '57.0.0' } }), 'app.json': '{}' };
  const nativeAndroid = { 'settings.gradle.kts': '', gradlew: '' };
  const exact = { 'exact.mjs': '', 'app.json': JSON.stringify({ app: { id: 'com.example.exact' } }) };
  const roots = [
    root('react-native', { 'package.json': rn }),
    root('react-native-with-marker', { 'package.json': rn, [MARKER]: '' }),
    root('expo', expo),
    root('expo-with-marker', { ...expo, [MARKER]: '' }),
    root('native-android', nativeAndroid),
    root('native-android-with-marker', { ...nativeAndroid, [MARKER]: '' }),
    root('swift', { 'Package.swift': '' }),
    root('swift-with-marker', { 'Package.swift': '', [MARKER]: '' }),
    root('exact', exact),
    root('exact-with-marker', { ...exact, [MARKER]: '' }),
    root('web', { 'index.html': '' }),
  ];
  for (const at of roots) {
    await touchEverything(at);
    expect(existsSync(sentinel) ? at : null).toBeNull();
  }

  const android = projectRegistry.selectIos(join(dir, 'native-android-with-marker'));
  if (!('load' in android)) throw new Error(android.problem.message);
  expect(await refusal(android.load({}))).toMatchObject({
    code: 'STIM_NO_PROJECT',
    message: expect.stringContaining('Stim also recognises this folder as a native Android project'),
  });
  expect(existsSync(sentinel)).toBe(false);

  const own = root('fixture', { [MARKER]: '' });
  expect(projectRegistry.selectIos(own)).toMatchObject({
    id: 'plugin-project',
  });
  const selected = projectRegistry.selectIos(own);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  expect(await refusal(selected.load({}))).toMatchObject({
    code: 'STIM_NO_PROJECT',
    message: `The plugin sentinel cannot serve the Fixture project at ${own}: the sentinel module ran.`,
    remedy: expect.stringContaining(`stim plugin test ${join(home, 'sentinel')}`),
  });
  expect(existsSync(sentinel)).toBe(true);
  const [doctor] = await projectRegistry.selectDoctor(own).load();
  const context = { root: own, options: {}, settings: {}, optimizations: null, platforms: [], repoRoot: null };
  expect(await doctor?.inspect(context)).toEqual([
    expect.objectContaining({
      level: 'cost',
      title: 'The plugin sentinel cannot load',
    }),
  ]);
});

test('a plugin with an Android and an iOS target imports no module for an Android doctor or where a bundled app won iOS', async () => {
  const sentinel = join(home, 'imported');
  const exportApk = ['godot', '--path', '{root}', '--export-debug', 'Android', '{output}'];
  setPlugins(
    plugin('sentinel', sentinelSource(sentinel), {
      targets: { ios: {}, android: { build: { debug: exportApk, output: 'apk' } } },
    }),
  );
  const own = root('fixture', { [MARKER]: '' });
  await projectRegistry.selectDoctor(own, 'android').load();
  const android = projectRegistry.selectAndroid(own);
  if ('load' in android) await android.load(resolved(own));
  expect(existsSync(sentinel)).toBe(false);

  const exact = root('exact', {
    'exact.mjs': '',
    'app.json': JSON.stringify({ app: { id: 'com.example.exact' } }),
    [MARKER]: '',
  });
  expect(projectRegistry.selectAndroid(exact)).toMatchObject({ id: 'plugin-project' });
  await projectRegistry.selectDoctor(exact).load();
  expect(existsSync(sentinel)).toBe(false);

  await projectRegistry.selectDoctor(own).load();
  expect(existsSync(sentinel)).toBe(true);
});

test.skipIf(process.platform === 'win32')(
  'a loaded module serves the iOS project: the host runs its program in the root, and Stim runs the build it returns',
  async () => {
    setPlugins(
      plugin(
        'fixture',
        `export async function createProjectPlugin(host) {
  const { code, stdout, stderr } = await host.exec('/bin/sh', ['-c', 'pwd; echo id >&2; exit 3'], { timeoutMs: 10_000 });
  const BUNDLE_ID = stdout.trim() === host.root && stderr === 'id\\n' && code === 3 ? 'dev.stim.fixture' : 'wrong';
  return { ios: ${IOS} };
}\n`,
      ),
    );
    const own = root('fixture', { [MARKER]: '' });
    expect(projectRegistry.detectProject(own, resolved(own))).toEqual({
      platforms: ['ios'],
      devServer: false,
    });
    expect(projectRegistry.projectProblem(own, 'android')?.message).toBe(
      `The plugin fixture builds the Fixture project at ${own} for iOS only.`,
    );
    const selected = projectRegistry.selectIos(own);
    if (!('load' in selected)) throw new Error(selected.problem.message);
    const project = await selected.load({});
    expect(project.bundleId()).toBe('dev.stim.fixture');
    expect(project.schemeProblem('App', null)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: 'no schemes',
    });
  },
);

test.each([
  [
    'a module file that is missing',
    (at: string) => rmSync(join(at, 'plugin.mjs')),
    /its module plugin\.mjs cannot be read: ENOENT/,
  ],
  [
    'a module with no factory',
    (at: string) => write(join(at, 'plugin.mjs'), 'export const ios = {};\n'),
    /the module does not export createProjectPlugin\(\)/,
  ],
  [
    'a factory that throws',
    (at: string) =>
      write(join(at, 'plugin.mjs'), "export function createProjectPlugin() { throw new Error('no SDK'); }\n"),
    /createProjectPlugin\(\) failed: no SDK/,
  ],
  [
    'a factory that returns no ios object',
    (at: string) => write(join(at, 'plugin.mjs'), 'export const createProjectPlugin = () => ({});\n'),
    /createProjectPlugin\(\) returned no ios object/,
  ],
  [
    'an ios object without a member',
    (at: string) =>
      write(
        join(at, 'plugin.mjs'),
        `const BUNDLE_ID = 'x';\nexport const createProjectPlugin = () => ({ ios: { ...${IOS}, result: undefined } });\n`,
      ),
    /its ios object has no result\(\) function/,
  ],
  [
    'a member that returns the wrong shape',
    (at: string) =>
      write(
        join(at, 'plugin.mjs'),
        `const BUNDLE_ID = 42;\nexport const createProjectPlugin = () => ({ ios: ${IOS} });\n`,
      ),
    /its ios\.bundleId\(\) returned 42, which is not what it declares/,
  ],
])('%s refuses the operation, naming the plugin and the reason', async (_, change, reason) => {
  const at = plugin('fixture', '');
  change(at);
  setPlugins(at);
  const own = root('fixture', { [MARKER]: '' });
  const selected = projectRegistry.selectIos(own);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  const failure = await refusal(selected.load({}).then((project) => project.bundleId()));
  expect(failure).toMatchObject({ code: 'STIM_NO_PROJECT' });
  expect(failure.message.startsWith(`The plugin fixture cannot serve the Fixture project at ${own}: `)).toBe(true);
  expect(failure.message).toMatch(reason);
});

test.skipIf(process.platform === 'win32')('a module linked out of the plugin directory is refused', async () => {
  const at = plugin('fixture', '');
  write(join(dir, 'outside.mjs'), 'export const createProjectPlugin = () => ({});\n');
  rmSync(join(at, 'plugin.mjs'));
  symlinkSync(join(dir, 'outside.mjs'), join(at, 'plugin.mjs'));
  setPlugins(at);
  const selected = projectRegistry.selectIos(root('fixture', { [MARKER]: '' }));
  if (!('load' in selected)) throw new Error(selected.problem.message);
  expect((await refusal(selected.load({}))).message).toMatch(
    /its module plugin\.mjs resolves to .*outside\.mjs, outside the plugin directory/,
  );
});

test('a build program that is not an absolute path refuses the build', async () => {
  setPlugins(
    plugin(
      'fixture',
      `const BUNDLE_ID = 'x';\nconst ios = ${IOS};\nexport const createProjectPlugin = () => ({ ios: { ...ios, build: () => ({ argv: ['build.sh'], env: {} }) } });\n`,
    ),
  );
  const own = root('fixture', { [MARKER]: '' });
  const { pluginProjectAt } = await import('../integrations/plugin-projects.ts');
  const { bundledProjectIds } = await import('../integrations/projects.ts');
  const { loadPluginIos } = await import('../integrations/plugin-module.ts');
  const match = pluginProjectAt(own, bundledProjectIds());
  if (!match) throw new Error('the fixture plugin does not match its root');
  const { ios } = await loadPluginIos(match, own);
  expect(() => ios.build({ root: own, configuration: null, simulator: null, env: {} })).toThrow(
    /its ios\.build\(\) returned the program "build\.sh", not an absolute path/,
  );
});

test('a shipped plugin whose package name is not the one its entry names is refused before its module is imported', async () => {
  const { loadPluginIos } = await import('../integrations/plugin-module.ts');
  const sentinel = join(home, 'imported');
  const at = plugin(
    'fixture',
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, '');\n`,
  );
  const project = {
    id: 'fixture',
    name: 'Fixture',
    markers: [MARKER],
    module: 'plugin.mjs',
    targets: { ios: {} },
  };
  const failure = await refusal(
    loadPluginIos(
      {
        reference: 'fixture',
        dir: at,
        package: '@stim-cli/plugin-other',
        kinds: {},
        project,
        problem: null,
      },
      dir,
    ),
  );
  expect(failure.message).toContain('its package.json is named @stim-cli/plugin-other, not @stim-cli/plugin-fixture');
  expect(existsSync(sentinel)).toBe(false);
});

test('a process that imported a module refuses the plugin once its directory changes, even through another entry', async () => {
  const entry = (name: string) =>
    `import { value } from './lib/helper.mjs';\nconst BUNDLE_ID = '${name}-' + value;\nexport const createProjectPlugin = () => ({ ios: ${IOS} });\n`;
  const at = plugin('fixture', entry('a'));
  write(join(at, 'lib', 'helper.mjs'), "export const value = 'one';\n");
  setPlugins(at);
  const own = root('fixture', { [MARKER]: '' });
  const load = () => {
    const selected = projectRegistry.selectIos(own);
    if (!('load' in selected)) throw new Error(selected.problem.message);
    return selected.load({});
  };
  expect((await load()).bundleId()).toBe('a-one');
  expect((await load()).bundleId()).toBe('a-one');
  write(join(at, 'b.mjs'), entry('b'));
  write(join(at, 'lib', 'helper.mjs'), "export const value = 'two';\n");
  utimesSync(join(at, 'lib', 'helper.mjs'), new Date(), new Date(Date.now() + 5000));
  const manifest = JSON.parse(readFileSync(join(at, 'package.json'), 'utf8'));
  manifest.stimPlugin.project.module = 'b.mjs';
  write(join(at, 'package.json'), JSON.stringify(manifest));
  expect(await refusal(load())).toMatchObject({
    message: expect.stringContaining('its files changed after this process imported its module'),
    remedy: expect.stringContaining('Run the command from a terminal'),
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a plugin directory Stim cannot read refuses the operation, naming the plugin',
  async () => {
    const at = plugin(
      'fixture',
      `const BUNDLE_ID = 'x';\nexport const createProjectPlugin = () => ({ ios: ${IOS} });\n`,
    );
    write(join(at, 'locked', 'a.mjs'));
    chmodSync(join(at, 'locked'), 0o000);
    setPlugins(at);
    try {
      const selected = projectRegistry.selectIos(root('fixture', { [MARKER]: '' }));
      if (!('load' in selected)) throw new Error(selected.problem.message);
      expect(await refusal(selected.load({}))).toMatchObject({
        code: 'STIM_NO_PROJECT',
        message: expect.stringMatching(/^The plugin fixture cannot serve .*its directory cannot be read: EACCES/),
      });
    } finally {
      chmodSync(join(at, 'locked'), 0o755);
    }
  },
);

test.each([
  [
    'an async member, whose promise later rejects',
    `const BUNDLE_ID = 'x';\nconst ios = ${IOS};\nexport const createProjectPlugin = () => ({ ios: { ...ios, bundleId: async () => { throw new Error('late'); } } });\n`,
    /its ios\.bundleId\(\) returned a promise/,
  ],
  [
    'an ios object whose getter throws',
    `export const createProjectPlugin = () => ({ get ios() { throw new Error('no ios today'); } });\n`,
    /its ios object cannot be read: no ios today/,
  ],
  [
    'a host.exec call without a numeric timeout',
    `export async function createProjectPlugin(host) { await host.exec('/bin/echo', [], { timeoutMs: 'unbounded' }); }\n`,
    /createProjectPlugin\(\) failed: host\.exec needs timeoutMs, a positive number of milliseconds/,
  ],
])('%s refuses with the plugin named, and the process keeps running', async (_, source, reason) => {
  setPlugins(plugin('fixture', source));
  const selected = projectRegistry.selectIos(root('fixture', { [MARKER]: '' }));
  if (!('load' in selected)) throw new Error(selected.problem.message);
  const failure = await refusal(selected.load({}).then((project) => project.bundleId()));
  expect(failure).toMatchObject({ code: 'STIM_NO_PROJECT' });
  expect(failure.message).toMatch(/^The plugin fixture cannot serve the Fixture project/);
  expect(failure.message).toMatch(reason);
  await new Promise((resolve) => setImmediate(resolve));
});
