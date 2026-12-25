import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  statSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gcDevices from '../commands/gc/devices.ts';
import { collectTempFolders, deleteTempFolders, tempFolderSection } from '../commands/gc/temp-folders.ts';
import { takeGcResults } from '../commands/gc/results.ts';
import { executeAction } from '../stimd/passes/act.ts';
import * as temporary from '../temporary.ts';
import { planRung6 } from '../stimd/passes/sweep.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { READ_TIMEOUT_MS } from '../workspace/bounded-read.ts';
import { saveConfig } from '../workspace/config.ts';
import { processContext } from '../cli-operation.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const POSIX = process.platform !== 'win32';

const hooks: {
  lstat: ((path: string) => Promise<Partial<Stats> | void>) | null;
  readdir: ((path: string) => Promise<void>) | null;
} = vi.hoisted(() => ({ lstat: null, readdir: null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (path: string) => {
      const stats = await actual.lstat(path);
      return Object.assign(stats, (await hooks.lstat?.(path)) ?? {});
    },
    readdir: async (path: string, options: object) => {
      await hooks.readdir?.(path);
      return actual.readdir(path, options);
    },
  };
});

let home: string;
let root: string;
let env: NodeJS.ProcessEnv;
let child: ChildProcess | null = null;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-test-')));
  root = join(home, 'tmp');
  mkdirSync(root);
  process.env.STIM_HOME = join(home, 'stim');
  saveConfig({ version: 2, projects: {}, repos: {} });
  env = { ...process.env, TMPDIR: root };
  vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
});

afterEach(() => {
  hooks.lstat = null;
  hooks.readdir = null;
  child?.kill('SIGKILL');
  child = null;
  vi.restoreAllMocks();
  takeGcResults();
  delete process.env.STIM_HOME;
  rmSync(home, { recursive: true, force: true });
});

function entry(name: string, files: Record<string, string> = { 'file.txt': 'bytes' }): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function checkout(name: string, remote: boolean): string {
  if (!remote) {
    const dir = entry(name);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local only');
    return dir;
  }
  const origin = join(home, `${name}.git`);
  const seed = join(home, `${name}-seed`);
  mkdirSync(seed);
  writeFileSync(join(seed, 'file.txt'), 'bytes');
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'pushed');
  git(home, 'clone', '-q', '--bare', seed, origin);
  const dir = join(root, name);
  git(home, 'clone', '-q', origin, dir);
  return dir;
}

const later = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);
const UNPUSHED = 'is a git repository with commits on no remote';

test.skipIf(!POSIX)('old entries are deleted unless a process, git work or the skip list keeps them', async () => {
  const old = entry('tmp.Ab12Cd', { 'a/b/c.bin': 'bytes' });
  const fresh = entry('fresh-run', { 'deep/new.log': 'recent' });
  const held = entry('held-by-process');
  const dirty = checkout('review-dirty', true);
  writeFileSync(join(dirty, 'file.txt'), 'edited');
  const local = checkout('review-local', false);
  const pushed = checkout('review-pushed', true);
  for (const kept of ['com.apple.helper', 'homed', 'build.lock', 'stim-host-0a1b2c', 'metro-file-map-x']) entry(kept);
  symlinkSync(old, join(root, 'link-to-old'));
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: held, stdio: 'ignore' });
  await new Promise((resolve) => child?.once('spawn', resolve));

  later(4);
  const recent = (Date.now() - DAY_MS) / 1000;
  utimesSync(join(fresh, 'deep', 'new.log'), recent, recent);
  utimesSync(join(local, 'file.txt'), recent - 3 * 24 * 60 * 60, recent - 3 * 24 * 60 * 60);
  const index = statSync(join(local, '.git', 'index')).mtimeMs;

  const report = await collectTempFolders({ olderThanDays: 3, env });
  const real = realpathSync.native(root);
  expect(report?.entries.map((each) => [each.path, each.kept])).toEqual([
    [join(real, 'held-by-process'), 'a running process has it open or uses it as its working directory'],
    [join(real, 'review-dirty'), `${join(real, 'review-dirty')} is a git checkout with uncommitted changes`],
    [join(real, 'review-local'), `${join(real, 'review-local')} ${UNPUSHED}`],
    [join(real, 'review-pushed'), null],
    [join(real, 'tmp.Ab12Cd'), null],
  ]);
  expect(tempFolderSection(report)).toEqual(expect.objectContaining({ count: 5, deleteCount: 2 }));
  expect(statSync(join(local, '.git', 'index')).mtimeMs).toBe(index);

  expect((await deleteTempFolders({ olderThanDays: 3, env })).count).toBe(2);
  expect([old, pushed, fresh, held, dirty, local].map((path) => existsSync(path))).toEqual([
    false,
    false,
    true,
    true,
    true,
    true,
  ]);
  expect(lstatSync(join(root, 'link-to-old')).isSymbolicLink()).toBe(true);
  expect(takeGcResults()).toEqual([expect.objectContaining({ kind: 'tempFolder', status: 'done' })]);
});

test.skipIf(!POSIX)(
  'an entry a delete failed on is left out for a day when the caller rests, and listed otherwise',
  async () => {
    const stuck = join(realpathSync.native(root), 'owned-by-macos');
    entry('owned-by-macos');
    later(4);
    vi.spyOn(temporary, 'removeTemporaryEntryAsync').mockRejectedValueOnce(new Error('operation not permitted'));
    expect((await deleteTempFolders({ olderThanDays: 3, env })).failures).toBe(1);

    const listed = async (rests: boolean) =>
      (await collectTempFolders({ olderThanDays: 3, env, rests }))?.entries.map(({ path }) => path);
    expect(await listed(true)).toEqual([]);
    expect(await listed(false)).toEqual([stuck]);
    later(1);
    expect(await listed(true)).toEqual([stuck]);
  },
);

test.skipIf(!POSIX)('a test run never sweeps its own TMPDIR or the real /tmp', async () => {
  expect(await collectTempFolders({ olderThanDays: 3, env: process.env })).toBeNull();
});

test.skipIf(!POSIX)('a folder whose listing never answers is kept and the scan ends', async () => {
  const silent = join(realpathSync.native(root), 'silent');
  entry('answers');
  entry('silent');
  later(4);
  let answer = () => {};
  const pending = new Promise<void>((resolve) => (answer = resolve));
  let asked = () => {};
  const listing = new Promise<void>((resolve) => (asked = resolve));
  hooks.readdir = async (path) => {
    if (path !== silent) return;
    asked();
    await pending;
  };
  const scan = collectTempFolders({ olderThanDays: 3, env });
  await listing;
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  const report = await scan;
  answer();
  expect(report?.entries.map(({ path, willDelete }) => [path, willDelete])).toEqual([
    [join(realpathSync.native(root), 'answers'), true],
    [silent, false],
  ]);
});

test.skipIf(!POSIX)('rung 6 takes entries idle for one day only at critical', async () => {
  const idle = entry('two-days-idle');
  later(2);
  const settings = { ...resolveMaintenanceSettings(null, { STIM_DAEMON: 'on' }), removeFinishedWorktrees: false };
  const operation = { ...processContext(home), env };
  const kinds = async (critical: boolean) =>
    (await planRung6(settings, { critical, operation })).actions.filter(
      (action) => action.kind === 'would-delete-temp-folders',
    );

  expect(await kinds(false)).toEqual([]);
  const [action] = await kinds(true);
  expect(action).toEqual(expect.objectContaining({ target: realpathSync.native(root), olderThanDays: 1 }));
  if (!action) return;
  const outcome = await executeAction(action, { settings, protectedRoot: '', operation });
  expect(outcome).toEqual(expect.objectContaining({ status: 'done', detail: '1 deleted' }));
  expect(existsSync(idle)).toBe(false);
});

test.skipIf(!POSIX)('work on any branch, in the stash or in a nested checkout keeps the entry', async () => {
  const branch = checkout('clone-feature', true);
  git(branch, 'switch', '-q', '-c', 'feature');
  writeFileSync(join(branch, 'feature.txt'), 'local');
  git(branch, 'add', '.');
  git(branch, 'commit', '-q', '-m', 'feature');
  git(branch, 'switch', '-q', 'main');
  const stashed = checkout('clone-stash', true);
  writeFileSync(join(stashed, 'file.txt'), 'edited');
  git(stashed, 'stash', '-q');
  const shared = checkout('clone-shared', true);
  writeFileSync(join(shared, 'file.txt'), 'edited');
  git(shared, 'commit', '-q', '-am', 'unpushed');
  git(shared, 'branch', 'copy');
  const nested = entry('scratch-work');
  git(home, 'clone', '-q', join(home, 'clone-feature.git'), join(nested, 'work', 'repo'));
  writeFileSync(join(nested, 'work', 'repo', 'file.txt'), 'edited');
  const packages = entry('derived-data');
  const pinned = join(packages, 'SourcePackages', 'checkouts', 'Pkg');
  git(home, 'clone', '-q', join(home, 'clone-feature.git'), pinned);
  git(pinned, 'switch', '-q', '--detach', 'HEAD');

  later(4);
  const index = statSync(join(nested, 'work', 'repo', '.git', 'index')).mtimeMs;
  const report = await collectTempFolders({ olderThanDays: 3, env });
  const real = realpathSync.native(root);
  expect(report?.entries.map((each) => [each.path, each.kept])).toEqual([
    [join(real, 'clone-feature'), `${join(real, 'clone-feature')} ${UNPUSHED}`],
    [join(real, 'clone-shared'), `${join(real, 'clone-shared')} ${UNPUSHED}`],
    [join(real, 'clone-stash'), `${join(real, 'clone-stash')} ${UNPUSHED}`],
    [join(real, 'derived-data'), null],
    [
      join(real, 'scratch-work'),
      `${join(real, 'scratch-work', 'work', 'repo')} is a git checkout with uncommitted changes`,
    ],
  ]);
  expect(statSync(join(nested, 'work', 'repo', '.git', 'index')).mtimeMs).toBe(index);
});

test.skipIf(!POSIX)('an entry on another filesystem than its root is kept', async () => {
  const mount = entry('mnt', { 'volume/file.txt': 'bytes' });
  const real = realpathSync.native(mount);
  const dev = statSync(root).dev + 1;
  hooks.lstat = async (path) => (path === real || path.startsWith(`${real}/`) ? { dev } : undefined);

  later(4);
  const report = await collectTempFolders({ olderThanDays: 3, env });
  expect(report?.entries.map((each) => each.kept)).toEqual([`${real} is on another filesystem`]);
  expect((await deleteTempFolders({ olderThanDays: 3, env })).count).toBe(0);
  expect(existsSync(join(mount, 'volume', 'file.txt'))).toBe(true);
});

test.skipIf(!POSIX)('an entry a process starts using after the scan began is kept', async () => {
  const early = entry('a-early');
  const late = realpathSync.native(entry('z-late'));
  hooks.lstat = async (path) => {
    if (path !== late || child) return;
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: early, stdio: 'ignore' });
    await new Promise((resolve) => child?.once('spawn', resolve));
  };

  later(4);
  expect((await deleteTempFolders({ olderThanDays: 3, env })).count).toBe(1);
  expect([existsSync(early), existsSync(late)]).toEqual([true, false]);
  expect(takeGcResults()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'tempFolder', status: 'kept', label: realpathSync.native(early) }),
    ]),
  );
});

test.skipIf(!POSIX)('a stash in a submodule keeps the entry the submodule repository lives in', async () => {
  const seed = (name: string, setup?: (dir: string) => void): string => {
    const dir = join(home, `${name}-seed`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'file.txt'), 'bytes');
    git(dir, 'init', '-q', '-b', 'main');
    setup?.(dir);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'pushed');
    git(home, 'clone', '-q', '--bare', dir, join(home, `${name}.git`));
    return join(home, `${name}.git`);
  };
  const library = seed('library');
  const app = seed('app', (dir) =>
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'lib'),
  );
  for (const name of ['app-clean', 'app-stash'])
    git(home, '-c', 'protocol.file.allow=always', 'clone', '-q', '--recurse-submodules', app, join(root, name));
  writeFileSync(join(root, 'app-stash', 'lib', 'file.txt'), 'edited');
  git(join(root, 'app-stash', 'lib'), 'stash', '-q');

  later(4);
  const report = await collectTempFolders({ olderThanDays: 3, env });
  const real = realpathSync.native(root);
  expect(report?.entries.map((each) => [each.path, each.kept])).toEqual([
    [join(real, 'app-clean'), null],
    [join(real, 'app-stash'), `${join(real, 'app-stash', 'lib')} ${UNPUSHED}`],
  ]);
});
