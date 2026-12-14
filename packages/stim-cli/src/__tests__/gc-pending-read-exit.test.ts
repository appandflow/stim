import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGc } from '../commands/gc.ts';
import { classifyProjectEntriesAsync } from '../commands/gc/projects.ts';
import { collectTrash } from '../commands/gc/trash.ts';
import { rootPresenceAsync } from '../commands/gc/workspaces.ts';
import { candidateRootsAsync } from '../commands/gc/worktrees.ts';
import { readVolumeSpaceAsync } from '../stimd/passes/budget.ts';
import { diskPressurePaths } from '../stimd/passes/measure.ts';
import { answered, hungRead, pendingRead, READ_TIMEOUT_MS, Unanswered } from '../workspace/bounded-read.ts';
import { saveConfig } from '../workspace/config.ts';
import { TRASH_ENTRY_PREFIX, TRASH_MANIFEST } from '../workspace/worktree-trash.ts';
import { trashRoot } from '@stim-cli/core/state';

const state = vi.hoisted(
  (): {
    scan: Error | null;
    hangPaths: Set<string>;
    onHang: ((path: string) => void) | null;
    release: (() => void)[];
  } => ({
    scan: null,
    hangPaths: new Set(),
    onHang: null,
    release: [],
  }),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const hangIfMatched = <T>(path: unknown, run: () => Promise<T>): Promise<T> => {
    if (typeof path === 'string' && state.hangPaths.has(path)) {
      state.onHang?.(path);
      return new Promise<T>((_resolve, reject) => {
        state.release.push(() => reject(Object.assign(new Error('released'), { code: 'EACCES' })));
      });
    }
    return run();
  };
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => hangIfMatched(args[0], () => actual.stat(...args)),
    lstat: (...args: Parameters<typeof actual.lstat>) => hangIfMatched(args[0], () => actual.lstat(...args)),
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => {
      if (typeof args[0] === 'string' && state.hangPaths.has(args[0])) {
        state.onHang?.(args[0]);
        return new Promise<never>((_resolve, reject) => {
          state.release.push(() => reject(Object.assign(new Error('released'), { code: 'EACCES' })));
        });
      }
      return actual.stat(...args);
    },
  };
});

vi.mock('../commands/gc/unmanaged.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/gc/unmanaged.ts')>()),
  unmanagedUsage: () => {
    if (state.scan) throw state.scan;
    return null;
  },
}));

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-gc-pending-read-'));
  vi.stubEnv('STIM_HOME', home);
});

afterEach(async () => {
  state.scan = null;
  state.hangPaths.clear();
  state.onHang = null;
  for (const release of state.release.splice(0)) release();
  for (let pending = pendingRead(); pending; pending = pendingRead()) await pending;
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test('a scan that fails leaves the finished gc and its exit code as they are', async () => {
  state.scan = new Error('scan broke');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());

  await expect(runGc({ dryRun: true })).resolves.toBeUndefined();
  expect(process.exitCode).toBeUndefined();
  expect(log.mock.calls.flat().join('\n')).toMatch(/To delete these, run: stim gc/);
});

test('a cleanup refusal from the scan still fails the gc', async () => {
  state.scan = Object.assign(new Error('Cannot verify cleanup for report child 42'), { reportCleanup: true });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());

  await expect(runGc({ dryRun: true })).rejects.toBe(state.scan);
});

test('diskPressurePaths measures Stim roots before registered projects, maps macOS TCC home projects to homedir, and readVolumeSpaceAsync bounds a hung stat', async () => {
  const hungProject = join(home, 'hung-project');
  const paths = diskPressurePaths({ version: 2, projects: { [hungProject]: {} }, repos: {} });
  expect(paths.at(-1)).toBe(hungProject);

  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    const docsProject = join(homedir(), 'Documents', 'app');
    const darwinPaths = diskPressurePaths({ version: 2, projects: { [docsProject]: {} }, repos: {} });
    expect(darwinPaths).not.toContain(docsProject);
    expect(darwinPaths).toContain(homedir());
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }

  state.hangPaths.add(hungProject);
  const reached = new Promise<void>((resolve) => {
    state.onHang = (path) => {
      if (path === hungProject) resolve();
    };
  });
  const pending = readVolumeSpaceAsync([home, hungProject]);
  await reached;
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  const volumes = await pending;

  expect(volumes.length).toBeGreaterThan(0);
  expect(hungRead()).toBe(hungProject);
});

test('concurrent timed-out bounded reads stay tracked until every read settles', async () => {
  let resolveA!: () => void;
  let resolveB!: () => void;
  const readA = answered(
    'read-a',
    () =>
      new Promise<void>((resolve) => {
        resolveA = resolve;
      }),
    100,
  );
  const readB = answered(
    'read-b',
    () =>
      new Promise<void>((resolve) => {
        resolveB = resolve;
      }),
    200,
  );

  const settledA = readA.catch((error: unknown) => error);
  const settledB = readB.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(200);
  expect(await settledA).toBeInstanceOf(Unanswered);
  expect(await settledB).toBeInstanceOf(Unanswered);
  expect(hungRead()).toBe('read-a');

  resolveA();
  await Promise.resolve();
  await Promise.resolve();
  expect(hungRead()).toBe('read-b');

  resolveB();
  await pendingRead();
  expect(hungRead()).toBeNull();
});

test('bounded gc presence checks fail closed instead of hanging on an unresponsive folder', async () => {
  const stuck = join(home, 'stuck-folder');
  state.hangPaths.add(stuck);

  const classified = classifyProjectEntriesAsync({ [stuck]: {} }, ['/']);
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  expect(await classified).toEqual({ deadProjects: [], invalidProjects: [], skipped: [] });

  expect(await rootPresenceAsync(stuck)).toBeNull();

  const entry = join(trashRoot(), `${TRASH_ENTRY_PREFIX}stuck`);
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, TRASH_MANIFEST), JSON.stringify({ worktree: stuck, createdAt: new Date().toISOString() }));
  const report = await collectTrash();
  expect(report?.entries).toMatchObject([
    { path: entry, willDelete: false, kept: `its worktree ${stuck} did not answer in time` },
  ]);
});

test('candidateRootsAsync skips implicitly discovered linked worktrees under macOS privacy folders without probing them', async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const userHomeDir = join(home, 'user-home');
  vi.stubEnv('HOME', userHomeDir);
  vi.stubEnv('USERPROFILE', userHomeDir);
  try {
    const repo = join(userHomeDir, 'Developer', 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const guardedWt = join(userHomeDir, 'Documents', 'secret-wt');
    mkdirSync(join(userHomeDir, 'Documents'), { recursive: true });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'secret', guardedWt]);
    saveConfig({ version: 2, projects: { [repo]: {} }, repos: {} });

    let probedGuarded = false;
    state.hangPaths.add(guardedWt);
    state.onHang = (path) => {
      if (path === guardedWt) probedGuarded = true;
    };

    const roots = await candidateRootsAsync();
    expect(probedGuarded).toBe(false);
    expect(roots).toEqual([repo]);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
});
