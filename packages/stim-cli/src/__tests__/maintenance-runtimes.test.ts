import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { teardownUnavailableOwnedIosSim } from '../devices/teardown.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { parseSimRuntimeList, runtimeAssetBytes, type SimRuntimeRecord } from '../commands/gc/inventory.ts';
import { collectsEngineStore } from '../commands/gc.ts';
import { testContext } from './_context.ts';
import {
  deleteRuntimeAction,
  deleteUnavailableSimAction,
  goneRuntimeDyldCaches,
  planRuntimes,
  selectUnusedRuntimes,
} from '../stimd/passes/runtimes.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';

const assets = vi.hoisted(() => ({ kept: new Set<string>() }));
vi.mock('../commands/gc/inventory.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/gc/inventory.ts')>()),
  runtimeAssetDir: (build: string | null) => (build && assets.kept.has(build) ? `/assets/${build}.asset` : null),
}));

const runtime = (version: string, overrides: Partial<SimRuntimeRecord> = {}): SimRuntimeRecord => ({
  identifier: `IMG-${version}`,
  runtimeIdentifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}`,
  version,
  build: null,
  sizeBytes: 8e9,
  deletable: true,
  lastUsedAt: null,
  ...overrides,
});
const sim = (version: string) => ({ runtime: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}` });

test.each([
  { name: 'the only installed runtime stays', runtimes: [runtime('26.2')], sims: [], take: [] },
  {
    name: 'a runtime any simulator uses, a user one included, stays',
    runtimes: [runtime('26.2'), runtime('27.0')],
    sims: [sim('27.0')],
    take: ['IMG-26.2'],
  },
  {
    name: 'a runtime simctl does not mark deletable stays',
    runtimes: [runtime('26.2', { deletable: false }), runtime('27.0')],
    sims: [sim('27.0')],
    take: [],
  },
  {
    name: 'a runtime of the active Xcode SDK major version stays though no simulator uses it',
    runtimes: [
      runtime('26.2', { lastUsedAt: '2020-01-01T00:00:00Z' }),
      runtime('27.0', { lastUsedAt: '2020-01-01T00:00:00Z' }),
      runtime('18.6', { lastUsedAt: '2020-01-01T00:00:00Z' }),
    ],
    sims: [sim('18.6')],
    recent: { sdk: '27.1', since: Date.parse('2026-01-01T00:00:00Z') },
    take: ['IMG-26.2'],
  },
  {
    name: 'a runtime simctl records as used recently, or never, stays',
    runtimes: [runtime('26.2', { lastUsedAt: '2026-06-01T00:00:00Z' }), runtime('26.1'), runtime('27.0')],
    sims: [sim('27.0')],
    recent: { sdk: '27.0', since: Date.parse('2026-01-01T00:00:00Z') },
    take: [],
  },
  {
    name: 'under disk pressure a runtime simctl records no use of goes, and a recently used one stays',
    runtimes: [runtime('26.2', { lastUsedAt: '2026-06-01T00:00:00Z' }), runtime('26.1'), runtime('27.0')],
    sims: [sim('27.0')],
    recent: { sdk: '27.0', since: Date.parse('2026-01-01T00:00:00Z'), pressure: true },
    take: ['IMG-26.1'],
  },
  {
    name: 'a runtime a project pins with ios.runtime stays though no simulator uses it',
    runtimes: [runtime('26.2'), runtime('27.0')],
    sims: [sim('27.0')],
    pinned: ['26.2'],
    take: [],
  },
  {
    name: 'when no simulator uses any runtime the newest stays',
    runtimes: [runtime('27.0'), runtime('26.2'), runtime('26.10')],
    sims: [],
    take: ['IMG-26.2', 'IMG-26.10'],
  },
])('$name', ({ runtimes, sims, pinned = [], recent, take }) => {
  expect(selectUnusedRuntimes(runtimes, sims, pinned, recent).take.map((entry) => entry.identifier)).toEqual(take);
});

describe('deleting a runtime', () => {
  const calls: string[][] = [];
  let simsJson = '';
  let home = '';
  const image = (version: string) => ({
    identifier: `IMG-${version}`,
    runtimeIdentifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}`,
    version,
    deletable: true,
    sizeBytes: 8e9,
    lastUsedAt: '2020-01-01T00:00:00Z',
    platformIdentifier: 'com.apple.platform.iphonesimulator',
  });
  let runtimesJson = '';
  const device = (runtimeId: string, isAvailable = true) =>
    JSON.stringify({
      devices: {
        [runtimeId]: [{ udid: 'U1', name: 'My iPhone', state: 'Shutdown', deviceTypeIdentifier: 'x', isAvailable }],
      },
    });
  const unscoped = () => testContext({ env: { ...process.env, STIM_HOME: undefined } });
  const remove = (operation = unscoped(), level?: 2) =>
    deleteRuntimeAction(
      { kind: 'would-delete-runtime', target: 'IMG-26.2', bytes: 0, reason: '', ...(level ? { level } : {}) },
      operation,
    );

  beforeEach(() => {
    runtimesJson = JSON.stringify({ 'IMG-26.2': image('26.2'), 'IMG-27.0': image('27.0') });
    home = mkdtempSync(join(tmpdir(), 'stim-runtime-delete-'));
    vi.stubEnv('STIM_HOME', home);
    calls.length = 0;
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        if (args[1] === 'list') return simsJson;
        if (args[1] === 'runtime' && args[2] === 'list') return runtimesJson;
        return '';
      },
      runFileQuietAsync: async (file, args) => (file === 'xcrun' && args[0] === '--sdk' ? '27.1\n' : null),
    });
  });
  afterEach(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  test('runs simctl runtime delete for an unused image after listing again', async () => {
    simsJson = device('com.apple.CoreSimulator.SimRuntime.iOS-27-0');
    expect((await remove()).status).toBe('done');
    expect(calls).toContainEqual(['xcrun', 'simctl', 'runtime', 'delete', 'IMG-26.2']);
  });

  test.each<{ name: string; level?: 2; status: string }>([
    { name: 'keeps it outside disk pressure', status: 'kept' },
    { name: 'deletes it when disk pressure planned the deletion', level: 2, status: 'done' },
  ])('for an image simctl records no use of, $name', async ({ level, status }) => {
    runtimesJson = JSON.stringify({
      'IMG-26.2': { ...image('26.2'), lastUsedAt: undefined },
      'IMG-27.0': image('27.0'),
    });
    simsJson = device('com.apple.CoreSimulator.SimRuntime.iOS-27-0');
    expect((await remove(unscoped(), level)).status).toBe(status);
  });

  test.each([
    { name: 'a simulator started using it since the plan', available: true },
    { name: 'only an unavailable simulator uses it', available: false },
  ])('keeps an image when $name', async ({ available }) => {
    simsJson = device('com.apple.CoreSimulator.SimRuntime.iOS-26-2', available);
    expect(await remove()).toMatchObject({ status: 'kept', detail: '1 simulator uses it' });
    expect(calls.some((call) => call.includes('delete'))).toBe(false);
  });

  test('refuses from a scoped home and keeps the image', async () => {
    simsJson = device('com.apple.CoreSimulator.SimRuntime.iOS-27-0');
    expect((await remove(testContext())).status).toBe('kept');
    expect(calls).toEqual([]);
  });
});

describe('a runtime that dropped out of the registered images', () => {
  const ID = 'com.apple.CoreSimulator.SimRuntime.iOS-18-6';
  const image = (version: string, overrides: object = {}) => ({
    identifier: `IMG-${version}`,
    runtimeIdentifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}`,
    version,
    build: `B${version}`,
    deletable: true,
    sizeBytes: 8e9,
    lastUsedAt: '2020-01-01T00:00:00Z',
    platformIdentifier: 'com.apple.platform.iphonesimulator',
    ...overrides,
  });
  const operation = () => testContext({ env: { ...process.env, STIM_HOME: undefined } });
  const remove = () =>
    deleteRuntimeAction({ kind: 'would-delete-runtime', target: ID, bytes: 0, reason: '', level: 2 }, operation());
  let home = '';
  let changes: string[] = [];
  let registered: object[] = [];
  /** What `scan-and-mount` registers again. */
  let found: object[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-runtime-unregistered-'));
    vi.stubEnv('STIM_HOME', home);
    changes = [];
    registered = [image('27.0')];
    found = [image('18.6')];
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (_file, args) => {
        if (args[1] === 'list')
          return args[2] === 'runtimes'
            ? JSON.stringify({ runtimes: [{ identifier: ID, version: '18.6', buildversion: 'B18.6' }] })
            : JSON.stringify({ devices: {} });
        if (args[2] === 'list') return JSON.stringify(Object.fromEntries(Object.entries(registered)));
        changes.push(args.slice(2).join(' '));
        if (args[2] === 'scan-and-mount') registered = [...registered, ...found];
        return '';
      },
      runFileQuietAsync: async (file, args) => (file === 'xcrun' && args[0] === '--sdk' ? '27.1\n' : null),
    });
  });
  afterEach(() => {
    assets.kept.clear();
    resetExecutor();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  test('is registered once, checked again and deleted by its image', async () => {
    expect(await remove()).toMatchObject({ status: 'done', bytes: 8e9 });
    expect(changes).toEqual(['scan-and-mount', 'delete IMG-18.6']);
  });

  test('stays when the image simctl registers may not be deleted', async () => {
    found = [image('18.6', { deletable: false })];
    expect(await remove()).toMatchObject({ status: 'kept', detail: 'simctl does not mark it deletable' });
    expect(changes).toEqual(['scan-and-mount']);
  });

  describe.skipIf(process.platform !== 'darwin')('in the next pass', () => {
    const plan = () => planRuntimes(operation(), { pressure: 2 });
    const targets = async () => (await plan()).actions.map(({ target }) => target);

    test('is not deleted again when macOS kept its files, which count as nothing freed', async () => {
      expect(await targets()).toEqual([ID]);
      assets.kept.add('B18.6');
      const removed = remove();
      await vi.waitFor(() => expect(changes).toContain('delete IMG-18.6'));
      vi.setSystemTime(Date.now() + 60_000);
      expect(await removed).toMatchObject({
        status: 'done',
        bytes: 0,
        detail: expect.stringContaining('macOS kept its files'),
      });
      expect(await targets()).toEqual([]);
    });

    test('is not scanned for again when simctl could not register it', async () => {
      found = [];
      expect(await remove()).toMatchObject({ status: 'kept', detail: expect.stringContaining('did not register it') });
      expect(await targets()).toEqual([]);
    });
  });
});

describe('an owned simulator whose runtime is gone', () => {
  const calls: string[][] = [];
  let home = '';
  const listing = (name: string, available: boolean) =>
    JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
          { udid: 'U1', name, state: 'Shutdown', deviceTypeIdentifier: 'x', isAvailable: available },
        ],
      },
    });
  let simsJson = '';
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-runtimes-'));
    vi.stubEnv('STIM_HOME', home);
    calls.length = 0;
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        return args[1] === 'list' ? simsJson : '';
      },
    });
  });
  afterEach(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  test.each([
    { name: 'is deleted when this home created it', ledger: true, available: false, deleted: true },
    { name: 'stays when a person created it', ledger: false, available: false, deleted: false },
    { name: 'stays while its runtime is installed', ledger: true, available: true, deleted: false },
  ])('$name', async ({ ledger, available, deleted }) => {
    simsJson = listing('stim-app (iPhone 17 26.2)', available);
    if (ledger) recordCreatedDevice('ios', 'U1');
    const outcome = await teardownUnavailableOwnedIosSim('U1');
    expect(outcome.status === 'torn-down').toBe(deleted);
    expect(calls.some((call) => call.join(' ') === 'xcrun simctl delete U1')).toBe(deleted);
  });
});

describe.skipIf(process.platform !== 'darwin')('planning runtime cleanup', () => {
  let home = '';
  let projects = '';
  const image = (version: string) => ({
    identifier: `IMG-${version}`,
    runtimeIdentifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}`,
    version,
    deletable: true,
    sizeBytes: 8e9,
    lastUsedAt: '2020-01-01T00:00:00Z',
    platformIdentifier: 'com.apple.platform.iphonesimulator',
  });
  const plan = () => planRuntimes(testContext({ env: { ...process.env, STIM_HOME: undefined } }));
  const planned = async () => (await plan()).actions.map((action) => action.target);

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-runtime-plan-')));
    projects = realpathSync(mkdtempSync(join(tmpdir(), 'stim-runtime-projects-')));
    vi.stubEnv('STIM_HOME', home);
    saveConfig({ version: 2, projects: {}, repos: {} });
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (_file, args) =>
        args[1] === 'list'
          ? JSON.stringify({ devices: {} })
          : args[1] === 'runtime'
            ? JSON.stringify({ 'IMG-26.2': image('26.2'), 'IMG-27.0': image('27.0') })
            : '',
      runFileQuietAsync: async (file, args) => (file === 'xcrun' && args[0] === '--sdk' ? '27.1\n' : null),
    });
  });
  afterEach(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(projects, { recursive: true, force: true });
  });

  test('plans the unused runtime of another major version when every project resolves', async () => {
    upsertProject(join(projects, 'app'), {});
    mkdirSync(join(projects, 'app'), { recursive: true });
    expect(await planned()).toEqual(['IMG-26.2']);
  });

  test.each([
    {
      name: 'a project on a volume that is not mounted',
      setup: () => upsertProject('/Volumes/stim-test-not-mounted/app', {}),
    },
    {
      name: 'a project whose .stim.json cannot be parsed',
      setup: () => {
        const app = join(projects, 'broken');
        mkdirSync(app, { recursive: true });
        writeFileSync(join(app, '.stim.json'), '{ not json');
        upsertProject(app, {});
      },
    },
  ])('deletes no runtime while $name could pin one', async ({ setup }) => {
    setup();
    const result = await plan();
    expect(result.actions).toEqual([]);
    expect(result.blocked).toEqual([expect.stringContaining('settings can be read')]);
  });

  test.each<{ level: 2 | 3 | undefined; usedDaysAgo: number; planned: string[] }>([
    { level: undefined, usedDaysAgo: 10, planned: [] },
    { level: undefined, usedDaysAgo: 15, planned: ['IMG-26.2'] },
    { level: 2, usedDaysAgo: 2, planned: [] },
    { level: 2, usedDaysAgo: 4, planned: ['IMG-26.2'] },
    { level: 3, usedDaysAgo: 0.5, planned: [] },
    { level: 3, usedDaysAgo: 2, planned: ['IMG-26.2'] },
  ])(
    'scales runtime staleness with pressure ($level): used $usedDaysAgo days ago -> $planned',
    async ({ level, usedDaysAgo, planned: expected }) => {
      vi.stubEnv('STIM_MAINTENANCE_OLDER_THAN_DAYS', '3');
      const lastUsedAt = new Date(Date.now() - usedDaysAgo * 86_400_000).toISOString();
      setExecutor({
        ...getExecutor(),
        runFileAsync: async (_file, args) =>
          args[1] === 'list'
            ? JSON.stringify({ devices: {} })
            : args[1] === 'runtime'
              ? JSON.stringify({
                  'IMG-26.2': { ...image('26.2'), lastUsedAt },
                  'IMG-27.0': { ...image('27.0'), lastUsedAt },
                  'IMG-28.0': { ...image('28.0'), lastUsedAt: new Date().toISOString() },
                })
              : '',
        runFileQuietAsync: async (file, args) => (file === 'xcrun' && args[0] === '--sdk' ? '27.1\n' : null),
      });
      const result = await planRuntimes(
        testContext({ env: { ...process.env, STIM_HOME: undefined } }),
        level ? { pressure: level } : {},
      );
      expect(result.actions.map((action) => action.target)).toEqual(expected);
    },
  );

  test('falls back to runtime disk image mtime when simctl omits lastUsedAt', async () => {
    const oldImg = join(projects, 'old-runtime.dmg');
    const newImg = join(projects, 'new-runtime.dmg');
    writeFileSync(oldImg, 'old');
    writeFileSync(newImg, 'new');
    const oldAt = new Date(Date.now() - 20 * 86_400_000);
    utimesSync(oldImg, oldAt, oldAt);
    const parsed = parseSimRuntimeList(
      JSON.stringify({
        'IMG-18.3': {
          ...image('18.3'),
          lastUsedAt: undefined,
          parentImagePath: oldImg,
        },
        'IMG-18.6': {
          ...image('18.6'),
          lastUsedAt: undefined,
          parentImagePath: newImg,
        },
        'IMG-27.0': {
          ...image('27.0'),
          lastUsedAt: new Date().toISOString(),
        },
      }),
    );
    const { take, kept } = selectUnusedRuntimes(parsed, [], [], {
      sdk: '27.1',
      since: Date.now() - 14 * 86_400_000,
      days: 14,
    });
    expect(take.map((entry) => entry.identifier)).toEqual(['IMG-18.3']);
    expect(kept.find((entry) => entry.runtime.identifier === 'IMG-18.6')?.reason).toMatch(/within 14 days/);
  });

  test('keeps every runtime while maintenance.olderThanDays is 0', async () => {
    vi.stubEnv('STIM_MAINTENANCE_OLDER_THAN_DAYS', '0');
    expect(await planned()).toEqual([]);
  });
});

test('an unavailable simulator a registered workspace records is left to that workspace', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-unavailable-ws-')));
  vi.stubEnv('STIM_HOME', home);
  try {
    upsertProject(join(home, 'app'), { platforms: { ios: { deviceUdid: 'U1', owned: true } } });
    const outcome = await deleteUnavailableSimAction({
      kind: 'would-delete-unavailable-sim',
      target: 'U1',
      bytes: 0,
      reason: '',
    });
    expect(outcome).toMatchObject({ status: 'kept', detail: 'a registered workspace records it as its simulator' });
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

describe('the shared engine store', () => {
  let root = '';
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-engine-scope-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test.each([
    { name: 'the default home collects it', scoped: false, inside: false, collects: true },
    { name: 'a scoped home leaves a store outside it', scoped: true, inside: false, collects: false },
    { name: 'a scoped home collects a store inside it', scoped: true, inside: true, collects: true },
  ])('$name', ({ scoped, inside, collects }) => {
    const home = join(root, 'home');
    const store = inside ? join(home, 'engine') : join(root, 'shared', 'engine');
    mkdirSync(store, { recursive: true });
    mkdirSync(home, { recursive: true });
    expect(collectsEngineStore(scoped ? { STIM_HOME: home } : {}, store, home)).toBe(collects);
  });
});

describe('runtimes simctl cannot delete', () => {
  let root = '';
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-runtime-assets-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('an unregistered runtime is sized from the MobileAsset that names its build', () => {
    for (const [hash, build] of [
      ['a1', '22G86'],
      ['b2', '23F77'],
    ]) {
      mkdirSync(join(root, `${hash}.asset`, 'AssetData'), { recursive: true });
      writeFileSync(
        join(root, `${hash}.asset`, 'Info.plist'),
        `<plist><dict><key>MobileAssetProperties</key><dict><key>Build</key>\n<string>${build}</string></dict></dict></plist>`,
      );
      writeFileSync(
        join(root, `${hash}.asset`, 'AssetData', 'runtime.dmg'),
        Buffer.alloc(build === '22G86' ? 65_536 : 1),
      );
    }
    expect(runtimeAssetBytes('22G86', root)).toBeGreaterThanOrEqual(65_536);
    expect(runtimeAssetBytes('21A1', root)).toBeNull();
  });

  test('reports the dyld caches of runtimes that are no longer installed', () => {
    const host = join(root, '26A428');
    for (const name of [
      'com.apple.CoreSimulator.SimRuntime.iOS-18-6.22G86',
      'com.apple.CoreSimulator.SimRuntime.iOS-17-5.21F79',
      'inc',
    ])
      mkdirSync(join(host, name), { recursive: true });
    const installed = runtime('18.6', {
      runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-6',
      build: '22G86',
    });
    expect(goneRuntimeDyldCaches([installed], root)).toEqual([
      join(host, 'com.apple.CoreSimulator.SimRuntime.iOS-17-5.21F79'),
    ]);
  });
});
