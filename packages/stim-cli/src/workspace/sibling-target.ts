import type { StimContext } from '@stim-cli/core';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { clonePairs, describeCloneFailure } from '../clone.ts';
import { removeTemporaryEntryAsync } from '../temporary.ts';
import { withCargoLocks } from './cargo-lock.ts';
import { cargoProfileBuiltAt, PROFILE_LOCKS } from './cargo-target.ts';
import { childEnvironment } from './git-read.ts';
import { gitAsync } from './git.ts';
import { gitCommonDirOnDisk, linkedWorktreesOnDisk } from './worktree.ts';

const PROFILE = 'debug';
const UNIT_DIRS = ['.fingerprint', 'build'];
const ROOT_FILES = ['CACHEDIR.TAG', '.rustc_info.json'];
const STAGED = '.stim-cloned-debug';

const found = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** The other linked worktrees on `target`'s volume that hold a finished debug build, the most recent build first. */
function builtSiblings(root: string, target: string): string[] {
  const common = gitCommonDirOnDisk(target);
  const device = found(target)?.dev;
  return (common ? linkedWorktreesOnDisk(common) : [])
    .flatMap(({ path }) => {
      const debug = found(join(path, 'target'))?.isDirectory() ? found(join(path, 'target', PROFILE)) : undefined;
      if (!debug?.isDirectory() || debug.dev !== device) return [];
      const builtAt = cargoProfileBuiltAt(join(path, 'target'), PROFILE);
      const sibling = realpathSync(path);
      return builtAt === null || sibling === root || sibling === target ? [] : [{ sibling, builtAt }];
    })
    .toSorted((a, b) => b.builtAt - a.builtAt)
    .map(({ sibling }) => sibling);
}

/** Whether `output`, a new worktree's `target/`, is missing or holds nothing in `debug` but Cargo's empty lock files. */
function holdsNoDebug(output: string): boolean {
  const debug = join(output, PROFILE);
  const [own, ownDebug] = [found(output), found(debug)];
  if (!own || (own.isDirectory() && !ownDebug)) return true;
  if (!own.isDirectory() || !ownDebug?.isDirectory()) return false;
  return readdirSync(debug).every((name) => PROFILE_LOCKS.includes(name) && found(join(debug, name))?.size === 0);
}

/** The workspace members and path dependencies of `checkout`: the packages Cargo.lock names no source for. */
const localPackages = (checkout: string): string[] =>
  readFileSync(join(checkout, 'Cargo.lock'), 'utf8')
    .split(/^\[\[/m)
    .filter((entry) => !/^source = /m.test(entry))
    .flatMap((entry) => /^name = "(.+)"$/m.exec(entry)?.[1] ?? []);

/**
 * Clones `target/debug` of the linked worktree that built last into the new worktree `target`, when that holds no debug
 * build, without the units built from files inside the checkout. A sibling with a build in progress is skipped, not
 * waited for, and nothing is copied where it cannot be cloned.
 * @ref LLP 0005#a-new-worktree-takes-a-siblings-debug-build -- Cargo takes such a unit as fresh with other content
 */
export async function cloneSiblingTarget({
  root,
  target,
  carries,
  report,
  operation,
}: {
  root: string;
  target: string;
  /** Whether a warm from the source checkout may carry `target/`, and nothing withholds that of `sibling`. */
  carries: (sibling: string) => Promise<boolean>;
  report: (line: string) => void;
  operation: StimContext;
}): Promise<void> {
  const output = join(target, 'target');
  if (!found(join(target, 'Cargo.toml')) || !holdsNoDebug(output)) return;
  const siblings = builtSiblings(root, target);
  if (!siblings.length) return;

  const lock = `target/${PROFILE}/${PROFILE_LOCKS[0]}`;
  const ignored = await gitAsync(target, ['check-ignore', lock, ...ROOT_FILES.map((name) => `target/${name}`)], {
    ...childEnvironment(operation.env),
    signal: operation.signal,
    declareFor: operation,
  }).then(
    (paths) => paths.split('\n'),
    (): string[] => [],
  );
  if (!ignored.includes(lock)) return;

  const staged = join(output, STAGED);
  const partial = found(output) ? staged : output;
  let kept = '';
  try {
    for (const sibling of siblings) {
      if (!(await carries(sibling))) continue;
      const local = new Set([...localPackages(target), ...localPackages(sibling)]);
      const source = join(sibling, 'target');
      const cloned = await withCargoLocks(
        PROFILE_LOCKS.map((name) => join(source, PROFILE, name)),
        async () => {
          report(`cloning target/${PROFILE} from ${sibling}, the worktree that built last`);
          await mkdir(staged, { recursive: true });
          const files = ROOT_FILES.filter((name) => ignored.includes(`target/${name}`) && !found(join(output, name)));
          return clonePairs(
            operation,
            [
              ...[...UNIT_DIRS, 'deps'].map((name) => [join(source, PROFILE, name), join(staged, name)] as const),
              ...files.map((name) => [join(source, name), join(output, name)] as const),
            ].filter(([from]) => found(from)),
          );
        },
        operation.signal,
      );
      if ('kept' in cloned) {
        kept = cloned.kept;
        continue;
      }
      const failure = cloned.value.find((result) => result !== null);
      if (failure) throw new Error(describeCloneFailure(failure));
      for (const dir of UNIT_DIRS.map((name) => join(staged, name)).filter(found))
        for (const unit of readdirSync(dir))
          if (local.has(unit) || local.has(unit.replace(/-[0-9a-f]{16}$/, '')))
            await rm(join(dir, unit), { recursive: true });
      await removeTemporaryEntryAsync(join(output, PROFILE), operation.signal);
      await rename(staged, join(output, PROFILE));
      return;
    }
    if (kept) throw new Error(kept);
  } catch (error) {
    await removeTemporaryEntryAsync(partial);
    throw error;
  }
}
