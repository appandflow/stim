import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gcLogFile, sharedCompilationCache, workspaceLogsDir } from '@stim-cli/core/state';
import { register } from '../cache/cache-manifest.ts';
import { clearCorruptCompilationCache } from '../cache/compilation-cache-corruption.ts';
import { buildLockPath } from '../engine/build-lock.ts';
import { captureProcessToken } from '../process-identity.ts';
import { plantClaim } from './_factories.ts';

const LINE = 'LLVM ERROR: OnDiskCAS: corrupt internal reference';

let home: string;
let project: string;
let cas: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-cas-corrupt-')));
  project = join(home, 'project');
  mkdirSync(project);
  process.env.STIM_HOME = home;
  cas = sharedCompilationCache();
  mkdirSync(join(cas, 'v1.1'), { recursive: true });
  writeFileSync(join(cas, 'v1.1', 'index.v1'), 'x');
  register({ dir: cas, name: 'Xcode compilation cache', prune: 'atomic' });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

const records = (file: string) =>
  readFileSync(file, 'utf-8')
    .trim()
    .split('\n')
    .map((line): unknown => JSON.parse(line));

const liveParent = () => {
  const processToken = captureProcessToken(process.ppid);
  if (!processToken) throw new Error('this platform returned no process identity token');
  return { pid: process.ppid, processToken };
};

test('a corrupt cache is emptied and the build fails asking for a rerun, recorded in the maintenance log', async () => {
  ensureWorkspaceStorage(project);
  plantClaim(buildLockPath('ios', 'other'), 'exclusive', liveParent(), { details: { projectRoot: '/elsewhere' } });
  const result = await clearCorruptCompilationCache({ dir: cas, line: LINE }, project);
  expect(result.code).toBe('STIM_COMPILATION_CACHE_CORRUPT');
  expect(result.message).toContain('Stim emptied it');
  expect(result.remedy).toContain('Run the same command again');
  expect(readdirSync(cas)).toEqual([]);
  expect(records(gcLogFile())).toEqual([
    expect.objectContaining({
      src: 'gc',
      event: 'maintenance_action',
      target: cas,
      reason: LINE,
      trigger: 'maintenance',
      via: 'ios build',
    }),
  ]);
  expect(records(join(workspaceLogsDir(project), 'maintenance.ndjson'))).toEqual([
    expect.objectContaining({ src: 'maintenance', event: 'maintenance_action', target: cas, trigger: 'ios build' }),
  ]);
});

test('a cache path Stim never registered is left alone', async () => {
  const other = join(home, 'elsewhere');
  mkdirSync(other);
  writeFileSync(join(other, 'keep'), 'x');
  const result = await clearCorruptCompilationCache({ dir: other, line: LINE }, project);
  expect(result.message).toContain('Stim did not empty it');
  expect(readdirSync(other)).toEqual(['keep']);
});

test('worker recovery records a cleared shared cache in the host GC log', async () => {
  const workerHostHome = join(home, 'worker-host');
  const workerCache = sharedCompilationCache(workerHostHome);
  const manifest = join(workerHostHome, 'caches.json');
  mkdirSync(workerCache, { recursive: true });
  writeFileSync(join(workerCache, 'damaged'), 'x');
  register({ dir: workerCache, prune: 'atomic' }, manifest);

  const result = await clearCorruptCompilationCache({ dir: workerCache, line: LINE }, project, {
    platform: 'macos',
    manifest,
  });

  expect(result.message).toContain('Stim emptied it');
  expect(readdirSync(workerCache)).toEqual([]);
  expect(records(gcLogFile(workerHostHome))).toEqual([
    expect.objectContaining({ target: workerCache, event: 'maintenance_action', via: 'macos build' }),
  ]);
});

test.skipIf(process.platform === 'win32')(
  'worker recovery cannot empty the host home via a registered cache symlink',
  async () => {
    const workerHostHome = join(home, 'worker-host');
    const workerCache = sharedCompilationCache(workerHostHome);
    const manifest = join(workerHostHome, 'caches.json');
    mkdirSync(workerCache, { recursive: true });
    register({ dir: workerCache, prune: 'atomic' }, manifest);
    writeFileSync(join(workerHostHome, 'config.json'), '{}');
    rmSync(workerCache, { recursive: true });
    symlinkSync(workerHostHome, workerCache);

    const result = await clearCorruptCompilationCache({ dir: workerCache, line: LINE }, project, {
      platform: 'macos',
      manifest,
    });

    expect(result.message).toContain('Stim did not empty it');
    expect(readFileSync(join(workerHostHome, 'config.json'), 'utf8')).toBe('{}');
  },
);
