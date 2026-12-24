import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildCacheRoot, metroCacheRoot } from '../index.ts';
import {
  buildWorkerRoot,
  checkStorage,
  externalHome,
  prepareStorage,
  requireStorage,
  sharedCcache,
  sharedCompilationCache,
  sharedSccache,
  storageBlocked,
  storageStatus,
  StorageUnavailableError,
} from '../state/index.ts';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof childProcess>();
  return { ...actual, spawn: vi.fn<typeof actual.spawn>(actual.spawn) };
});
const spawned = vi.mocked(childProcess.spawn);

let scratch: string;
let home: string;
let disk: string;
let root: string;
let marker: string;
const configure = (config: unknown) => writeFileSync(join(home, 'config.json'), JSON.stringify(config));

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-storage-')));
  home = join(scratch, 'home');
  disk = join(scratch, 'disk');
  root = join(disk, 'stim-storage');
  marker = join(root, 'stim-storage.json');
  mkdirSync(home);
  mkdirSync(disk);
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_BUILD_CACHE', undefined);
  vi.stubEnv('STIM_METRO_CACHE', undefined);
  spawned.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

const roots = {
  build: () => buildCacheRoot(),
  metro: () => metroCacheRoot(),
  compilation: sharedCompilationCache,
  ccache: sharedCcache,
  sccache: sharedSccache,
};
const resolved = () => Object.fromEntries(Object.entries(roots).map(([name, read]) => [name, read()]));
const layout = (dir: string) => ({
  build: join(dir, 'build-cache'),
  metro: join(dir, 'metro-cache.noindex'),
  compilation: join(dir, 'compilation-cache.noindex'),
  ccache: join(dir, 'ccache.noindex'),
  sccache: join(dir, 'cache', 'sccache.noindex'),
});
const refused = () =>
  Object.values(roots).filter((read) => {
    try {
      read();
      return false;
    } catch (error) {
      return error instanceof StorageUnavailableError;
    }
  }).length;
const ALL = Object.keys(roots).length;

test('without storage.dir every folder stays in the home and a check starts no process', async () => {
  expect(resolved()).toEqual(layout(home));
  expect(await checkStorage({ fresh: true })).toBeNull();
  expect(storageStatus()).toBeNull();
  await expect(requireStorage()).resolves.toBeUndefined();
  expect(spawned).not.toHaveBeenCalled();
});

test('no default path is given out unless the last check of the directory passed', async () => {
  configure({ storage: { dir: disk } });
  mkdirSync(join(home, 'compilation-cache'));
  expect(refused()).toBe(ALL);
  expect(await checkStorage()).toMatchObject({ remedy: expect.stringContaining('Ask the user before you change') });
  expect(refused()).toBe(ALL);
  await prepareStorage(disk);
  await requireStorage();
  expect(resolved()).toEqual(layout(root));
  rmSync(marker);
  await expect(requireStorage()).rejects.toMatchObject({
    code: 'STIM_STORAGE_UNAVAILABLE',
    remedy: expect.stringContaining('Connect the disk'),
  });
  expect(refused()).toBe(ALL);
});

test('a setting for one folder wins, and is given out without a check', () => {
  configure({ storage: { dir: disk }, caches: { buildCache: '/b', metroCache: '/m' } });
  expect(buildCacheRoot()).toBe('/b');
  expect(metroCacheRoot()).toBe('/m');
  expect(sharedCcache).toThrow(StorageUnavailableError);
});

test('a pass of one directory does not cover the next one', async () => {
  const other = join(scratch, 'other');
  mkdirSync(other);
  await prepareStorage(disk);
  configure({ storage: { dir: disk } });
  await requireStorage();
  configure({ storage: { dir: other } });
  expect(refused()).toBe(ALL);
  expect(storageBlocked(join(root, 'build-cache'))).toBe(true);
  expect(await checkStorage()).not.toBeNull();
  await prepareStorage(other);
  await requireStorage();
  expect(resolved()).toEqual(layout(join(other, 'stim-storage')));
  expect(storageBlocked(join(root, 'build-cache'))).toBe(true);
});

test.each([{ storage: { dir: 'relative' } }, { storage: { dir: 3 } }, { storage: 'disk' }])(
  'an invalid setting is refused, never replaced by the home: %j',
  async (config) => {
    configure(config);
    expect(refused()).toBe(ALL);
    expect(await checkStorage()).toMatchObject({ message: expect.stringContaining('storage.dir cannot be used') });
    expect(spawned).not.toHaveBeenCalled();
  },
);

test('a config that cannot be read is refused, never replaced by the home, and a missing one is unset', async () => {
  expect(resolved()).toMatchObject({ build: join(home, 'build-cache') });
  writeFileSync(join(home, 'config.json'), '{ "storage"');
  expect(refused()).toBe(ALL);
  expect(await checkStorage()).toMatchObject({ message: expect.stringContaining('cannot be read') });
  rmSync(join(home, 'config.json'));
  mkdirSync(join(home, 'config.json'));
  expect(refused()).toBe(ALL);
});

test('a build worker root in the directory is refused with it, and storage.dir alone does not move the root', async () => {
  await prepareStorage(disk);
  configure({ storage: { dir: disk } });
  expect(buildWorkerRoot()).toBe(join(home, 'build-worker'));
  configure({ storage: { dir: disk }, server: { workerRoot: join(root, 'build-worker') } });
  expect(buildWorkerRoot()).toBe(join(root, 'build-worker'));
  rmSync(marker);
  await checkStorage({ fresh: true });
  expect(() => buildWorkerRoot()).toThrow(StorageUnavailableError);
  const workerRoot = join(scratch, 'worker');
  configure({ storage: { dir: disk }, server: { workerRoot } });
  expect(buildWorkerRoot()).toBe(workerRoot);
});

test('the Stim home of an offloaded build uses the files in its own area', () => {
  const area = join(root, 'build-worker', 'client', 'repos', 'app');
  vi.stubEnv('STIM_HOME', join(area, 'home'));
  expect(storageBlocked(join(area, 'home', 'build-cache', 'App.app'))).toBe(false);
  expect(storageBlocked(join(area, 'src', 'ios', 'build', 'App.app'))).toBe(false);
  expect(storageBlocked(join(root, 'build-cache', 'App.app'))).toBe(true);
});

test('only a prepare makes the folder, and never the directory itself', async () => {
  configure({ storage: { dir: disk } });
  await checkStorage();
  expect(existsSync(root)).toBe(false);
  expect(await prepareStorage(disk)).toBeNull();
  expect(existsSync(marker)).toBe(true);
  const unmounted = join(scratch, 'unmounted');
  expect(await prepareStorage(unmounted)).not.toBeNull();
  expect(existsSync(unmounted)).toBe(false);
});

test('a saved path is judged by its text alone, and its canonical form is usable too', async () => {
  const link = join(scratch, 'link');
  symlinkSync(disk, link, 'junction');
  await prepareStorage(disk);
  configure({ storage: { dir: link } });
  const saved = [join(link, 'stim-storage', 'build-cache'), join(root, 'build-cache')];
  expect(saved.map((path) => storageBlocked(path))).toEqual([false, false]);
  rmSync(marker);
  await checkStorage({ fresh: true });
  expect(saved.map((path) => storageBlocked(path))).toEqual([true, true]);
  expect([home, `${root}-other`].map((path) => storageBlocked(path))).toEqual([false, false]);
});

test('a storage directory that is itself named stim-storage has usable saved paths', async () => {
  mkdirSync(root);
  await prepareStorage(root);
  configure({ storage: { dir: root } });
  await requireStorage();
  expect(storageBlocked(join(root, 'stim-storage', 'build-cache'))).toBe(false);
  expect(storageBlocked(join(root, 'build-cache'))).toBe(true);
});

test('a check that cannot start is a problem like any other', async () => {
  configure({ storage: { dir: `${disk}\0` } });
  expect(await checkStorage()).toMatchObject({ code: 'STIM_STORAGE_UNAVAILABLE' });
  configure({ storage: { dir: disk } });
  await prepareStorage(disk);
  expect(await checkStorage()).toBeNull();
});

test('a watch checks at every tick, also when the last check ended just after the tick before', async () => {
  await prepareStorage(disk);
  configure({ storage: { dir: disk } });
  spawned.mockClear();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.resetModules();
  const watching = await import('../state/storage.ts');
  watching.watchStorage();
  watching.watchStorage();
  vi.setSystemTime(Date.now() + 100);
  await vi.waitFor(() => expect(watching.storageStatus()?.problem).toBeNull(), 5000);
  vi.advanceTimersByTime(30_000);
  expect(spawned).toHaveBeenCalledTimes(2);
  await watching.checkStorage({ fresh: true });
});

/** What the first `buildCacheRoot()` of a new process gives, without an `await` before it, and how long it took. */
function firstUse(before = ''): { answer: string; ms: number } {
  const module = (path: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, path)).href);
  const script = `
import { buildCacheRoot } from ${module('../index.ts')};
import { watchStorage } from ${module('../state/index.ts')};
${before}
const started = performance.now();
let answer;
try {
  answer = buildCacheRoot();
} catch (error) {
  answer = error.code + ': ' + error.message;
}
console.log(JSON.stringify({ answer, ms: performance.now() - started }));
process.exit();`;
  const run = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  expect(run.stderr).toBe('');
  return JSON.parse(run.stdout);
}

test('the first synchronous use in a process checks the directory itself', async () => {
  configure({ storage: { dir: disk } });
  expect(firstUse().answer).toContain('is missing or has no stim-storage folder');
  await prepareStorage(disk);
  expect(firstUse().answer).toBe(join(root, 'build-cache'));
});

describe.skipIf(process.platform === 'win32')('a read that never returns (POSIX fifo)', () => {
  const hold = () => {
    mkdirSync(root, { recursive: true });
    expect(childProcess.spawnSync('mkfifo', [marker]).status).toBe(0);
  };
  const release = () => {
    rmSync(marker);
    writeFileSync(marker, '{}');
  };

  test('is ended at the limit with its pipe, and the directory recovers', async () => {
    hold();
    configure({ storage: { dir: disk } });
    expect(await checkStorage({ timeoutMs: 1000 })).toMatchObject({
      message: expect.stringContaining('did not answer within 1 s'),
    });
    expect(spawned.mock.results).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ killed: true }) }),
    ]);
    const child = spawned.mock.results[0]?.value;
    assert(child instanceof childProcess.ChildProcess);
    expect(child.stdout?.destroyed).toBe(true);
    release();
    expect(await checkStorage({ fresh: true })).toBeNull();
    expect(refused()).toBe(0);
  });

  test('refuses the first synchronous use within the limit, and at once in a process that watches', () => {
    hold();
    configure({ storage: { dir: disk } });
    const { answer, ms } = firstUse();
    expect(answer).toMatch(/^STIM_STORAGE_UNAVAILABLE: .* did not answer within 10 s/);
    expect(ms).toBeLessThan(12_000);
    const watching = firstUse('watchStorage();');
    expect(watching.answer).toContain('is still being checked');
    expect(watching.ms).toBeLessThan(1000);
  }, 30_000);

  test('a pass holds while a newer check is out, and the check runs by itself', async () => {
    await prepareStorage(disk);
    configure({ storage: { dir: disk } });
    await requireStorage();
    rmSync(marker);
    hold();
    spawned.mockClear();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
    expect(refused()).toBe(0);
    expect(await checkStorage()).toBeNull();
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(await checkStorage({ fresh: true })).not.toBeNull();
    expect(refused()).toBe(ALL);
    release();
    vi.setSystemTime(Date.now() + 31_000);
    expect(refused()).toBe(ALL);
    await vi.waitFor(() => expect(refused()).toBe(0), 5000);
  }, 20_000);
});

test('only the storage module reads storage.dir or names its folder', () => {
  const repository = join(import.meta.dirname, '../../..');
  const readers = childProcess
    .execFileSync('git', ['ls-files', 'packages'], { cwd: repository, encoding: 'utf8' })
    .split('\n')
    .filter((file) => /\.[cm]?tsx?$/.test(file) && !/\/__tests__\//.test(file))
    .filter((file) =>
      /['"`]stim-storage['"`]|\bstorage\??\.dir\b(?=\s*[;,)?!=&|])|\(\s*['"`]storage\.dir['"`]/.test(
        readFileSync(join(repository, file), 'utf8'),
      ),
    );
  expect(readers).toEqual(['packages/core/state/storage.ts']);
});

test('a home that is or links to another macOS volume is external', () => {
  const link = join(scratch, 'link');
  symlinkSync('/Volumes/disk/stim', link);
  expect(externalHome(link, 'darwin')).toBe('/Volumes/disk/stim');
  expect(externalHome('/Volumes/disk/stim', 'darwin')).toBe('/Volumes/disk/stim');
  expect(externalHome(home, 'darwin')).toBeNull();
  expect(externalHome(link, 'linux')).toBeNull();
});
