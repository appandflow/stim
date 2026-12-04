import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginInstallFolder, settingValueError } from '@stim-cli/core/state';
import { removeTree } from '../engine-store/tree.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { readProjectPlugins } from '../integrations/plugin-projects.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { pluginRefFindings } from '../plugin-refs.ts';
import { processContext } from '../cli-operation.ts';
import { addPlugin, removePlugin, snapshotPluginInstall, updatePlugins } from '../plugin-store.ts';
import { readSettingsContext } from '../workspace/settings-payload.ts';
import { installPlugin } from './_plugin-fixture.ts';

interface Published {
  latest: string;
  versions: Record<string, Record<string, unknown>>;
}

let base: string;
let home: string;
let published: Record<string, Published>;
let calls: string[][];
let manifestPatch: Record<string, unknown>;

const manifest = (name: string, version: string, project = 1, id = 'acme') => ({
  name,
  version,
  stimPlugin: { kinds: { project }, project: { id, name: 'Acme', markers: ['acme.cfg'] } },
});

function publish(name: string, ...versions: Array<[string, number?]>): void {
  published[name] = {
    latest: versions.at(-1)?.[0] ?? '',
    versions: Object.fromEntries(
      versions.map(([version, kind]) => [version, manifest(name, version, kind, name.split('/').at(-1))]),
    ),
  };
}

function fakeNpm(args: string[], cwd = ''): string {
  calls.push(args);
  const [command, target = ''] = args;
  if (command === 'view') return `${published[target.slice(0, target.lastIndexOf('@'))]?.latest}\n`;
  const spec = args.at(-1) ?? '';
  const at = spec.lastIndexOf('@');
  const pkg = spec.slice(0, at);
  const entry = published[pkg];
  const version = spec.slice(at + 1) === 'latest' ? entry?.latest : spec.slice(at + 1);
  if (!version || !entry?.versions[version])
    throw Object.assign(new Error('npm failed'), { stderr: `npm error 404 ${spec}`, stdout: '' });
  const dir = join(cwd, 'node_modules', ...pkg.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...entry.versions[version], ...manifestPatch }));
  writeFileSync(
    join(cwd, 'package-lock.json'),
    JSON.stringify({
      packages: {
        '': { dependencies: { [pkg]: version } },
        [`node_modules/${pkg}`]: { version, integrity: `sha512-${pkg}@${version}` },
      },
    }),
  );
  return '';
}

function config(): unknown {
  return JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).plugins;
}

function setPlugins(plugins: unknown[]): void {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ projects: {}, repos: {}, plugins }));
}

const installDir = (pkg: string, version: string) => join(home, 'plugins', pluginInstallFolder(pkg, version));
const log = () => {};
const storeOptions = () => ({ env: process.env, log });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'stim-plugin-store-'));
  home = join(base, 'home');
  mkdirSync(home);
  vi.stubEnv('STIM_HOME', home);
  published = {};
  calls = [];
  manifestPatch = {};
  setExecutor({
    runFileAsync: async (_file: string, args: string[], opts: { cwd?: string }) => fakeNpm(args, opts.cwd),
  });
});

afterEach(() => {
  resetExecutor();
  vi.unstubAllEnvs();
  if (existsSync(join(home, 'plugins'))) removeTree(join(home, 'plugins'));
  rmSync(base, { recursive: true, force: true });
});

test('add refuses a short name and names the full package, before running npm', async () => {
  await expect(addPlugin('godot', storeOptions())).rejects.toMatchObject({
    code: 'STIM_BAD_ARG',
    remedy: 'Run stim plugin add @stim-cli/plugin-godot.',
  });
  await expect(addPlugin('@acme/plugin@^1.0.0', storeOptions())).rejects.toMatchObject({ code: 'STIM_BAD_ARG' });
  expect(calls).toEqual([]);
});

test('add runs one npm install with scripts off, seals the folder and rewrites an alias entry in place', async () => {
  publish('@acme/stim-plugin', ['1.2.0']);
  setPlugins(['/opt/other-plugin', '@acme/stim-plugin', 'later']);

  const result = await addPlugin('@acme/stim-plugin', storeOptions());

  expect(result).toMatchObject({ package: '@acme/stim-plugin', version: '1.2.0', previous: null });
  expect(config()).toEqual(['/opt/other-plugin', '@acme/stim-plugin@1.2.0', 'later']);
  expect(calls).toEqual([
    [
      'install',
      '--ignore-scripts',
      '--omit=dev',
      '--save=true',
      '--save-exact',
      '--global=false',
      '--location=project',
      '--package-lock=true',
      '@acme/stim-plugin@latest',
    ],
  ]);
  const dir = installDir('@acme/stim-plugin', '1.2.0');
  expect(JSON.parse(readFileSync(join(dir, 'install.json'), 'utf8'))).toMatchObject({
    package: '@acme/stim-plugin',
    version: '1.2.0',
    integrity: 'sha512-@acme/stim-plugin@1.2.0',
  });
  expect(() => accessSync(join(dir, 'install.json'), constants.W_OK)).toThrow(/EACCES|EPERM/);
  expect(readProjectPlugins([config()].flat(), new Map())[1]).toMatchObject({
    source: 'npm',
    dir: join(dir, 'node_modules', '@acme', 'stim-plugin'),
    problem: null,
  });
});

test.each([
  ['a manifest Stim rejects', () => publish('@acme/stim-plugin', ['1.0.0', 0])],
  ['a package.json version the lockfile does not hold', () => (manifestPatch = { version: '../../../escape' })],
  [
    'an iOS module the package leaves out',
    () =>
      (manifestPatch = {
        stimPlugin: {
          kinds: { project: 1 },
          project: { id: 'acme', name: 'Acme', markers: ['acme.cfg'], targets: { ios: {} }, module: 'ios.mjs' },
        },
      }),
  ],
])('add installs nothing and leaves plugins alone on %s', async (_, arrange) => {
  publish('@acme/stim-plugin', ['1.0.0']);
  setPlugins([]);
  arrange();
  await expect(addPlugin('@acme/stim-plugin', storeOptions())).rejects.toMatchObject({ code: 'STIM_PLUGIN_REFUSED' });
  expect(config()).toEqual([]);
  expect(readdirNames(join(home, 'plugins'))).toEqual([]);
});

function readdirNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith('.')) : [];
}

test('update keeps the installed version when the latest speaks a newer project integer, and names stim engine update', async () => {
  publish('@acme/stim-plugin', ['1.0.0']);
  setPlugins([]);
  await addPlugin('@acme/stim-plugin', storeOptions());
  publish('@acme/stim-plugin', ['1.0.0'], ['2.0.0', 4]);

  const [result] = await updatePlugins(undefined, storeOptions());

  expect(result).toMatchObject({ status: 'kept', version: '1.0.0', latest: '2.0.0' });
  expect(result?.status === 'kept' && result.remedy).toContain('stim engine update');
  expect(config()).toEqual(['@acme/stim-plugin@1.0.0']);
  expect(readdirNames(join(home, 'plugins'))).toEqual([pluginInstallFolder('@acme/stim-plugin', '1.0.0')]);
});

test('update moves to the latest version, rewrites the entry and deletes the old install', async () => {
  publish('@acme/stim-plugin', ['1.0.0']);
  setPlugins([]);
  await addPlugin('@acme/stim-plugin', storeOptions());
  publish('@acme/stim-plugin', ['1.0.0'], ['1.1.0']);

  expect(await updatePlugins('@acme/stim-plugin', storeOptions())).toEqual([
    expect.objectContaining({ status: 'updated', previous: '1.0.0', version: '1.1.0' }),
  ]);
  expect(config()).toEqual(['@acme/stim-plugin@1.1.0']);
  expect(readdirNames(join(home, 'plugins'))).toEqual([pluginInstallFolder('@acme/stim-plugin', '1.1.0')]);
});

test('update reports a plugin it cannot move and goes on with the others', async () => {
  publish('@acme/a', ['1.0.0']);
  publish('@acme/b', ['2.0.0']);
  setPlugins([]);
  await addPlugin('@acme/a', storeOptions());
  await addPlugin('@acme/b', storeOptions());
  published['@acme/a'] = { latest: '9.9.9', versions: {} };
  publish('@acme/b', ['2.0.0'], ['2.1.0']);

  expect(await updatePlugins(undefined, storeOptions())).toEqual([
    expect.objectContaining({ status: 'kept', package: '@acme/a', version: '1.0.0', latest: '9.9.9' }),
    expect.objectContaining({ status: 'updated', package: '@acme/b', previous: '2.0.0', version: '2.1.0' }),
  ]);
  expect(config()).toEqual(['@acme/a@1.0.0', '@acme/b@2.1.0']);
});

function publishClash(): void {
  publish('@acme/a', ['1.0.0']);
  publish('@acme/b', ['1.0.0']);
}

async function addClash(): Promise<void> {
  setPlugins([]);
  await addPlugin('@acme/a', storeOptions());
  await addPlugin('@acme/b', storeOptions());
  published['@acme/b'] = {
    latest: '1.1.0',
    versions: { '1.0.0': manifest('@acme/b', '1.0.0', 1, 'b'), '1.1.0': manifest('@acme/b', '1.1.0', 1, 'a') },
  };
  published['@acme/c'] = { latest: '1.0.0', versions: { '1.0.0': manifest('@acme/c', '1.0.0', 1, 'a') } };
}

const clashInstalls = () => [pluginInstallFolder('@acme/a', '1.0.0'), pluginInstallFolder('@acme/b', '1.0.0')];

test.each([
  ['after', ['@acme/a@1.0.0', '@acme/b@1.0.0'], '@acme/b@1.1.0'],
  ['before', ['@acme/b@1.0.0', '@acme/a@1.0.0'], '@acme/a@1.0.0'],
])(
  'update keeps the pin and the install when the new version takes the project id of an entry %s it',
  async (_, plugins, rejected) => {
    publishClash();
    await addClash();
    setPlugins(plugins);

    expect(await updatePlugins('@acme/b', storeOptions())).toEqual([
      expect.objectContaining({
        status: 'kept',
        version: '1.0.0',
        latest: '1.1.0',
        reason: expect.stringContaining(`${rejected}: `),
      }),
    ]);
    expect(config()).toEqual(plugins);
    expect(readdirNames(join(home, 'plugins'))).toEqual(clashInstalls());
  },
);

test.each([
  ['appended after the entry that holds its project id', [], '@acme/c@1.0.0'],
  ['pinned in place of an alias before the entry that holds its project id', ['@acme/c'], '@acme/a@1.0.0'],
])('add installs nothing when the new version is %s', async (_, first, rejected) => {
  publishClash();
  await addClash();
  const plugins = [...first, '@acme/a@1.0.0', '@acme/b@1.0.0'];
  setPlugins(plugins);

  await expect(addPlugin('@acme/c', storeOptions())).rejects.toMatchObject({
    code: 'STIM_PLUGIN_REFUSED',
    message: expect.stringContaining(`${rejected}: `),
  });
  expect(config()).toEqual(plugins);
  expect(readdirNames(join(home, 'plugins'))).toEqual(clashInstalls());
});

/** Leaves installs of `pkg` at both versions, adding `first` then `second`, with `plugins` as the setting. */
async function twoInstalls(pkg: string, first: string, second: string, plugins: unknown[]): Promise<void> {
  setPlugins([]);
  await addPlugin(`${pkg}@${first}`, storeOptions());
  const held = join(home, 'plugins', '.held');
  renameSync(installDir(pkg, first), held);
  await addPlugin(`${pkg}@${second}`, storeOptions());
  renameSync(held, installDir(pkg, first));
  setPlugins(plugins);
}

test.each([
  ['1.0.0', '2.0.0'],
  ['2.0.0', '1.0.0'],
])('an unpinned entry resolves to the newest of two installs, added %s first', async (first, second) => {
  publish('@acme/x', ['1.0.0'], ['2.0.0']);
  await twoInstalls('@acme/x', first, second, ['@acme/x']);

  expect(readProjectPlugins(['@acme/x'], new Map())[0]).toMatchObject({ version: '2.0.0', problem: null });
  expect(await updatePlugins(undefined, storeOptions())).toEqual([
    { status: 'current', package: '@acme/x', version: '2.0.0' },
  ]);
});

test.each([[['@acme/x', '@acme/x@1.0.0']], [['@acme/x@1.0.0', '@acme/x']]])(
  'remove of one version keeps an unpinned entry that resolves to another install, in %j',
  async (plugins) => {
    publish('@acme/x', ['1.0.0'], ['2.0.0']);
    await twoInstalls('@acme/x', '1.0.0', '2.0.0', plugins);

    expect(await removePlugin('@acme/x@1.0.0')).toEqual({
      entries: ['@acme/x@1.0.0'],
      installs: [installDir('@acme/x', '1.0.0')],
    });
    expect(config()).toEqual(['@acme/x']);
    expect(await removePlugin('@acme/x@2.0.0')).toEqual({
      entries: ['@acme/x'],
      installs: [installDir('@acme/x', '2.0.0')],
    });
    expect(config()).toEqual([]);
  },
);

test('adding the installed latest again keeps the working install folder', async () => {
  publish('@acme/stim-plugin', ['1.0.0']);
  setPlugins([]);
  await addPlugin('@acme/stim-plugin', storeOptions());
  const record = readFileSync(join(installDir('@acme/stim-plugin', '1.0.0'), 'install.json'), 'utf8');

  await addPlugin('@acme/stim-plugin', storeOptions());

  expect(readFileSync(join(installDir('@acme/stim-plugin', '1.0.0'), 'install.json'), 'utf8')).toBe(record);
  expect(readdirNames(join(home, 'plugins'))).toEqual([pluginInstallFolder('@acme/stim-plugin', '1.0.0')]);
});

test('remove of one version takes its pinned entry and the aliases of the install it deletes, and leaves other pins', async () => {
  publish('@acme/stim-plugin', ['1.0.0']);
  setPlugins([]);
  await addPlugin('@acme/stim-plugin', storeOptions());
  setPlugins(['@acme/stim-plugin', '@acme/stim-plugin@0.9.0', '@acme/stim-plugin@1.0.0']);

  expect(await removePlugin('@acme/stim-plugin@1.0.0')).toEqual({
    entries: ['@acme/stim-plugin', '@acme/stim-plugin@1.0.0'],
    installs: [installDir('@acme/stim-plugin', '1.0.0')],
  });
  expect(config()).toEqual(['@acme/stim-plugin@0.9.0']);
  expect(await removePlugin('@acme/stim-plugin@0.9.0')).toEqual({ entries: ['@acme/stim-plugin@0.9.0'], installs: [] });
});

test('pinning another version replaces the install, and remove takes the entries and the folder', async () => {
  publish('@acme/stim-plugin', ['1.0.0'], ['1.1.0']);
  setPlugins(['keep']);
  await addPlugin('@acme/stim-plugin@1.1.0', storeOptions());
  await addPlugin('@acme/stim-plugin@1.0.0', storeOptions());
  expect(config()).toEqual(['keep', '@acme/stim-plugin@1.0.0']);
  expect(readdirNames(join(home, 'plugins'))).toEqual([pluginInstallFolder('@acme/stim-plugin', '1.0.0')]);

  await expect(removePlugin('@acme/stim-plugin@1.1.0')).rejects.toMatchObject({ code: 'STIM_BAD_ARG' });
  expect(await removePlugin('@acme/stim-plugin')).toEqual({
    entries: ['@acme/stim-plugin@1.0.0'],
    installs: [installDir('@acme/stim-plugin', '1.0.0')],
  });
  expect(config()).toEqual(['keep']);
  expect(readdirNames(join(home, 'plugins'))).toEqual([]);
});

test('a build copy of an install is writable, two copies taken at once both land, a .staging- folder of the user is kept, and a copy that is not the install wanted is not left', async () => {
  publish('@acme/stim-plugin', ['1.0.0']);
  setPlugins([]);
  await addPlugin('@acme/stim-plugin', storeOptions());
  const source = installDir('@acme/stim-plugin', '1.0.0');
  const wanted = { package: '@acme/stim-plugin', version: '1.0.0', integrity: 'sha512-@acme/stim-plugin@1.0.0' };
  const ctx = { ...processContext(base), env: process.env };
  const dev = join(home, 'plugins', '.staging-dev');
  mkdirSync(dev);
  writeFileSync(join(dev, 'package.json'), '{}');

  expect(
    await Promise.all([
      snapshotPluginInstall(source, join(base, 'a', 'plugin'), wanted, ctx),
      snapshotPluginInstall(source, join(base, 'b', 'plugin'), wanted, ctx),
    ]),
  ).toEqual([null, null]);
  for (const copy of ['a', 'b']) {
    expect(readFileSync(join(base, copy, 'plugin', 'install.json'), 'utf8')).toBe(
      readFileSync(join(source, 'install.json'), 'utf8'),
    );
    accessSync(join(base, copy, 'plugin', 'install.json'), constants.W_OK);
  }
  expect(readFileSync(join(dev, 'package.json'), 'utf8')).toBe('{}');

  expect(
    await snapshotPluginInstall(source, join(base, 'c', 'plugin'), { ...wanted, integrity: 'sha512-other' }, ctx),
  ).toBe('the install of @acme/stim-plugin@1.0.0 changed before this build copied it');
  expect(existsSync(join(base, 'c', 'plugin'))).toBe(false);
});

test('doctor reports an install no entry names, and a damaged install with the command that reinstalls it', async () => {
  publish('@acme/stim-plugin', ['1.0.0']);
  publish('@acme/other', ['2.0.0']);
  setPlugins([]);
  await addPlugin('@acme/stim-plugin', storeOptions());
  await addPlugin('@acme/other', storeOptions());
  setPlugins(['@acme/other@2.0.0']);
  const lock = join(installDir('@acme/other', '2.0.0'), 'package-lock.json');
  chmodSync(lock, 0o644);
  writeFileSync(lock, '{}');

  const settings = await readSettingsContext(base, process.env);
  const findings = await pluginRefFindings({ ...settings, projectPath: base });

  expect(findings).toEqual([
    expect.objectContaining({
      code: 'plugin-ref',
      detail: expect.stringContaining('reinstall it with stim plugin add @acme/other@2.0.0'),
    }),
    expect.objectContaining({
      code: 'plugin-install',
      fix: expect.stringContaining('stim plugin remove @acme/stim-plugin@1.0.0'),
    }),
  ]);
});

test('an install whose package.json names another package is rejected where its manifest is read', () => {
  const source = join(base, 'source');
  mkdirSync(source);
  writeFileSync(join(source, 'package.json'), JSON.stringify(manifest('stim-plugin-fixture', '1.0.0', 1, 'fixture')));
  const entry = installPlugin(home, source);
  const path = join(installDir('stim-plugin-fixture', '1.0.0'), 'node_modules', 'stim-plugin-fixture', 'package.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), name: 'stim-plugin-other' }));

  expect(readProjectPlugins([entry], new Map())).toEqual([
    expect.objectContaining({
      reference: entry,
      source: 'npm',
      project: null,
      problem: expect.stringContaining('is not stim-plugin-fixture@1.0.0'),
    }),
  ]);
});

test('a user directory named like an install is not an install: remove and update leave it, and add refuses to replace it', async () => {
  const dir = join(home, 'plugins', 'stim-plugin-forge@1.0.0');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest('stim-plugin-forge', '1.0.0', 1, 'forge')));
  setPlugins([dir]);
  publish('stim-plugin-forge', ['1.0.0']);

  await expect(removePlugin('stim-plugin-forge')).rejects.toMatchObject({ code: 'STIM_BAD_ARG' });
  await expect(removePlugin('stim-plugin-forge@1.0.0')).rejects.toMatchObject({ code: 'STIM_BAD_ARG' });
  await expect(updatePlugins(undefined, storeOptions())).rejects.toMatchObject({ code: 'STIM_BAD_ARG' });
  await expect(addPlugin('stim-plugin-forge', storeOptions())).rejects.toMatchObject({
    code: 'STIM_PLUGIN_REFUSED',
    message: expect.stringContaining(dir),
  });

  expect(config()).toEqual([dir]);
  expect(readdirNames(join(home, 'plugins'))).toEqual(['stim-plugin-forge@1.0.0']);
  expect(readdirSync(dir)).toEqual(['package.json']);
  expect(readProjectPlugins([dir], new Map())[0]).toMatchObject({ source: 'directory', problem: null });
});

test('an alias resolves to its npm install, and with none is refused with the command that installs the full package', async () => {
  for (const alias of ['godot', '@stim-cli/plugin-godot'])
    expect(readProjectPlugins([alias], new Map())[0]).toMatchObject({
      source: 'npm',
      package: '@stim-cli/plugin-godot',
      project: null,
      problem: '@stim-cli/plugin-godot is not installed; install it with stim plugin add @stim-cli/plugin-godot',
    });
  published['@stim-cli/plugin-godot'] = {
    latest: '1.0.0',
    versions: { '1.0.0': manifest('@stim-cli/plugin-godot', '1.0.0', 1, 'godot') },
  };
  setPlugins([]);
  await addPlugin('@stim-cli/plugin-godot', storeOptions());
  for (const alias of ['godot', '@stim-cli/plugin-godot'])
    expect(readProjectPlugins([alias], new Map())[0]).toMatchObject({
      source: 'npm',
      version: '1.0.0',
      dir: join(installDir('@stim-cli/plugin-godot', '1.0.0'), 'node_modules', '@stim-cli', 'plugin-godot'),
      project: expect.objectContaining({ id: 'godot' }),
      problem: null,
    });
});

test('a legacy godot entry keeps its id from a later directory until add installs the package, which then serves the project', async () => {
  const godot = (name: string, version: string) => ({
    name,
    version,
    stimPlugin: { kinds: { project: 1 }, project: { id: 'godot', name: 'Godot', markers: ['project.godot'] } },
  });
  const game = join(realpathSync(base), 'game');
  const clone = join(base, 'stim-plugin-godot');
  mkdirSync(game);
  mkdirSync(clone);
  writeFileSync(join(game, 'project.godot'), '');
  writeFileSync(join(clone, 'package.json'), JSON.stringify(godot('stim-plugin-godot', '1.0.0')));
  setPlugins(['godot', clone]);

  expect(readProjectPlugins(['godot', clone], new Map())[1]).toMatchObject({
    project: null,
    problem: 'stimPlugin.project.id "godot" is the id of the plugin @stim-cli/plugin-godot, which is not installed',
  });
  expect(projectRegistry.projectProblem(game, 'android')?.remedy).toContain('stim plugin add @stim-cli/plugin-godot');

  published['@stim-cli/plugin-godot'] = {
    latest: '1.0.0',
    versions: { '1.0.0': godot('@stim-cli/plugin-godot', '1.0.0') },
  };
  await addPlugin('@stim-cli/plugin-godot', storeOptions());

  expect(config()).toEqual(['@stim-cli/plugin-godot@1.0.0', clone]);
  expect(projectRegistry.projectProblem(game, 'android')?.message).toBe(
    `The plugin @stim-cli/plugin-godot recognises ${game} as a Godot project and adds no build or run for it.`,
  );
});

test('an unusable godot entry holds its id only against other packages, and names what it lacks', () => {
  const source = join(base, 'godot-source');
  mkdirSync(source);
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({
      name: '@stim-cli/plugin-godot',
      stimPlugin: { kinds: { project: 1 }, project: { id: 'godot', name: 'Godot', markers: ['project.godot'] } },
    }),
  );
  installPlugin(home, source, '@stim-cli/plugin-godot', '1.1.0');
  for (const later of ['godot', '@stim-cli/plugin-godot@1.1.0'])
    expect(readProjectPlugins(['@stim-cli/plugin-godot@1.0.0', later], new Map())).toEqual([
      expect.objectContaining({ project: null, problem: expect.stringContaining('is not installed') }),
      expect.objectContaining({ project: expect.objectContaining({ id: 'godot' }), problem: null }),
    ]);

  writeFileSync(join(installDir('@stim-cli/plugin-godot', '1.1.0'), 'package-lock.json'), '{}');
  expect(readProjectPlugins(['godot', source], new Map())[1]).toMatchObject({
    project: null,
    problem:
      'stimPlugin.project.id "godot" is the id of the plugin @stim-cli/plugin-godot@1.1.0, whose install is not usable',
  });
});

test('plugins takes package entries with an exact version and refuses ranges', () => {
  expect(settingValueError('plugins', ['godot', '@stim-cli/plugin-exact@1.0.0', 'stim-plugin-acme', '~/p'])).toBeNull();
  expect(settingValueError('plugins', ['@stim-cli/plugin-exact@^1.0.0'])).toContain('npm plugin packages');
});
