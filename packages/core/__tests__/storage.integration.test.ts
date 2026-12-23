import * as childProcess from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCacheRoot, metroCacheRoot } from '../index.ts';
import {
  buildWorkerRoot,
  checkStorage,
  externalHome,
  probeStorage,
  requireStorage,
  sharedCcache,
  sharedCompilationCache,
  sharedSccache,
  storageBlocked,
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

const roots = () => ({
  build: buildCacheRoot(),
  metro: metroCacheRoot(),
  compilation: sharedCompilationCache(),
  ccache: sharedCcache(),
  sccache: sharedSccache(),
  worker: buildWorkerRoot(),
});
const layout = (dir: string) => ({
  build: join(dir, 'build-cache'),
  metro: join(dir, 'metro-cache.noindex'),
  compilation: join(dir, 'compilation-cache.noindex'),
  ccache: join(dir, 'ccache.noindex'),
  sccache: join(dir, 'cache', 'sccache.noindex'),
  worker: join(dir, 'build-worker'),
});

test('without storage.dir every folder stays in the home and a check starts no process', async () => {
  expect(roots()).toEqual(layout(home));
  expect(await checkStorage({ fresh: true })).toBeNull();
  await expect(requireStorage()).resolves.toBeUndefined();
  expect(spawned).not.toHaveBeenCalled();
});

test('storage.dir moves the shared folders, and a setting for one folder wins', () => {
  configure({ storage: { dir: disk } });
  mkdirSync(join(home, 'compilation-cache'));
  expect(roots()).toEqual(layout(root));
  configure({ storage: { dir: disk }, caches: { buildCache: '/b', metroCache: '/m' }, server: { workerRoot: '/w' } });
  expect(roots()).toEqual({ ...layout(root), build: '/b', metro: '/m', worker: '/w' });
});

test('only a create makes the folder, and never the directory itself', async () => {
  expect(await probeStorage(disk)).toMatchObject({
    code: 'STIM_STORAGE_UNAVAILABLE',
    message: expect.stringContaining(`${disk} (storage.dir) is missing or has no stim-storage folder`),
  });
  expect(existsSync(root)).toBe(false);
  expect(await probeStorage(disk, { create: true })).toBeNull();
  expect(await probeStorage(disk)).toBeNull();
  const unmounted = join(scratch, 'unmounted');
  expect(await probeStorage(unmounted, { create: true })).not.toBeNull();
  expect(existsSync(unmounted)).toBe(false);
});

test('an unmounted directory blocks its paths and recovers with the next check', async () => {
  configure({ storage: { dir: disk } });
  await expect(requireStorage()).rejects.toMatchObject({
    code: 'STIM_STORAGE_UNAVAILABLE',
    remedy: expect.stringContaining('Connect the disk'),
  });
  expect(storageBlocked(join(root, 'build-cache'))).toBe(true);
  expect(storageBlocked(home)).toBe(false);
  expect(storageBlocked(`${root}-other`)).toBe(false);
  await probeStorage(disk, { create: true });
  await expect(requireStorage()).resolves.toBeUndefined();
  expect(storageBlocked(join(root, 'build-cache'))).toBe(false);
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

  test('is ended at the limit, blocks the paths while it is out, and recovers', async () => {
    hold();
    configure({ storage: { dir: disk } });
    const first = checkStorage({ timeoutMs: 1000 });
    expect(storageBlocked(root)).toBe(true);
    expect(await first).toMatchObject({ message: expect.stringContaining('did not answer within 1 s') });
    expect(spawned.mock.results).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ signalCode: 'SIGKILL' }) }),
    ]);
    release();
    expect(await checkStorage({ fresh: true })).toBeNull();
    expect(storageBlocked(root)).toBe(false);
  });

  test('a known result answers at once while one new check runs in the background', async () => {
    await probeStorage(disk, { create: true });
    configure({ storage: { dir: disk } });
    expect(await checkStorage()).toBeNull();
    rmSync(marker);
    hold();
    spawned.mockClear();
    expect(await checkStorage()).toBeNull();
    expect(spawned).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
    expect(await checkStorage({ timeoutMs: 500 })).toBeNull();
    expect(await checkStorage()).toBeNull();
    expect(spawned).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(storageBlocked(root)).toBe(true), 5000);
    release();
    vi.setSystemTime(Date.now() + 31_000);
    expect(await checkStorage()).not.toBeNull();
    await vi.waitFor(() => expect(storageBlocked(root)).toBe(false), 5000);
  });
});

test('a home that is or links to another macOS volume is external', () => {
  const link = join(scratch, 'link');
  symlinkSync('/Volumes/disk/stim', link);
  expect(externalHome(link, 'darwin')).toBe('/Volumes/disk/stim');
  expect(externalHome('/Volumes/disk/stim', 'darwin')).toBe('/Volumes/disk/stim');
  expect(externalHome(home, 'darwin')).toBeNull();
  expect(externalHome(link, 'linux')).toBeNull();
});
