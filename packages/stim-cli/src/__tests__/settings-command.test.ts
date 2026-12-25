import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settingsOp } from '../commands/settings.ts';
import { runCli } from '../cli/define-op.ts';
import { type ExecOptions, getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { loadConfig, saveConfig } from '../workspace/config.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';
import { writeRemoteSetting } from '../workspace/remote-settings.ts';
import { workspaceRecordingsDir, buildMachinesFile, deviceHostMachinesFile } from '@stim-cli/core/state';

vi.mock(import('../workspace/remote-settings.ts'), async (original) => ({
  ...(await original()),
  writeRemoteSetting: vi.fn<typeof writeRemoteSetting>(),
}));

let base: string;
let home: string;
let repo: string;
let app: string;
let cwd: string;

let tailscale: string | null = null;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-settings-')));
  home = join(base, 'home');
  repo = join(base, 'repo');
  app = join(repo, 'apps', 'mobile');
  mkdirSync(home);
  mkdirSync(app, { recursive: true });
  getExecutor().runFile('git', ['init', '-q', repo], { timeoutMs: 60_000 });
  writeFileSync(join(repo, 'package.json'), '{}\n');
  writeFileSync(join(app, 'package.json'), '{}\n');
  process.env.STIM_HOME = home;
  const real = getExecutor();
  setExecutor(
    Object.assign(Object.create(real), {
      runFileQuiet: (file: string, args: string[], opts: ExecOptions) =>
        file === 'osascript' ? null : /tailscale$/i.test(file) ? tailscale : real.runFileQuiet(file, args, opts),
      runFileAsync: (file: string, args: string[], opts: ExecOptions) =>
        file === 'osascript'
          ? Promise.resolve('')
          : /tailscale$/i.test(file)
            ? tailscale === null
              ? Promise.reject(new Error('Tailscale is unavailable'))
              : Promise.resolve(tailscale)
            : real.runFileAsync(file, args, opts),
    }),
  );
  tailscale = null;
  cwd = process.cwd();
  process.chdir(app);
  process.exitCode = undefined;
});

afterEach(() => {
  resetExecutor();
  process.chdir(cwd);
  rmSync(base, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  process.exitCode = undefined;
});

async function settings(args: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const note: string[] = [];
  const op = settingsOp({ out: (line) => out.push(line), note: (line) => note.push(line) }, env);
  await runCli(op, args, { version: '9.9.9' });
  const exitCode = process.exitCode ?? 0;
  process.exitCode = undefined;
  return { out, note, exitCode };
}

function entry(payload: { settings: Array<{ key: string }> }, key: string) {
  return payload.settings.find((setting) => setting.key === key);
}

test('a remote write prints what changed in that machine layer, with no effective value', async () => {
  const file = '/Users/worker/.stim/config.json';
  const machineEntry = (layer: number | undefined) => ({
    key: 'concurrency.maxBuilds',
    value: layer ?? null,
    origin: layer === undefined ? null : ('machine' as const),
    layers: layer === undefined ? {} : { machine: layer },
  });
  const result = (changed: boolean, layer?: number) => ({
    key: 'concurrency.maxBuilds',
    scope: 'machine' as const,
    file,
    changed,
    setting: machineEntry(layer),
  });
  vi.mocked(writeRemoteSetting)
    .mockResolvedValueOnce(result(true, 2))
    .mockResolvedValueOnce(result(false))
    .mockResolvedValueOnce(result(true));
  expect((await settings(['set', 'concurrency.maxBuilds', '2', '--remote', 'mini'])).out).toEqual([
    `set concurrency.maxBuilds = 2 in ${file} on mini`,
  ]);
  expect((await settings(['unset', 'concurrency.maxBuilds', '--remote', 'mini'])).out).toEqual([
    `concurrency.maxBuilds was not set in ${file} on mini`,
  ]);
  expect((await settings(['unset', 'concurrency.maxBuilds', '--remote', 'mini'])).out).toEqual([
    `unset concurrency.maxBuilds in ${file} on mini`,
  ]);
});

test('worktree.outputs in a linked worktree reads and writes the list of the main checkout, which cleanup uses', async () => {
  const linked = join(base, 'linked');
  const run = (...args: string[]) =>
    getExecutor().runFile('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      timeoutMs: 60_000,
    });
  run('add', '-A');
  run('commit', '-qm', 'init');
  run('worktree', 'add', '-q', linked);
  writeFileSync(join(linked, '.stim.json'), JSON.stringify({ worktree: { outputs: ['branch'] } }));
  process.chdir(linked);

  await settings(['set', 'worktree.outputs', '["dist"]']);
  const { out } = await settings(['get', 'worktree.outputs']);

  expect(out.join('\n')).toContain('dist');
  expect(out.join('\n')).not.toContain('branch');
  expect(JSON.parse(readFileSync(join(repo, '.stim.json'), 'utf8'))).toEqual({ worktree: { outputs: ['dist'] } });
});

test('--json reports each layer, the winning one, environment overrides, and defaults', async () => {
  writeFileSync(
    join(app, '.stim.json'),
    JSON.stringify({ ios: { runtime: '26.0' }, optimizations: { android: { pch: 'on' } } }),
  );
  writeFileSync(join(repo, '.stim.json'), JSON.stringify({ worktree: { defaultBranch: 'trunk' }, bogus: true }));
  await settings(['set', 'ios.runtime', '26.2', '--scope', 'repo']);
  await settings(['set', 'optimizations.android.pch', 'off', '--scope', 'machine']);
  await settings(['set', 'concurrency.maxBuilds', '4']);

  const { out, exitCode } = await settings(['--json'], { STIM_HOME: home, STIM_MAX_BUILDS: '2' });

  expect(exitCode).toBe(0);
  expect(out).toHaveLength(1);
  const payload = JSON.parse(out[0]!);
  expect(payload.project).toBe(app);
  expect(entry(payload, 'ios.runtime')).toEqual({
    key: 'ios.runtime',
    value: '26.2',
    origin: 'repo',
    layers: { repo: '26.2', committed: '26.0' },
  });
  expect(entry(payload, 'optimizations.android.pch')).toMatchObject({
    value: 'on',
    origin: 'committed',
    layers: { committed: 'on', machine: 'off' },
  });
  expect(entry(payload, 'worktree.defaultBranch')).toMatchObject({ value: 'trunk', origin: 'committed' });
  expect(entry(payload, 'concurrency.maxBuilds')).toMatchObject({
    value: 2,
    origin: 'env',
    layers: { machine: 4 },
    env: { name: 'STIM_MAX_BUILDS', value: '2' },
  });
  expect(entry(payload, 'pool.iosParkedMax')).toMatchObject({ value: 0, origin: 'env', env: { name: 'STIM_HOME' } });
  expect(entry(payload, 'metro.tunnel')).toMatchObject({ value: 'auto', origin: 'default', layers: {} });
  expect(entry(payload, 'ios.deviceType')).toMatchObject({ value: null, origin: null });
  expect(payload.unknown).toEqual([{ key: 'bogus', scope: 'committed', file: join(repo, '.stim.json'), value: true }]);
});

test('a name that was removed from the settings is refused and warned about like any unknown name', async () => {
  const { note, exitCode } = await settings(['set', 'remote.buildMode', 'force', '--scope', 'machine']);
  expect(exitCode).toBe(1);
  expect(note.join('\n')).toContain('STIM_BAD_ARG: "remote.buildMode" is not a Stim setting.');
  expect(note.join('\n')).not.toContain('replaced');

  writeFileSync(join(app, '.stim.json'), JSON.stringify({ remote: { buildMode: 'force' } }));
  const [printed] = (await settings(['--json'])).out;
  expect(JSON.parse(printed ?? '').unknown).toEqual([
    { key: 'remote.buildMode', scope: 'committed', file: join(app, '.stim.json'), value: 'force' },
  ]);
  expect((await settings([])).note).toEqual([
    expect.stringContaining(`remote.buildMode in ${join(app, '.stim.json')} is not read by Stim.`),
  ]);
});

test('retired 1.x names at machine scope are reported with their file and unset removes them', async () => {
  const machine = join(home, 'config.json');
  writeFileSync(
    machine,
    JSON.stringify({
      version: 2,
      projects: {},
      repos: {},
      remote: { buildMode: 'force', machines: [] },
      daemon: { enabled: true, mode: 'on' },
      caches: { injectMetroStore: true },
      budget: { maxLiveWorkspaces: 3 },
      devices: { reclaimIdleMinutes: 5 },
      concurrency: { maxBuilds: 2 },
    }),
  );

  const { out, note } = await settings(['--json']);
  expect(JSON.parse(out[0] ?? '').unknown).toEqual(
    expect.arrayContaining([
      { key: 'remote.buildMode', scope: 'machine', file: machine, value: 'force' },
      { key: 'daemon.enabled', scope: 'machine', file: machine, value: true },
      { key: 'caches.injectMetroStore', scope: 'machine', file: machine, value: true },
      { key: 'budget.maxLiveWorkspaces', scope: 'machine', file: machine, value: 3 },
      { key: 'devices.reclaimIdleMinutes', scope: 'machine', file: machine, value: 5 },
    ]),
  );
  expect(JSON.parse(out[0] ?? '').unknown).toHaveLength(5);
  expect((await settings([])).note).toEqual(
    expect.arrayContaining([expect.stringContaining(`remote.buildMode in ${machine} is not read by Stim.`)]),
  );
  expect(note).toEqual([]);

  const unset = await settings(['unset', 'devices.reclaimIdleMinutes', '--scope', 'machine']);
  expect(unset).toMatchObject({ exitCode: 0, out: [`unset devices.reclaimIdleMinutes in ${machine}`] });
  const after = JSON.parse(readFileSync(machine, 'utf-8'));
  expect(after.devices).toBeUndefined();
  expect(after.remote).toEqual({ buildMode: 'force', machines: [] });
  expect(after.concurrency).toEqual({ maxBuilds: 2 });
});

test('maintenance.discoverRoots from 2.0.0 is read as maintenance.managedFolders, and a write through either name moves it', async () => {
  const machine = join(home, 'config.json');
  saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { discoverRoots: ['/old'] } });

  const listed = JSON.parse((await settings(['--json'])).out[0] ?? '');
  expect(entry(listed, 'maintenance.managedFolders')).toMatchObject({ value: ['/old'], origin: 'machine' });
  expect(listed.unknown).toEqual([]);
  expect((await settings(['get', 'maintenance.discoverRoots'])).out).toEqual(['["/old"]']);

  saveConfig({
    version: 2,
    projects: {},
    repos: {},
    maintenance: { discoverRoots: ['/old'], managedFolders: ['/new'] },
  });
  const both = JSON.parse((await settings(['--json'])).out[0] ?? '');
  expect(entry(both, 'maintenance.managedFolders')).toMatchObject({ value: ['/new'] });
  expect(both.unknown).toEqual([
    { key: 'maintenance.discoverRoots', scope: 'machine', file: machine, value: ['/old'] },
  ]);

  expect((await settings(['unset', 'maintenance.discoverRoots'])).exitCode).toBe(0);
  expect(loadConfig()?.maintenance).toEqual({ managedFolders: ['/new'] });

  saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { discoverRoots: ['/old'] } });
  expect((await settings(['unset', 'maintenance.discoverRoots'])).exitCode).toBe(0);
  expect(loadConfig()?.maintenance).toBeUndefined();

  saveConfig({
    version: 2,
    projects: {},
    repos: {},
    maintenance: { discoverRoots: ['/old'], managedFolders: ['/new'] },
  });
  const set = await settings(['set', 'maintenance.discoverRoots', '["/set"]', '--json']);
  expect(JSON.parse(set.out[0] ?? '')).toMatchObject({ key: 'maintenance.managedFolders', changed: true });
  expect(loadConfig()?.maintenance).toEqual({ managedFolders: ['/set'] });

  saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { discoverRoots: ['/old'] } });
  const unset = await settings(['unset', 'maintenance.managedFolders', '--json']);
  expect(JSON.parse(unset.out[0] ?? '')).toMatchObject({ changed: true, setting: { origin: 'default', value: [] } });
  expect(loadConfig()?.maintenance).toBeUndefined();
});

test('machine records are not unknown keys and unset refuses to remove them', async () => {
  const machine = join(home, 'config.json');
  const text = JSON.stringify({
    version: 2,
    projects: {},
    repos: {},
    homeId: 'home-1',
    parked: { ios: [{ udid: 'A' }], android: [{ avd: 'b' }] },
    iosSimulatorApp: 'stim-desktop',
    androidEmulatorApp: 'stim-desktop',
    hosting: { agentDriver: 'agent-device' },
    server: { acceptClientBuilds: true, workerRoot: 'w', keepAwake: true, buildsPaused: false },
    concurrency: { maxBuilds: 2, maxDevices: 4 },
    archive: {
      maxAgeDays: 30,
      logs: { maxAgeDays: 7 },
      recordings: { maxAgeDays: 7 },
      agentActions: { maxAgeDays: 7 },
    },
    debug: { logs: true },
    ios: { simslim: true },
    remote: { build: 'auto' },
  });
  writeFileSync(machine, text);

  expect(JSON.parse((await settings(['--json'])).out[0] ?? '').unknown).toEqual([]);

  const unset = await settings(['unset', 'parked.ios']);
  expect(unset.exitCode).toBe(1);
  expect(readFileSync(machine, 'utf-8')).toBe(text);
});

test('a machine-only setting in a project layer keeps its group report as on main', async () => {
  const machine = join(home, 'config.json');
  writeFileSync(
    machine,
    JSON.stringify({
      version: 2,
      projects: { [app]: { settings: { concurrency: { maxBuilds: 9 } } } },
      repos: {},
      concurrency: { maxBuilds: 2 },
    }),
  );
  const workspaceFile = `${machine} (projects["${app}"].settings)`;
  expect(JSON.parse((await settings(['--json'])).out[0] ?? '').unknown).toEqual([
    { key: 'concurrency', scope: 'workspace', file: workspaceFile, value: { maxBuilds: 9 } },
  ]);

  const before = readFileSync(machine, 'utf-8');
  expect((await settings(['unset', 'concurrency'])).exitCode).toBe(1);
  expect(readFileSync(machine, 'utf-8')).toBe(before);
});

test('a literal dotted machine property is ignored and never touches a record or a project setting', async () => {
  const machine = join(home, 'config.json');
  const text = JSON.stringify({
    version: 2,
    projects: {},
    repos: {},
    parked: { ios: [{ udid: 'A' }] },
    'parked.ios': 'stale',
    'ios.deviceType': 'iPhone 16',
  });
  writeFileSync(machine, text);
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ ios: { deviceType: 'iPhone 17' } }));

  expect(JSON.parse((await settings(['--json'])).out[0] ?? '').unknown).toEqual([]);
  expect((await settings(['unset', 'parked.ios', '--scope', 'machine'])).exitCode).toBe(1);
  expect(readFileSync(machine, 'utf-8')).toBe(text);
});

test.each([
  ['an empty name beside a live home identity', { homeId: 'live', '': { homeId: 'stale' } }, 'homeId'],
  [
    'an empty name above the parked record',
    { parked: { ios: [{ udid: 'A' }] }, '': { parked: { ios: [] } } },
    'parked.ios',
  ],
])('%s is not an unknown key and unset leaves the file alone', async (_, extra, key) => {
  const machine = join(home, 'config.json');
  const text = JSON.stringify({ version: 2, projects: {}, repos: {}, ...extra });
  writeFileSync(machine, text);

  expect(JSON.parse((await settings(['--json'])).out[0] ?? '').unknown).toEqual([]);
  expect((await settings(['unset', key, '--scope', 'machine'])).exitCode).toBe(1);
  expect(readFileSync(machine, 'utf-8')).toBe(text);
});

test('unset of maintenance.idleStopHours removes the still-active machine setting', async () => {
  saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { idleStopHours: 0 } });

  const { out, exitCode } = await settings(['unset', 'maintenance.idleStopHours', '--scope', 'machine', '--json']);

  expect(exitCode).toBe(0);
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ key: 'maintenance.idleStopHours', scope: 'machine', changed: true });
  expect(loadConfig()?.maintenance ?? {}).not.toHaveProperty('idleStopHours');
});

test('unset of a removed setting removes it from every layer that has it', async () => {
  const machine = join(home, 'config.json');
  writeFileSync(
    machine,
    JSON.stringify({
      version: 2,
      projects: { [app]: { settings: { maintenance: { mode: 'off' }, ios: { runtime: '26.0' } } } },
      repos: {},
      concurrency: { maxBuilds: 2 },
      maintenance: { mode: 'report' },
    }),
  );
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ maintenance: { mode: 'on' }, ios: { runtime: '26.2' } }));

  const { out, exitCode } = await settings(['unset', 'maintenance.mode', '--json']);

  expect(exitCode).toBe(0);
  expect(JSON.parse(out[0] ?? '')).toEqual({
    key: 'maintenance.mode',
    removed: [
      { scope: 'machine', file: machine },
      { scope: 'workspace', file: `${machine} (projects["${app}"].settings)` },
      { scope: 'committed', file: join(app, '.stim.json') },
    ],
  });
  const config = JSON.parse(readFileSync(machine, 'utf-8'));
  expect(config.concurrency).toEqual({ maxBuilds: 2 });
  expect(config.maintenance ?? {}).not.toHaveProperty('mode');
  expect(config.projects[app].settings).toEqual({ ios: { runtime: '26.0' } });
  expect(JSON.parse(readFileSync(join(app, '.stim.json'), 'utf-8'))).toEqual({ ios: { runtime: '26.2' } });
  expect(JSON.parse((await settings(['--json'])).out[0] ?? '').unknown).toEqual([]);
});

test('unset of a removed setting with --scope leaves the other layers alone', async () => {
  const machine = join(home, 'config.json');
  writeFileSync(machine, JSON.stringify({ version: 2, projects: {}, repos: {}, maintenance: { mode: 'report' } }));
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ maintenance: { mode: 'on' } }));

  const { out } = await settings(['unset', 'maintenance.mode', '--scope', 'committed']);

  expect(out).toEqual([`unset maintenance.mode in ${join(app, '.stim.json')}`]);
  expect(JSON.parse(readFileSync(machine, 'utf-8')).maintenance).toEqual({ mode: 'report' });
  const again = await settings(['unset', 'maintenance.mode', '--scope', 'committed']);
  expect(again.out).toEqual(['maintenance.mode was not set in the committed layer.']);
});

test('set and unset edit .stim.json in place, keeping other keys and indentation', async () => {
  const file = join(app, '.stim.json');
  writeFileSync(
    file,
    '{\n    "$schema": "https://unpkg.com/stim/dist/settings.schema.json",\n    "android": { "variant": "productionDebug" }\n}\n',
  );

  expect((await settings(['set', 'android.dataPartitionSizeGb', '12', '--scope', 'committed'])).exitCode).toBe(0);
  expect(readFileSync(file, 'utf-8')).toBe(
    '{\n    "$schema": "https://unpkg.com/stim/dist/settings.schema.json",\n    "android": {\n        "variant": "productionDebug",\n        "dataPartitionSizeGb": 12\n    }\n}\n',
  );

  await settings(['unset', 'android.variant', '--scope', 'committed']);
  await settings(['unset', 'android.dataPartitionSizeGb', '--scope', 'committed']);
  expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({
    $schema: 'https://unpkg.com/stim/dist/settings.schema.json',
  });
  expect(JSON.parse((await settings(['--json'])).out[0]!).unknown).toEqual([]);
});

test('a machine write keeps the project and device records in the config', async () => {
  saveConfig({
    version: 2,
    projects: { [app]: { metroPort: 8081, platforms: { ios: { deviceUdid: 'U', owned: true } } } },
    repos: {},
  });

  await settings(['set', 'iosSimulatorApp', 'stim-desktop']);
  await settings(['set', 'ios.deviceType', 'iPhone 17 Pro', '--scope', 'workspace']);

  const config = loadConfig();
  expect(config?.iosSimulatorApp).toBe('stim-desktop');
  expect(config?.projects[app]).toEqual({
    metroPort: 8081,
    platforms: { ios: { deviceUdid: 'U', owned: true } },
    settings: { ios: { deviceType: 'iPhone 17 Pro' } },
  });
});

test("run from a monorepo web package, settings act on the worktree's one registered app", async () => {
  const web = join(repo, 'apps', 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'package.json'), JSON.stringify({ devDependencies: { vite: '^5.0.0' } }));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { expo: '^57.0.0' } }));
  saveConfig({ version: 2, projects: { [app]: {} }, repos: {} });
  process.chdir(web);

  const set = await settings(['set', 'web.url', 'https://localhost:{port:web}/apps/', '--scope', 'workspace']);
  await settings(['set', 'web.viewport', 'phone', '--scope', 'committed']);

  expect(set.exitCode).toBe(0);
  expect(set.note).toContain(`Using the Stim workspace ${app}: ${web} is not a React Native or Expo app.`);
  expect(loadConfig()?.projects).toEqual({
    [app]: { settings: { web: { url: 'https://localhost:{port:web}/apps/' } } },
  });
  expect(JSON.parse(readFileSync(join(app, '.stim.json'), 'utf-8'))).toEqual({ web: { viewport: 'phone' } });
  expect(existsSync(join(web, '.stim.json'))).toBe(false);
});

test('the viewer settings default to stim-desktop while Stim Desktop is installed on macOS, and a set value wins', async () => {
  const stubbed = getExecutor();
  let desktop = '/Applications/Stim.app';
  setExecutor(
    Object.assign(Object.create(stubbed), {
      runFileQuiet: (file: string, args: string[], opts: ExecOptions) =>
        file === 'osascript' ? desktop : stubbed.runFileQuiet(file, args, opts),
      runFileAsync: (file: string, args: string[], opts: ExecOptions) =>
        file === 'osascript' ? Promise.resolve(desktop) : stubbed.runFileAsync(file, args, opts),
    }),
  );
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  try {
    expect(await settings(['get', 'iosSimulatorApp'])).toMatchObject({
      out: ['stim-desktop'],
      note: ['(default: Stim Desktop installed)'],
    });
    const payload = JSON.parse((await settings(['--json'])).out[0]!);
    expect(entry(payload, 'androidEmulatorApp')).toEqual({
      key: 'androidEmulatorApp',
      value: 'stim-desktop',
      origin: 'default',
      layers: {},
      defaultReason: 'Stim Desktop installed',
    });
    expect((await settings([])).out).toContainEqual(
      expect.stringMatching(/^iosSimulatorApp +stim-desktop {2}\(default: Stim Desktop installed\)$/),
    );

    writeFileSync(join(home, 'config.json'), JSON.stringify({ iosSimulatorApp: 'xcode' }));
    expect(await settings(['get', 'iosSimulatorApp'])).toMatchObject({ out: ['xcode'], note: [] });

    desktop = '';
    expect(await settings(['get', 'androidEmulatorApp'])).toMatchObject({ out: ['emulator'], note: [] });
  } finally {
    vi.restoreAllMocks();
  }
});

test('a command run by Stim Desktop reports the Desktop viewer default without the Launch Services lookup', async () => {
  const stubbed = getExecutor();
  setExecutor(
    Object.assign(Object.create(stubbed), {
      runFileQuiet: (file: string, args: string[], opts: ExecOptions) => {
        if (file === 'osascript') throw new Error('Launch Services lookup ran');
        return stubbed.runFileQuiet(file, args, opts);
      },
      runFileAsync: (file: string, args: string[], opts: ExecOptions) => {
        if (file === 'osascript') throw new Error('Launch Services lookup ran');
        return stubbed.runFileAsync(file, args, opts);
      },
    }),
  );
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  try {
    const payload = JSON.parse((await settings(['--json'], { STIM_DESKTOP_APP: '/Applications/Stim.app' })).out[0]!);
    expect(entry(payload, 'iosSimulatorApp')).toMatchObject({
      value: 'stim-desktop',
      defaultReason: 'Stim Desktop installed',
    });
  } finally {
    vi.restoreAllMocks();
  }
});

test.each([
  [
    ['set', 'android.dataPartitionSizeGb', '5', '--scope', 'workspace'],
    'Expected a whole number from 6 through 16384.',
  ],
  [
    ['set', 'metro.tunnel', 'wormhole', '--scope', 'workspace'],
    'Expected one of: auto, off, expo, cloudflared, ngrok, tailscale.',
  ],
  [['set', 'worktree.exclude', 'node_modules', '--scope', 'repo'], 'Expected an array of strings, written as JSON.'],
  [
    ['set', 'worktree.exclude', '["a"]', '--scope', 'workspace'],
    'worktree.exclude is not read from the workspace layer.',
  ],
  [['set', 'ios.runtime', '26.2'], 'needs --scope'],
  [['set', 'ios.nope', '1', '--scope', 'workspace'], '"ios.nope" is not a Stim setting.'],
  [['set', 'android.keystorePassword', 'hunter2', '--scope', 'committed'], 'only an env: or file: reference'],
])('%j refuses with STIM_BAD_ARG, one JSON payload, and no write', async (args, message) => {
  const { out, exitCode } = await settings([...args, '--json']);

  expect(exitCode).toBe(1);
  expect(out).toHaveLength(1);
  const failure = JSON.parse(out[0]!);
  expect(failure.code).toBe('STIM_BAD_ARG');
  expect(failure.message).toContain(message);
  expect(loadConfig()).toBeNull();
  expect(existsSync(join(app, '.stim.json'))).toBe(false);
});

test('a sensitive value is masked in every output while the layer keeps the real value', async () => {
  await settings(['set', 'android.keystorePassword', 'hunter2', '--scope', 'repo']);

  const plain = await settings(['get', 'android.keystorePassword']);
  const json = await settings(['--json']);
  const listing = await settings([]);

  expect(plain.out).toEqual(['********']);
  expect(entry(JSON.parse(json.out[0]!), 'android.keystorePassword')).toMatchObject({
    value: '********',
    layers: { repo: '********' },
    sensitive: true,
  });
  for (const output of [plain.out, json.out, listing.out]) expect(output.join('\n')).not.toContain('hunter2');
  expect(JSON.stringify(loadConfig()?.repos)).toContain('hunter2');
});

test('an environment-provided value is reported through the registry type, not as the raw string', async () => {
  const env = { STIM_HOME: home, STIM_DISK_MIN_FREE_GB: '40' };

  const json = await settings(['--json'], env);
  const get = await settings(['get', 'disk.minFreeGb', '--json'], env);

  expect(entry(JSON.parse(json.out[0]!), 'disk.minFreeGb')).toMatchObject({
    value: 40,
    origin: 'env',
    env: { name: 'STIM_DISK_MIN_FREE_GB', value: '40' },
  });
  expect(JSON.parse(get.out[0]!)).toMatchObject({ value: 40, origin: 'env' });
});

test('an invalid environment value refuses with STIM_BAD_ARG, like an invalid `settings set` value', async () => {
  const env = { STIM_HOME: home, STIM_DISK_MIN_FREE_GB: 'lots' };

  const json = await settings(['--json'], env);
  const get = await settings(['get', 'disk.minFreeGb', '--json'], env);

  for (const { exitCode, out } of [json, get]) {
    expect(exitCode).toBe(1);
    expect(out).toHaveLength(1);
    const failure = JSON.parse(out[0]!);
    expect(failure.code).toBe('STIM_BAD_ARG');
    expect(failure.message).toBe('Invalid STIM_DISK_MIN_FREE_GB value "lots". Expected a number, 0 or more.');
  }
});

test('turning recording.enabled off deletes the recordings of each workspace it turns off, and only those', async () => {
  const other = join(base, 'other');
  mkdirSync(other);
  saveConfig({ version: 2, projects: { [app]: {}, [other]: {} }, repos: {} });
  for (const root of [app, other]) mkdirSync(join(workspaceRecordingsDir(root), 'ios-default'), { recursive: true });

  const workspace = await settings(['set', 'recording.enabled', 'false', '--scope', 'workspace', '--json']);
  expect(JSON.parse(workspace.out[0]!).recordingsDeleted).toEqual([app]);
  expect(existsSync(workspaceRecordingsDir(app))).toBe(false);
  expect(existsSync(workspaceRecordingsDir(other))).toBe(true);

  const machine = await settings(['set', 'recording.enabled', '0', '--scope', 'machine']);
  expect(machine.exitCode).toBe(0);
  expect(machine.note).toEqual([`Deleted the device recordings of ${other}.`]);
  expect(existsSync(workspaceRecordingsDir(other))).toBe(false);

  const { out } = await settings(['get', 'recording.enabled', '--json'], { STIM_RECORDING: '1' });
  expect(JSON.parse(out[0]!)).toMatchObject({ value: true, origin: 'env' });
});

test('a recording.enabled write that turns nothing off deletes nothing, whatever STIM_RECORDING says', async () => {
  saveConfig({ version: 2, projects: { [app]: {} }, repos: {} });
  mkdirSync(join(workspaceRecordingsDir(app), 'ios-default'), { recursive: true });

  const on = await settings(['set', 'recording.enabled', 'true', '--scope', 'machine', '--json'], {
    STIM_RECORDING: '0',
  });
  expect(JSON.parse(on.out[0]!).recordingsDeleted).toEqual([]);
  await settings(['unset', 'recording.enabled', '--scope', 'workspace']);
  expect(existsSync(workspaceRecordingsDir(app))).toBe(true);
});

test('workspace.hidden is written to the workspace layer without --scope and cleared by the next use', async () => {
  const other = join(base, 'other');
  saveConfig({
    version: 2,
    projects: { [app]: {}, [other]: { settings: { workspace: { hidden: true } } } },
    repos: {},
  });

  expect((await settings(['set', 'workspace.hidden', 'true'])).exitCode).toBe(0);
  expect(loadConfig()?.projects[app]?.settings).toEqual({ workspace: { hidden: true } });
  expect((await settings(['set', 'workspace.hidden', 'true', '--scope', 'repo'])).exitCode).not.toBe(0);

  recordWorkspaceUse(app);
  expect(loadConfig()?.projects[app]?.settings).toEqual({});
  expect(loadConfig()?.projects[other]?.settings).toEqual({ workspace: { hidden: true } });
});

test('archive settings persist in their declared layers and scoped homes resolve disabled', async () => {
  expect((await settings(['set', 'archive.enabled', 'false', '--scope', 'repo'])).exitCode).toBe(0);
  expect(loadConfig()?.repos).toMatchObject({ [join(repo, '.git')]: { settings: { archive: { enabled: false } } } });
  expect((await settings(['set', 'archive.maxCount', '2'])).exitCode).toBe(0);
  const scoped = JSON.parse((await settings(['--json'], { STIM_HOME: home })).out[0]!);
  expect(entry(scoped, 'archive.enabled')).toMatchObject({ value: false, origin: 'env' });
  expect(entry(scoped, 'archive.maxCount')).toMatchObject({ value: 2, origin: 'machine' });
  const overridden = JSON.parse(
    (await settings(['--json'], { STIM_HOME: home, STIM_ARCHIVE_ENABLED: 'true' })).out[0]!,
  );
  expect(entry(overridden, 'archive.enabled')).toMatchObject({ value: true, origin: 'env' });
  const failure = await settings(['set', 'archive.maxCount', '1.5', '--json']);
  expect(JSON.parse(failure.out[0]!).code).toBe('STIM_BAD_ARG');
});

test.each(['build', 'device'] as const)(
  'the %s pool retains an approved configured member and preserves pairing',
  async (role) => {
    const key = `remote.${role}PoolDisabled`;
    await settings(['set', 'remote.machines', '["mini","pending"]']);
    const credentials = JSON.stringify({
      version: 2,
      machines: [
        {
          machine: 'mini',
          transport: 'tailscale',
          address: 'mini.tail.ts.net',
          deviceId: 'mini',
          serverKey: 'K'.repeat(42) + 'A',
          requestedAt: '2026-10-08T00:00:00.000Z',
          state: 'approved',
        },
        {
          machine: 'pending',
          transport: 'tailscale',
          address: 'pending.tail.ts.net',
          ticket: 'p'.repeat(42) + 'A',
          requestedAt: '2026-10-08T00:00:00.000Z',
          state: 'pending',
        },
      ],
    });
    const file = role === 'build' ? buildMachinesFile() : deviceHostMachinesFile();
    writeFileSync(file, credentials);
    expect((await settings(['set', key, '["local"]'])).exitCode).toBe(0);
    const saved = readFileSync(join(home, 'config.json'), 'utf8');
    for (const args of [
      ['set', key, '["local","mini"]'],
      ['set', 'remote.machines', '["pending"]'],
      ['unset', 'remote.machines'],
    ]) {
      const refused = await settings([...args, '--json']);
      expect(refused.exitCode).toBe(1);
      expect(JSON.parse(refused.out[0]!)).toMatchObject({
        code: 'STIM_BAD_ARG',
        message: expect.stringContaining('at least one'),
      });
      expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(saved);
    }
    expect(readFileSync(file, 'utf8')).toBe(credentials);
    expect((await settings(['unset', key])).exitCode).toBe(0);
    expect((await settings(['unset', 'remote.machines'])).exitCode).toBe(0);
  },
);

test('remote.machineNames keeps only the names of entries remote.machines lists', async () => {
  await settings(['set', 'remote.machines', '["mini"]']);
  const result = await settings(['set', 'remote.machineNames', '{"mini":"Office Mini","ghost":"Ghost"}']);
  expect(result.exitCode).toBe(0);
  expect(result.note.join('\n')).toContain('ghost is not in remote.machines');
  expect(loadConfig()?.remote?.machineNames).toEqual({ mini: 'Office Mini' });
});

test('only a supported device host can replace local in the device pool', async () => {
  await settings(['set', 'remote.machines', '["box"]']);
  writeFileSync(
    deviceHostMachinesFile(),
    JSON.stringify({
      version: 2,
      machines: [
        {
          machine: 'box',
          transport: 'tailscale',
          address: 'box.tail.ts.net',
          deviceId: 'id',
          serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
          requestedAt: '2026-10-08T00:00:00.000Z',
          state: 'approved',
        },
      ],
    }),
  );
  const peer = (os: string) =>
    JSON.stringify({
      BackendState: 'Running',
      Peer: { box: { ID: 'nBox', DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.9'], OS: os } },
    });
  tailscale = peer('iOS');
  expect((await settings(['set', 'remote.devicePoolDisabled', '["local"]'])).exitCode).toBe(1);
  expect(loadConfig()?.remote?.devicePoolDisabled).toBeUndefined();
  for (const os of ['windows', 'macOS', 'linux']) {
    tailscale = peer(os);
    expect((await settings(['set', 'remote.devicePoolDisabled', '["local"]'])).exitCode).toBe(0);
    expect((await settings(['unset', 'remote.devicePoolDisabled'])).exitCode).toBe(0);
  }
});

test('build and device approvals are independent and pending machines cannot replace local membership', async () => {
  await settings(['set', 'remote.machines', '["mini"]']);
  writeFileSync(
    buildMachinesFile(),
    JSON.stringify({
      version: 2,
      machines: [
        {
          machine: 'mini',
          transport: 'tailscale',
          address: 'mini.tail.ts.net',
          deviceId: 'id',
          serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
          ticket: 'p'.repeat(42) + 'A',
          requestedAt: '2026-10-08T00:00:00.000Z',
          state: 'pending',
        },
      ],
    }),
  );
  expect((await settings(['set', 'remote.buildPoolDisabled', '["local"]'])).exitCode).toBe(1);
  writeFileSync(buildMachinesFile(), readFileSync(buildMachinesFile(), 'utf8').replace('pending', 'approved'));
  expect((await settings(['set', 'remote.buildPoolDisabled', '["local"]'])).exitCode).toBe(0);
  expect((await settings(['set', 'remote.devicePoolDisabled', '["local"]'])).exitCode).toBe(1);
  expect(loadConfig()?.remote).toMatchObject({ buildPoolDisabled: ['local'] });
  expect(loadConfig()?.remote?.devicePoolDisabled).toBeUndefined();
});

test('settings set plugins writes the list and warns about a directory Stim would not accept', async () => {
  const good = join(app, 'godot');
  const empty = join(app, 'empty');
  mkdirSync(good);
  mkdirSync(empty);
  writeFileSync(
    join(good, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-godot',
      stimPlugin: { kinds: { project: 1 }, project: { id: 'godot', name: 'Godot', markers: ['project.godot'] } },
    }),
  );
  const { note, exitCode } = await settings(['set', 'plugins', JSON.stringify([good, empty]), '--scope', 'machine']);
  expect(exitCode).toBe(0);
  expect(loadConfig()).toMatchObject({ plugins: [good, empty] });
  expect(note.filter((line) => line.startsWith('Warning:'))).toEqual([
    expect.stringContaining(`${empty} has no readable package.json`),
  ]);
});

test.each([
  [
    'an unknown name',
    '@stim-cli/plugin-godt',
    false,
    'is not installed; install it with stim plugin add @stim-cli/plugin-godt',
  ],
  ['an installed name whose id an earlier directory holds', 'godot', true, 'is the id of the plugin at'],
])('settings set plugins warns about %s without a package.json to correct', async (_, name, clone, reason) => {
  const dir = join(app, 'clone');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-godot',
      stimPlugin: { kinds: { project: 1 }, project: { id: 'godot', name: 'Godot', markers: ['project.godot'] } },
    }),
  );
  if (clone) installKnownPlugin('godot');
  const list = clone ? [dir, name] : [name];
  const { note, exitCode } = await settings(['set', 'plugins', JSON.stringify(list), '--scope', 'machine']);
  expect(exitCode).toBe(0);
  expect(loadConfig()).toMatchObject({ plugins: list });
  const warnings = note.filter((line) => line.startsWith('Warning:'));
  expect(warnings).toEqual([expect.stringContaining(reason)]);
  expect(warnings[0]).toContain(`without this ${name} entry`);
  expect(warnings[0]).not.toMatch(/package\.json|name a plugin this Stim ships/i);
});

test.each([
  ['a module that is not installed', null, [expect.stringMatching(/^Warning: \.\/provider does not resolve from /)]],
  [
    'a module that speaks another integer',
    { 'cache-provider': 2 },
    [expect.stringMatching(/speaks cache-provider 2, this stim speaks 1/)],
  ],
  ['a cache provider this Stim accepts', { 'cache-provider': 1 }, []],
])('settings set cache.provider writes %s and warns only when Stim cannot load it', async (_, kinds, expected) => {
  if (kinds) {
    mkdirSync(join(app, 'provider'));
    writeFileSync(
      join(app, 'provider', 'package.json'),
      JSON.stringify({ name: 'provider', main: 'index.mjs', stimPlugin: { kinds } }),
    );
    writeFileSync(join(app, 'provider', 'index.mjs'), 'throw new Error("settings set imported the module");\n');
  }
  const { note, exitCode } = await settings(['set', 'cache.provider', './provider', '--scope', 'committed']);
  expect(exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(app, '.stim.json'), 'utf8'))).toEqual({ cache: { provider: './provider' } });
  const warnings = note.filter((line) => line.startsWith('Warning:'));
  expect(warnings).toEqual(expected);
});

test('agentDriver defaults to auto, prefers project over machine, honors STIM_AGENT_DRIVER, and refuses invalid choices', async () => {
  expect(JSON.parse((await settings(['get', 'agentDriver', '--json'])).out[0] ?? '')).toMatchObject({
    key: 'agentDriver',
    value: 'auto',
    origin: 'default',
  });

  expect((await settings(['set', 'agentDriver', 'argent', '--scope', 'machine'])).exitCode).toBe(0);
  expect(JSON.parse((await settings(['get', 'agentDriver', '--json'])).out[0] ?? '')).toMatchObject({
    value: 'argent',
    origin: 'machine',
  });

  expect((await settings(['set', 'agentDriver', 'agent-device', '--scope', 'workspace'])).exitCode).toBe(0);
  expect(JSON.parse((await settings(['get', 'agentDriver', '--json'])).out[0] ?? '')).toMatchObject({
    value: 'agent-device',
    origin: 'workspace',
    layers: { workspace: 'agent-device', machine: 'argent' },
  });

  expect(
    JSON.parse((await settings(['get', 'agentDriver', '--json'], { STIM_AGENT_DRIVER: 'argent' })).out[0] ?? ''),
  ).toMatchObject({
    value: 'argent',
    origin: 'env',
    env: { name: 'STIM_AGENT_DRIVER', value: 'argent' },
  });

  const badSet = await settings(['set', 'agentDriver', 'maestro', '--scope', 'workspace', '--json']);
  expect(badSet.exitCode).toBe(1);
  expect(JSON.parse(badSet.out[0] ?? '')).toMatchObject({ code: 'STIM_BAD_ARG' });

  const badEnv = await settings(['get', 'agentDriver', '--json'], { STIM_AGENT_DRIVER: 'maestro' });
  expect(badEnv.exitCode).toBe(1);
  expect(JSON.parse(badEnv.out[0] ?? '')).toMatchObject({ code: 'STIM_BAD_ARG' });
});
