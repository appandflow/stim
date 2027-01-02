import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cloneCopy, CLONE_MIN_BYTES, type CloneCopyOptions } from '../clone-copy.ts';

type RunFile = CloneCopyOptions['runFile'];

let root: string;
let from: string;
let to: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-clone-copy-'));
  from = join(root, 'source');
  to = join(root, 'target');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const refused = () => vi.fn<RunFile>(async () => Promise.reject(new Error('cp failed')));

async function writeApp(): Promise<void> {
  mkdirSync(from);
  await writeFile(join(from, 'Native'), 'binary', { mode: 0o755 });
  await symlink('Native', join(from, 'Alias'));
  await symlink('missing', join(from, 'Dangling'));
}

test.each([
  ['a file below the threshold on macOS', 'darwin', CLONE_MIN_BYTES - 1],
  ['a large file on another platform', 'linux', CLONE_MIN_BYTES],
] as const)('%s is copied without starting cp', async (_label, platform, size) => {
  await writeFile(from, Buffer.alloc(size, 7));
  const runFile = refused();
  await cloneCopy(from, to, { runFile, platform });
  expect(runFile).not.toHaveBeenCalled();
  expect((await readFile(to)).equals(await readFile(from))).toBe(true);
});

test('a file at the threshold is cloned on macOS and does not keep an old modification time', async () => {
  await writeFile(from, Buffer.alloc(CLONE_MIN_BYTES, 7));
  const old = new Date('2020-01-01T00:00:00Z');
  const runFile = vi.fn<RunFile>(async () => {
    copyFileSync(from, to);
    await utimes(to, old, old);
  });
  await cloneCopy(from, to, { runFile, platform: 'darwin' });
  expect(runFile.mock.calls).toEqual([['cp', ['-c', from, to]]]);
  expect((await stat(to)).mtimeMs).toBeGreaterThan(old.getTime());
});

test.each([
  ['darwin', [['-c', '-R']]],
  ['linux', []],
] as const)(
  'a directory cp cannot clone is copied whole on %s, links as links, over no partial clone',
  async (platform, flags) => {
    await writeApp();
    const runFile = vi.fn<RunFile>(async () => {
      mkdirSync(to);
      await writeFile(join(to, 'partial'), 'left by cp');
      throw new Error('Operation not supported');
    });
    await cloneCopy(from, to, { runFile, platform });
    expect(runFile.mock.calls.map(([, args]) => args.slice(0, -2))).toEqual(flags);
    expect((await readdir(to)).toSorted()).toEqual(['Alias', 'Dangling', 'Native']);
    expect(await readlink(join(to, 'Alias'))).toBe('Native');
    expect(await readlink(join(to, 'Dangling'))).toBe('missing');
    expect((await lstat(join(to, 'Native'))).mode).toBe((await lstat(join(from, 'Native'))).mode);
  },
);

test('a large file cp cannot clone is copied', async () => {
  await writeFile(from, Buffer.alloc(CLONE_MIN_BYTES, 7));
  const runFile = refused();
  await cloneCopy(from, to, { runFile, platform: 'darwin' });
  expect(runFile).toHaveBeenCalledOnce();
  expect((await readFile(to)).equals(await readFile(from))).toBe(true);
});

test.each(['rejects', 'finishes'])(
  'cancelling while cp runs leaves nothing and starts no second copy when cp %s',
  async (outcome) => {
    await writeApp();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const runFile = vi.fn<RunFile>(async () => {
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      controller.abort(reason);
      if (outcome === 'rejects') throw reason;
    });
    await expect(cloneCopy(from, to, { runFile, platform: 'darwin', signal: controller.signal })).rejects.toBe(reason);
    expect(runFile).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual(['source']);
  },
);

test('a cancelled copy starts nothing', async () => {
  await writeApp();
  const runFile = refused();
  const reason = new Error('cancelled');
  await expect(cloneCopy(from, to, { runFile, platform: 'darwin', signal: AbortSignal.abort(reason) })).rejects.toBe(
    reason,
  );
  expect(runFile).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(['source']);
});
