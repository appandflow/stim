import type { StimContext } from '@stim-cli/core';
import { lstatSync, lutimesSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clonePairs, describeCloneFailure } from '../clone.ts';
import { removeTemporaryEntryAsync } from '../temporary.ts';
import { withCargoLocks } from './cargo-lock.ts';
import { cargoProfileBuiltAt, PROFILE_LOCKS } from './cargo-target.ts';
import { childEnvironment } from './git-read.ts';
import { gitAsync } from './git.ts';
import { gitCommonDirOnDisk, linkedWorktreesOnDisk } from './worktree.ts';

const PROFILE = 'debug';
const ROOT_FILES = ['CACHEDIR.TAG', '.rustc_info.json'];
const STAGED = '.stim-cloned-debug';
const PATH_DEPENDENCY = /^# env-dep:(CARGO_MANIFEST_|CARGO_BIN_EXE_|CARGO_TARGET_TMPDIR=|OUT_DIR=)/m;

const found = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** The other linked worktrees on `target`'s volume that hold a finished debug build, the most recent build first. */
function builtSiblings(root: string, target: string): string[] {
  const common = gitCommonDirOnDisk(target);
  const device = found(target)?.dev;
  return (common ? linkedWorktreesOnDisk(common) : [])
    .flatMap(({ path }) => {
      const output = join(path, 'target');
      if (!found(output)?.isDirectory() || found(join(output, PROFILE))?.dev !== device) return [];
      const builtAt = cargoProfileBuiltAt(output, PROFILE);
      const sibling = builtAt === null ? null : realpathSync(path);
      return builtAt === null || !sibling || sibling === root || sibling === target ? [] : [{ sibling, builtAt }];
    })
    .toSorted((a, b) => b.builtAt - a.builtAt)
    .map(({ sibling }) => sibling);
}

/**
 * The sources of the workspace crates in the cloned `profile` that hold an absolute path of the checkout they were
 * built in, which Cargo does not check: `env!("CARGO_MANIFEST_DIR")` and the like. Cargo gives rustc the workspace's
 * own sources as relative paths and every other crate's as absolute ones.
 */
function sourcesHoldingPaths(profile: string): string[] {
  const names = (dir: string) => (found(join(profile, dir))?.isDirectory() ? readdirSync(join(profile, dir)) : []);
  return ['deps', 'examples', ...names('build').map((unit) => join('build', unit))]
    .flatMap((dir) => names(dir).map((name) => join(profile, dir, name)))
    .filter((path) => path.endsWith('.d'))
    .flatMap((path) => {
      const text = readFileSync(path, 'utf8');
      if (!PATH_DEPENDENCY.test(text)) return [];
      return [...text.matchAll(/^([^/#\n].*):$/gm)].map(([, source = '']) => source.replaceAll('\\ ', ' '));
    });
}

const withParents = (path: string): string[] => (path === '.' ? [path] : [path, ...withParents(dirname(path))]);

/**
 * Dates the tracked files and folders of `target` so Cargo judges the `profile` cloned from `sibling` as it would there:
 * the sibling's time where both hold the same content, and now where they differ.
 * @ref LLP 0005#a-new-worktree-takes-a-siblings-debug-build -- Cargo compares times, not content
 */
async function dateSources(sibling: string, target: string, profile: string, operation: StimContext): Promise<void> {
  const options = {
    ...childEnvironment(operation.env),
    signal: operation.signal,
    declareFor: operation,
    timeoutMs: 'unbounded' as const,
    untrimmed: true,
  };
  const list = async (cwd: string, ...args: string[]) =>
    (await gitAsync(cwd, args, options)).split('\0').filter(Boolean);
  const head = (await gitAsync(target, ['rev-parse', 'HEAD'], options)).trim();
  const diff = ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', head];
  const changed = new Set(
    [
      ...(await list(target, ...diff)),
      ...(await list(sibling, ...diff)),
      ...(await list(sibling, 'ls-files', '--others', '--exclude-standard', '-z')),
      ...sourcesHoldingPaths(profile),
    ].flatMap(withParents),
  );
  const tracked = await list(target, 'ls-files', '-z');
  const now = Date.now() / 1000;
  for (const path of new Set(tracked.flatMap(withParents))) {
    const own = found(join(target, path));
    const theirs = changed.has(path) ? undefined : found(join(sibling, path));
    if (own && own.mtimeMs !== theirs?.mtimeMs)
      lutimesSync(join(target, path), now, theirs ? theirs.mtimeMs / 1000 : now);
  }
  await gitAsync(target, ['update-index', '-q', '--refresh'], { ...options, write: true });
}

/**
 * Gives the new worktree `target`, when it holds no debug build of its own, a clone of `target/debug` from the linked
 * worktree of the same repository that built last. A sibling with a build in progress is skipped, not waited for, and
 * nothing is copied where it cannot be cloned. Returns the line that says what happened, or null when no sibling
 * qualifies.
 */
export async function cloneSiblingTarget({
  root,
  target,
  allowed,
  operation,
}: {
  root: string;
  target: string;
  /** Whether a warm may carry the checkout's `target/`. */
  allowed: () => Promise<boolean>;
  operation: StimContext;
}): Promise<string | null> {
  const output = join(target, 'target');
  if (!found(join(target, 'Cargo.toml')) || found(output)?.isDirectory() === false) return null;
  if (cargoProfileBuiltAt(output, PROFILE) !== null) return null;
  const siblings = builtSiblings(root, target);
  if (!siblings.length || !(await allowed())) return null;
  const staged = join(output, STAGED);
  const made = await mkdir(output, { recursive: true });
  let kept = '';
  try {
    for (const sibling of siblings) {
      const source = join(sibling, 'target');
      const locks = PROFILE_LOCKS.map((name) => join(source, PROFILE, name));
      const files = ROOT_FILES.filter((name) => found(join(source, name)) && !found(join(output, name)));
      const cloned = await withCargoLocks(
        locks,
        () =>
          clonePairs(operation, [
            [join(source, PROFILE), staged],
            ...files.map((name) => [join(source, name), join(output, name)] as const),
          ]),
        operation.signal,
      );
      if ('kept' in cloned) {
        kept = cloned.kept;
        continue;
      }
      const failure = cloned.value.find((result) => result !== null);
      if (failure) throw new Error(describeCloneFailure(failure));
      await dateSources(sibling, target, staged, operation);
      await removeTemporaryEntryAsync(join(output, PROFILE), operation.signal);
      await rename(staged, join(output, PROFILE));
      return `cloned target/${PROFILE} from ${sibling}, the worktree that built last`;
    }
    throw new Error(kept);
  } catch (error) {
    await removeTemporaryEntryAsync(made ? output : staged);
    throw error;
  }
}
