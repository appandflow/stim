import { lstat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { decideIdleStop } from '../policy/idle.ts';
import { discoveredEvidence } from './discovered-activity.ts';
import type { DiscoveredReads } from './discovered-reads.ts';
import { hiddenEditHold } from './hidden-edits.ts';
import { absent } from './scan-rules.ts';

/** The nearest folder above `path` that holds a `.git` entry, or null; a level that cannot be read throws. */
async function enclosingCheckout(path: string): Promise<string | null> {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir))
    try {
      await lstat(join(dir, '.git'));
      return dir;
    } catch (error) {
      if (!absent(error)) throw error;
    }
  return null;
}

// @ref LLP 0004#removing-a-discovered-worktree-needs-more-evidence -- no Stim record of its files
/**
 * What stops Stim removing a discovered linked worktree, or null: it must have had no activity for `idleMs` by the full
 * evidence (source writes including git-ignored files, last commit, git writes, a completed scan), nothing running from
 * it, no agent session in it and no tracked file hidden from status. Its git-ignored files are disposable state and
 * never hold it. It holds at every pressure level.
 */
export async function discoveredRemovalHold(
  path: string,
  {
    main,
    idleMs,
    reads,
    reduceOnly,
    operation,
  }: { main: string | null; idleMs: number; reads: DiscoveredReads; reduceOnly: boolean; operation?: StimContext },
): Promise<string | null> {
  if (reduceOnly)
    return 'it was found in a tool folder or by the full scan, so Stim reduces its outputs and never removes it';
  let owner: string | null;
  try {
    owner = await enclosingCheckout(path);
  } catch {
    return 'the checkout that holds it cannot be read';
  }
  const toolFolder = (checkout: string | null) =>
    checkout && (path === checkout || path.startsWith(`${checkout}${sep}`))
      ? relative(checkout, path)
          .split(sep)
          .find((name) => name.startsWith('.') && name !== '.worktrees')
      : undefined;
  const inOwner = toolFolder(owner);
  const folder = inOwner ?? toolFolder(main);
  if (folder)
    return `it is managed by another tool (inside ${folder} of ${inOwner && owner !== main ? owner : 'its main checkout'})`;
  if (!(idleMs > 0)) return 'idle.dormantDays is 0, so its idleness cannot be established';
  const now = Date.now();
  const decision = decideIdleStop(await discoveredEvidence(path, { now, idleMs, reads, operation }), {
    idleMs,
    now,
    setting: 'idle.dormantDays',
  });
  if (!decision.stop) return decision.reason;
  if (!main) return 'its main checkout is unknown, so another tool may manage it';
  return hiddenEditHold(path, operation?.signal);
}
