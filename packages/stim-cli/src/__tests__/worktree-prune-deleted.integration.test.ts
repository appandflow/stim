import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getExecutor } from '../exec.ts';
import { pruneDeletedWorktree } from '../commands/worktree.ts';
import { openGitReads } from '../workspace/git-reads.ts';
import {
  branchExistsAsync,
  LOCKED_REASON,
  listWorktreesAsync,
  pruneDeletedWorktreeAsync,
} from '../workspace/worktree.ts';
import { testContext } from './_context.ts';

let home: string;
let main: string;
const READS = { cache: false } as const;

const git = (cwd: string, args: string[]) => getExecutor().runFile('git', args, { cwd, timeoutMs: 20000 });

const listed = async () => (await listWorktreesAsync(main, READS)).map((entry) => entry.path);

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-prune-')));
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

test('a branch that still has unmerged commits is kept, and the git entry is still removed', async () => {
  const wt = join(home, 'feat');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);
  git(wt, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'work']);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result).toEqual({ entryKept: null, deleted: null, kept: 'it has unmerged commits' });
  expect(await listed()).not.toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-feat', READS)).toBe(true);
});

test('a pushed but unmerged branch is kept while the deleted folder entry is removed', async () => {
  const wt = join(home, 'feat');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);
  git(wt, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'pr']);
  git(wt, ['push', '-q', 'origin', 'worktree-feat']);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result).toEqual({ entryKept: null, deleted: null, kept: 'it has unmerged commits' });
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

test('a folder that exists again keeps its git entry and its branch', async () => {
  const wt = join(home, 'feat');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-feat', wt]);

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-feat', READS);

  expect(result).toEqual({ entryKept: 'its folder exists again', deleted: null, kept: null });
  expect(await listed()).toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-feat', READS)).toBe(true);
});

test('a locked missing worktree keeps its git entry and branch', async () => {
  const wt = join(home, 'locked');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-locked', wt]);
  git(main, ['worktree', 'lock', '--reason', 'on external disk', wt]);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-locked', READS);

  expect(result).toEqual({
    entryKept: `${LOCKED_REASON} (on external disk)`,
    deleted: null,
    kept: null,
  });
  expect(await listed()).toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-locked', READS)).toBe(true);
});

test('a deleted worktree with an unpushed detached HEAD commit keeps its git entry', async () => {
  const wt = join(home, 'detached');
  git(main, ['worktree', 'add', '-q', '--detach', wt]);
  git(wt, [
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'detached-work',
  ]);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, null, READS);

  expect(result).toEqual({
    entryKept: 'its HEAD or reflog has commits no branch or remote has',
    deleted: null,
    kept: null,
  });
  expect(await listed()).toContain(wt);
});

test('a deleted worktree whose HEAD reflog holds an unreachable detached commit keeps its git entry and branch', async () => {
  const wt = join(home, 'reflog-only');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-reflog', wt]);
  git(wt, ['checkout', '-q', '--detach']);
  git(wt, [
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'detached-reflog-work',
  ]);
  git(wt, ['checkout', '-q', 'worktree-reflog']);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-reflog', READS);

  expect(result).toEqual({
    entryKept: 'its HEAD or reflog has commits no branch or remote has',
    deleted: null,
    kept: null,
  });
  expect(await listed()).toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-reflog', READS)).toBe(true);
});

test('a deleted worktree with staged index changes keeps its git entry and branch', async () => {
  const wt = join(home, 'staged');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-staged', wt]);
  writeFileSync(join(wt, 'staged.txt'), 'unsaved');
  git(wt, ['add', 'staged.txt']);
  rmSync(wt, { recursive: true, force: true });

  const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-staged', READS);

  expect(result).toEqual({ entryKept: 'its index has staged changes', deleted: null, kept: null });
  expect(await listed()).toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-staged', READS)).toBe(true);
});

test('pruning inside an open git-reads scope still deletes the owned branch', async () => {
  const wt = join(home, 'cached');
  git(main, ['worktree', 'add', '-q', '-b', 'worktree-cached', wt]);
  rmSync(wt, { recursive: true, force: true });
  const operation = testContext();
  const close = openGitReads(operation);
  try {
    expect(await listWorktreesAsync(main, { declareFor: operation })).toContainEqual(
      expect.objectContaining({ path: wt }),
    );
    const result = await pruneDeletedWorktreeAsync(main, wt, 'worktree-cached', { declareFor: operation });
    expect(result).toEqual({ entryKept: null, deleted: 'worktree-cached', kept: null });
  } finally {
    close();
  }
  expect(await listed()).not.toContain(wt);
  expect(await branchExistsAsync(main, 'worktree-cached', READS)).toBe(false);
});

test('pruneDeletedWorktree is a no-op for non-worktree project records', async () => {
  expect(await pruneDeletedWorktree(null, join(home, 'plain'), READS)).toEqual({
    lines: [],
    kept: null,
    error: null,
  });
  expect(await pruneDeletedWorktree({ metroPort: null }, join(home, 'plain'), READS)).toEqual({
    lines: [],
    kept: null,
    error: null,
  });
});
