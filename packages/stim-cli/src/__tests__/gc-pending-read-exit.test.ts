import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { discoverCheckouts } from '../workspace/discovery.ts';
import { resolveProjectSettingsAsync } from '../workspace/settings.ts';
import { matchWorktreeEntry } from '../workspace/worktree.ts';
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
    readFile: (...args: Parameters<typeof actual.readFile>) => hangIfMatched(args[0], () => actual.readFile(...args)),
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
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
    readFile: (...args: Parameters<typeof actual.readFile>) => hangIfMatched(args[0], () => actual.readFile(...args)),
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
  const pending = readVolumeSpaceAsync([home, hungProject], undefined, { timeoutMs: READ_TIMEOUT_MS });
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

    const guardedReal = realpathSync(guardedWt);
    let probedGuarded = false;
    state.hangPaths.add(guardedWt);
    state.hangPaths.add(guardedReal);
    state.onHang = (path) => {
      if (path === guardedWt || path === guardedReal) probedGuarded = true;
    };

    const roots = await candidateRootsAsync();
    expect(probedGuarded).toBe(false);
    expect(roots).toEqual([repo]);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
});

test('discoverCheckouts and matchWorktreeEntry do not probe an unmanaged macOS privacy-protected primary checkout', async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const userHomeDir = join(home, 'user-home');
  vi.stubEnv('HOME', userHomeDir);
  vi.stubEnv('USERPROFILE', userHomeDir);
  try {
    const guardedMain = join(userHomeDir, 'Documents', 'primary-repo');
    mkdirSync(guardedMain, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', guardedMain]);
    execFileSync('git', [
      '-C',
      guardedMain,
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
    const linkedWt = join(userHomeDir, 'Developer', 'linked-wt');
    mkdirSync(join(userHomeDir, 'Developer'), { recursive: true });
    execFileSync('git', ['-C', guardedMain, 'worktree', 'add', '-q', '-b', 'linked', linkedWt]);

    const guardedReal = realpathSync(guardedMain);
    let probedGuarded = false;
    state.hangPaths.add(guardedMain);
    state.hangPaths.add(guardedReal);
    state.onHang = (path) => {
      if (path === guardedMain || path === guardedReal) probedGuarded = true;
    };

    const nativeSpy = vi.spyOn(realpathSync, 'native');
    onTestFinished(() => nativeSpy.mockRestore());

    const matched = matchWorktreeEntry([{ path: guardedMain }, { path: linkedWt }], linkedWt);
    expect(matched?.path).toBe(linkedWt);
    expect(nativeSpy.mock.calls.some(([p]) => p === guardedMain || p === guardedReal)).toBe(false);

    const config = { version: 2, maintenance: { autoDiscover: true }, projects: { [linkedWt]: {} }, repos: {} };
    await discoverCheckouts(config, [linkedWt]);
    expect(probedGuarded).toBe(false);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
});

test('readVolumeSpaceAsync enforces an absolute scan deadline when bounded and stays unbounded without options', async () => {
  const first = join(home, 'hung-1');
  const second = join(home, 'hung-2');
  state.hangPaths.add(first);
  state.hangPaths.add(second);
  let secondProbed = false;
  state.onHang = (path) => {
    if (path === second) secondProbed = true;
  };

  const deadline = Date.now() + 1_200;
  const reading = readVolumeSpaceAsync([first, second], undefined, { deadline });
  await vi.advanceTimersByTimeAsync(1_200);
  expect(await reading).toEqual([]);
  expect(secondProbed).toBe(false);

  for (const release of state.release.splice(0)) release();
  for (let pending = pendingRead(); pending; pending = pendingRead()) await pending;

  const slow = join(home, 'slow-external');
  state.hangPaths.clear();
  state.hangPaths.add(slow);
  state.onHang = null;
  const unbounded = readVolumeSpaceAsync([slow, home]);
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 500);
  expect(hungRead()).toBeNull();
  for (const release of state.release.splice(0)) release();
  const volumes = await unbounded;
  expect(volumes.length).toBeGreaterThanOrEqual(1);
});

test('resolveProjectSettingsAsync rejects with Unanswered when bounded and .stim.json hangs', async () => {
  const project = join(home, 'project-with-hung-settings');
  mkdirSync(project, { recursive: true });
  const settingsFile = join(project, '.stim.json');
  state.hangPaths.add(settingsFile);
  let hung!: () => void;
  const readingSettings = new Promise<void>((resolve) => {
    hung = resolve;
  });
  state.onHang = (path) => {
    if (path === settingsFile) hung();
  };

  const resolving = resolveProjectSettingsAsync(project, { bounded: true }).catch((error: unknown) => error);
  await readingSettings;
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  expect(await resolving).toBeInstanceOf(Unanswered);
});
