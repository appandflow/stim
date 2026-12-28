import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { checkStorage, loadConfig, type MaintenanceSize } from '@stim-cli/core/state';
import { createStim } from '../api.ts';
import { deleteGcItem } from '../commands/gc/item.ts';
import { discoverCachesAsync } from '../cache/caches.ts';
import { register } from '../cache/cache-manifest.ts';
import { storageDirectoryFindings } from '../diagnostics/doctor-storage.ts';
import { withNativeBuildRun } from '../engine/native-run.ts';
import { diskPressurePaths, measureSizes } from '../stimd/passes/measure.ts';
import { reviveDeps } from '../commands/revive.ts';
import { withSccache } from '../engine/sccache.ts';
import { resolveCcache } from '../engine/ccache.ts';
import { temporaryRoot } from '../temporary.ts';
import { executeAction } from '../stimd/passes/act.ts';
import { plannedMaintenance } from '../stimd/passes/preview.ts';
import { planSweep } from '../stimd/passes/sweep.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { nativeAndroidCache } from '../integrations/native-android-cache.ts';
import { planCachedBuild } from '../commands/build-plan.ts';
import { testContext } from './_context.ts';
import { makeExecutor } from './_factories.ts';
import { writeNativeXcodeProject } from './_native-xcode-project.ts';
import { entryDir, storeBuild } from '../cache/build-cache.ts';
import { mutateSetting } from '../workspace/settings-write.ts';
import { killStimdUnder } from '../../../../vitest.kill-run-processes.ts';

const execute = promisify(execFile);
const cli = join(import.meta.dirname, '../../bin/stim.mjs');

let scratch: string;
let home: string;
let app: string;
let disk: string;
let root: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-storage-cli-')));
  home = join(scratch, 'home');
  app = join(scratch, 'app');
  disk = join(scratch, 'disk');
  root = join(disk, 'stim-storage');
  for (const dir of [home, app, disk]) mkdirSync(dir);
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ name: 'app', private: true, dependencies: { 'react-native': '0.82.0' } }),
  );
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_BUILD_CACHE', undefined);
  vi.stubEnv('STIM_METRO_CACHE', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (process.platform !== 'win32') killStimdUnder(scratch);
  rmSync(scratch, { recursive: true, force: true });
});

const settings = () => createStim({ projectRoot: app, home, env: process.env });
const configured = () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).storage?.dir;

test('settings set prepares the directory, and refuses one that is not there without changing the setting', async () => {
  await settings().setSetting('storage.dir', disk);
  expect(configured()).toBe(disk);
  expect(existsSync(join(root, 'stim-storage.json'))).toBe(true);

  const missing = join(scratch, 'missing');
  await expect(settings().setSetting('storage.dir', missing)).rejects.toMatchObject({
    code: 'STIM_STORAGE_UNAVAILABLE',
    remedy: expect.stringContaining('storage.dir is unchanged'),
  });
  expect(configured()).toBe(disk);
  expect(existsSync(missing)).toBe(false);

  const refused = join(scratch, 'refused');
  mkdirSync(refused);
  const beforeWrite = () => {
    throw new Error('not admitted');
  };
  await expect(settings().setSetting('storage.dir', refused, { beforeWrite })).rejects.toThrow('not admitted');
  expect(readdirSync(refused)).toEqual([]);
});

test('the build worker root follows storage.dir until the user names another one', async () => {
  const next = join(scratch, 'next');
  mkdirSync(next);
  const workerRoot = () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).server?.workerRoot;
  const notes: string[] = [];
  const set = async (dir: string) => {
    notes.length = 0;
    await mutateSetting(
      { action: 'set', key: 'storage.dir', value: dir },
      { cwd: app, env: process.env, note: (line) => notes.push(line) },
    );
    return notes.join('\n');
  };
  for (const dir of [disk, next]) {
    const stored = join(dir, 'stim-storage', 'build-worker');
    expect(await set(dir)).toContain(`server.workerRoot is now ${stored}, which starts empty`);
    expect(workerRoot()).toBe(stored);
  }
  await settings().unsetSetting('storage.dir');
  expect([configured(), workerRoot()]).toEqual([undefined, undefined]);

  const chosen = join(scratch, 'chosen');
  await settings().setSetting('server.workerRoot', chosen);
  expect(await set(disk)).not.toMatch(/worker/);
  expect(workerRoot()).toBe(chosen);
  await settings().unsetSetting('storage.dir');
  expect(workerRoot()).toBe(chosen);
});

// A FIFO without a writer holds a read as macOS holds one of a volume until a person answers its dialog.
test.skipIf(process.platform === 'win32')(
  'an operation that needs no storage does not wait for its check',
  async () => {
    mkdirSync(root);
    expect(spawnSync('mkfifo', [join(root, 'stim-storage.json')]).status).toBe(0);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
    const started = performance.now();
    await settings().identity();
    expect(performance.now() - started).toBeLessThan(5000);
    expect(await checkStorage({ fresh: true })).toMatchObject({ message: expect.stringContaining('did not answer') });
  },
  30_000,
);

test('one-shot status names the reason, in text and in JSON', async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
  const env = { ...process.env, HOME: scratch, STIM_ENGINE_ROOT: join(home, 'engine'), CI: '1' };
  const status = async (...args: string[]) =>
    (await execute(process.execPath, [cli, 'status', ...args], { cwd: app, env })).stdout;
  expect(await status()).toMatch(/storage: .*is missing/);
  expect(JSON.parse(await status('--json'))).toMatchObject({
    storage: { dir: disk, problem: expect.stringContaining('is missing') },
  });
}, 60_000);

test('cleanup and disk pressure leave the directory alone while it is unavailable, and use it again after', async () => {
  await createStim({ projectRoot: app, home, env: process.env }).setSetting('storage.dir', disk);
  const cache = join(root, 'compilation-cache.noindex');
  for (const dir of [cache, join(root, 'cache', 'sccache.noindex'), join(root, 'build-cache')]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'entry'), 'cached');
  }
  register({ dir: cache, name: 'Xcode compilation cache', prune: 'atomic' });
  const seen = async () => ({
    pressure: diskPressurePaths(loadConfig()).filter((path) => path.startsWith(root)),
    caches: (await discoverCachesAsync()).map(({ dir }) => dir).filter((dir) => dir.startsWith(root)),
    sizes: (await measureSizes(Date.now(), () => {})).map(({ dir }) => dir).filter((dir) => dir.startsWith(root)),
    findings: (await storageDirectoryFindings()).map(({ code }) => code),
  });
  const maintenance = resolveMaintenanceSettings();
  const saved = async () =>
    (
      await planSweep({
        settings: maintenance,
        sizes: [],
        protectedRoot: app,
        pinned: () => false,
        now: Date.now(),
        devices: false,
      })
    ).actions
      .filter(({ kind }) => kind === 'would-unregister-cache')
      .map(({ dir }) => dir);
  const unregister = { kind: 'would-unregister-cache', target: cache, dir: cache, bytes: 0, reason: '' } as const;
  await checkStorage({ fresh: true });
  expect(await saved()).toEqual([]);
  const available = await seen();
  expect(available).toMatchObject({
    pressure: [join(root, 'build-worker'), root, join(root, 'metro-cache.noindex')],
    caches: [cache, join(root, 'cache', 'sccache.noindex')],
    findings: [],
  });
  expect(available.sizes).toEqual(
    expect.arrayContaining([cache, join(root, 'cache', 'sccache.noindex'), join(root, 'build-cache')]),
  );

  const marker = join(root, 'stim-storage.json');
  rmSync(marker);
  await checkStorage({ fresh: true });
  expect(await seen()).toEqual({ pressure: [], caches: [], sizes: [], findings: ['storage-unavailable'] });
  expect(await deleteGcItem({ kind: 'cache', dir: cache })).toMatchObject({
    refusal: { code: 'STIM_STORAGE_UNAVAILABLE' },
  });
  rmSync(cache, { recursive: true });
  expect(await saved()).toEqual([]);
  expect(await executeAction(unregister, { settings: maintenance, protectedRoot: app })).toMatchObject({
    status: 'kept',
  });

  writeFileSync(marker, '{}');
  await checkStorage({ fresh: true });
  expect(await saved()).toEqual([cache]);
  mkdirSync(cache);
  writeFileSync(join(cache, 'entry'), 'cached');
  expect(await seen()).toEqual(available);
});

test.each([
  ['start', '--json'],
  ['start', '--reset-cache', '--json'],
  ['ios', '--json'],
  ['android', '--json'],
])(
  'stim %s %s refuses while the directory is unavailable and writes no cache to the home',
  async (...args) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
    const env = { ...process.env, HOME: scratch, STIM_ENGINE_ROOT: join(home, 'engine'), CI: '1' };
    const run = await execute(process.execPath, [cli, ...args], { cwd: app, env }).then(
      () => assert.fail('the run did not refuse'),
      (error: { stdout: string; stderr: string }) => error,
    );
    expect(run.stdout + run.stderr).toContain('STIM_STORAGE_UNAVAILABLE');
    expect(run.stdout + run.stderr).toContain('Connect the disk that holds it');
    for (const name of ['build-cache', 'metro-cache.noindex', 'compilation-cache.noindex', 'ccache.noindex'])
      expect(existsSync(join(home, name))).toBe(false);
    expect(existsSync(root)).toBe(false);
  },
  60_000,
);

test('a build plan reports the directory instead of a cache miss', async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
  const lookup = {
    root: app,
    platform: 'ios',
    slot: 'default',
    projectKey: app,
    isExpo: false,
    fingerprint: 'f',
    sources: [],
    cacheKey: 'key',
    cachePolicy: { read: true, remote: false },
    expoRemote: null,
    providerConfig: null,
  } as const;
  await expect(
    planCachedBuild({ ...lookup, sources: [] }, { ...DEFAULT_DEPS, note: () => {}, planPrebuild: () => 'none' }),
  ).rejects.toMatchObject({ code: 'STIM_STORAGE_UNAVAILABLE', remedy: expect.any(String) });
});

test('the first API plan of a process finds an app in the directory', async () => {
  await settings().setSetting('storage.dir', disk);
  const native = join(scratch, 'native');
  mkdirSync(native);
  writeNativeXcodeProject(native);
  const plans = () => createStim({ projectRoot: native, home, env: process.env }).plan({ platform: 'ios' });
  setExecutor(
    makeExecutor({
      runFileAsync: async (file) => {
        if (file === 'git') throw new Error('Fixture is not a Git checkout.');
        return 'Fixture toolchain';
      },
    }),
  );
  try {
    const plan = await plans();
    expect(plan).toMatchObject({ cacheHit: false, cacheKey: expect.any(String) });
    assert(plan.cacheKey);
    const cached = join(entryDir('ios', plan.cacheKey), 'Fixture.app');
    expect(cached).toContain(root);
    mkdirSync(cached, { recursive: true });
    writeFileSync(join(cached, 'Fixture'), 'fixture');
    expect(await plans()).toMatchObject({ cacheHit: 'local' });
  } finally {
    resetExecutor();
  }
});

test('storing a finished build checks the disk before it touches the cache folder', async () => {
  await settings().setSetting('storage.dir', disk);
  await checkStorage({ fresh: true });
  const built = join(scratch, 'Fixture.app');
  mkdirSync(built);
  writeFileSync(join(built, 'Fixture'), 'fixture');
  rmSync(root, { recursive: true });
  const android = nativeAndroidCache('sdk', null, () => null);
  const target = { projectRoot: app, platform: 'android', key: 'key', sourcePath: built, overwrite: true } as const;
  for (const store of [
    () => storeBuild('ios', 'key', built),
    () => android.store({ ...target, signal: new AbortController().signal }),
  ])
    await expect(store()).rejects.toMatchObject({ code: 'STIM_STORAGE_UNAVAILABLE' });
  expect(existsSync(root)).toBe(false);
  expect(existsSync(join(home, 'caches.json'))).toBe(false);
  await expect(storeBuild('ios', 'key', built, join(scratch, 'elsewhere'))).resolves.toContain('Fixture.app');
});

test('maintenance planning drops the saved size of a cache in an unavailable directory', async () => {
  await settings().setSetting('storage.dir', disk);
  const dir = join(root, 'compilation-cache.noindex');
  mkdirSync(dir, { recursive: true });
  const size: MaintenanceSize = {
    name: 'Xcode compilation cache',
    category: 'compilation-cache',
    dir,
    bytes: 2 ** 40,
    measuredAt: 1,
  };
  const planned = async () => {
    const plan = await plannedMaintenance([size], { ...resolveMaintenanceSettings(), swiftCompilationCacheMaxGb: 1 });
    return [...plan.actions, ...plan.blocked, ...plan.skips];
  };
  await checkStorage({ fresh: true });
  expect(await planned()).not.toEqual([]);
  rmSync(join(root, 'stim-storage.json'));
  await checkStorage({ fresh: true });
  expect(await planned()).toEqual([]);
});

test('any other native build refuses before it starts', async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
  const build = vi.fn<() => Promise<void>>(async () => {});
  const context = testContext({ home, projectRoot: app, cwd: app, env: process.env });
  await expect(
    withNativeBuildRun(context, app, { command: 'build', platform: 'ios' }, build, { write: () => {} }),
  ).rejects.toMatchObject({ code: 'STIM_STORAGE_UNAVAILABLE' });
  expect(build).not.toHaveBeenCalled();
});

test('work that keeps nothing in the directory goes on without it', async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
  const run = async (env: NodeJS.ProcessEnv) => env;
  const cargo = { CARGO_HOME: join(home, 'cargo') };
  const bucket = { ...cargo, SCCACHE_BUCKET: 'cache' };
  setExecutor({ ...getExecutor(), findExecutable: () => '/bin/sccache', runFileQuietAsync: async () => null });
  try {
    await expect(withSccache(app, cargo, run)).rejects.toMatchObject({ code: 'STIM_STORAGE_UNAVAILABLE' });
    await expect(withSccache(app, { ...cargo, RUSTC_WRAPPER: '' }, run)).resolves.toBeDefined();
    await expect(withSccache(app, bucket, run)).resolves.toMatchObject(bucket);
  } finally {
    resetExecutor();
  }
  expect(resolveCcache({ root: app, lookup: () => null, onNote: () => {} })).toBeNull();
  expect(existsSync(temporaryRoot(app))).toBe(true);
});

test.each(process.platform === 'darwin' ? (['ios', 'android'] as const) : (['android'] as const))(
  'a relaunch of an installed %s app is not refused',
  async (platform) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
    const context = testContext({ home, projectRoot: app, cwd: app, env: process.env });
    const run = (installedApp: { appId: string; kind: 'embedded-js' } | null) =>
      reviveDeps(context).run(platform, app, {
        slot: 'default',
        expectedDevice: 'gone',
        configuration: null,
        installedApp,
        recordedBuild: null,
      });
    expect(await run(null)).toMatchObject({ ok: false, error: { code: 'STIM_STORAGE_UNAVAILABLE' } });
    const relaunch = await run({ appId: 'com.example.app', kind: 'embedded-js' });
    expect(relaunch).toMatchObject({ ok: false, error: { code: expect.not.stringContaining('STORAGE') } });
  },
);
