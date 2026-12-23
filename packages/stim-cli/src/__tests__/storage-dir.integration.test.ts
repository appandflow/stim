import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { checkStorage, loadConfig } from '@stim-cli/core/state';
import { createStim } from '../api.ts';
import { discoverCachesAsync } from '../cache/caches.ts';
import { register } from '../cache/cache-manifest.ts';
import { storageDirectoryFindings } from '../diagnostics/doctor-storage.ts';
import { withNativeBuildRun } from '../engine/native-run.ts';
import { diskPressurePaths, measureSizes } from '../stimd/passes/measure.ts';
import { testContext } from './_context.ts';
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
  killStimdUnder(scratch);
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
});

test('cleanup and disk pressure leave the directory alone while it is unavailable, and use it again after', async () => {
  await settings().setSetting('storage.dir', disk);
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
  await checkStorage({ fresh: true });
  const available = await seen();
  expect(available).toMatchObject({
    pressure: [join(root, 'build-worker'), join(root, 'metro-cache.noindex')],
    caches: [cache, join(root, 'cache', 'sccache.noindex')],
    findings: [],
  });
  expect(available.sizes).toEqual(expect.arrayContaining([cache, join(root, 'build-cache')]));

  const marker = join(root, 'stim-storage.json');
  rmSync(marker);
  await checkStorage({ fresh: true });
  expect(await seen()).toEqual({ pressure: [], caches: [], sizes: [], findings: ['storage-unavailable'] });

  writeFileSync(marker, '{}');
  await checkStorage({ fresh: true });
  expect(await seen()).toEqual(available);
});

test.each([
  ['start', '--json'],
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

test('any other native build refuses before it starts', async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ storage: { dir: disk } }));
  const build = vi.fn<() => Promise<void>>(async () => {});
  const context = testContext({ home, projectRoot: app, cwd: app, env: process.env });
  await expect(
    withNativeBuildRun(context, app, { command: 'build', platform: 'ios' }, build, { write: () => {} }),
  ).rejects.toMatchObject({ code: 'STIM_STORAGE_UNAVAILABLE' });
  expect(build).not.toHaveBeenCalled();
});
