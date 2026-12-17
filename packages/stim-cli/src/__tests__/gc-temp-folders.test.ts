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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as gcDevices from '../commands/gc/devices.ts';
import { collectTempFolders, deleteTempFolders, tempFolderSection } from '../commands/gc/temp-folders.ts';
import { takeGcResults } from '../commands/gc/results.ts';
import { executeAction } from '../stimd/passes/act.ts';
import { planRung6 } from '../stimd/passes/sweep.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { saveConfig } from '../workspace/config.ts';
import { processContext } from '../cli-operation.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const POSIX = process.platform !== 'win32';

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

test.skipIf(!POSIX)('old entries are deleted unless a process, git work or the skip list keeps them', async () => {
  const old = entry('tmp.Ab12Cd', { 'a/b/c.bin': 'bytes' });
  const fresh = entry('fresh-run', { 'deep/new.log': 'recent' });
  const held = entry('held-by-process');
  const dirty = checkout('review-dirty', true);
  writeFileSync(join(dirty, 'file.txt'), 'edited');
  const local = checkout('review-local', false);
  const pushed = checkout('review-pushed', true);
  for (const kept of ['com.apple.helper', 'build.lock', 'stim-host-0a1b2c', 'metro-file-map-x']) entry(kept);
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
    [join(real, 'review-dirty'), 'it is a git checkout with uncommitted changes'],
    [join(real, 'review-local'), 'it is a git checkout with 1 unpushed commit'],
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

test.skipIf(!POSIX)('a test run never sweeps its own TMPDIR or the real /tmp', async () => {
  expect(await collectTempFolders({ olderThanDays: 3, env: process.env })).toBeNull();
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
