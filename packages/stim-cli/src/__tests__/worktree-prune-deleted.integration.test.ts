import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getExecutor } from '../exec.ts';
import { branchExistsAsync, listWorktreesAsync, pruneDeletedWorktreeAsync } from '../workspace/worktree.ts';

let home: string;
let main: string;
const READS = { cache: false } as const;

const git = (cwd: string, args: string[]) => getExecutor().runFile('git', args, { cwd, timeoutMs: 20000 });

const listed = async () => (await listWorktreesAsync(main, READS)).map((entry) => entry.path);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-prune-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  main = join(home, 'app');
  mkdirSync(main);
  git(main, ['init', '-q', '-b', 'main']);
  git(main, [
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  ]);
  const remote = join(home, 'origin.git');
  git(home, ['init', '-q', '--bare', remote]);
  git(main, ['remote', 'add', 'origin', remote]);
  git(main, ['push', '-q', 'origin', 'main']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test('a deleted folder loses its git entry and its branch when every commit reached a remote', async () => {
  const wt = join(home, 'feat');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result).toEqual({ entryKept: null, deleted: 'worktree-feat', kept: null });
  expect(await listed()).not.toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-feat', READS)).toBe(false);
});

test('a branch that still has commits no remote has is kept, and the git entry is still removed', async () => {
  const wt = join(home, 'feat');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);
  git(wt, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'work']);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result).toEqual({ entryKept: null, deleted: null, kept: 'it has commits that no remote has' });
  expect(await listed()).not.toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-feat', READS)).toBe(true);
});

test('a branch checked out in another worktree is kept while the deleted folder entry is removed', async () => {
  const wt = join(home, 'feat');
  const other = join(home, 'other');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);
  git(main, ['worktree', 'add', '-q', '-f', other, 'worktree-feat']);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result).toEqual({ entryKept: null, deleted: null, kept: 'it is checked out in another worktree' });
  expect(await listed()).not.toContain(wt);
  expect(await listed()).toContain(other);
  expect(await branchExistsAsync(main, 'worktree-feat', READS)).toBe(true);
});

test('pruning one deleted folder leaves the git entry of another deleted folder alone', async () => {
  const a = join(home, 'a');
  const b = join(home, 'b');
  git(main, ['worktree', 'add', '-q', '-b', 'branch-a', a]);
  git(main, ['worktree', 'add', '-q', '-b', 'branch-b', b]);
  rmSync(a, { recursive: true, force: true });
  rmSync(b, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, a, 'branch-a', READS);

  expect(result.deleted).toBe('branch-a');
  expect(await listed()).not.toContain(a);
  expect(await listed()).toContain(b);
  expect(await branchExistsAsync(main, 'branch-b', READS)).toBe(true);
});

test('a folder that exists again keeps its git entry', async () => {
  const wt = join(home, 'feat');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result.entryKept).toBe('its folder exists again');
  expect(await listed()).toContain(wt);
});
