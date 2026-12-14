import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import chalk from 'chalk';
import type { StimContext } from '@stim-cli/core';
import { trashRoot } from '@stim-cli/core/state';
import {
  claimRemoveCommand,
  isClaimRefusal,
  isClaimUnavailable,
  readClaimSet,
  releaseClaim,
  tryAcquireClaim,
} from '@stim-cli/core/ownership-claim';
import { directorySizeAsync, formatBytes } from '../../fs-util.ts';
import { plural } from '../../command-output.ts';
import { WorkspaceProcessCleanupError } from '../../engine/workspace-process-lock.ts';
import {
  deleteTrashEntry,
  TRASH_CLAIMS,
  TRASH_ENTRY_PREFIX,
  TRASH_MANIFEST,
  type TrashManifest,
} from '../../workspace/worktree-trash.ts';
import { GC_OUTPUT, type GcOutput } from './results.ts';
import { ITEM_TRASH_PREFIX, readItemTrash } from '../../workspace/item-trash.ts';
import { reconcileTrashedArchivePart } from '../../archive.ts';
import { declareSpawnsOn, stopDeclaringSpawnsOn } from '../../engine/spawn-claims.ts';
import { answered, READ_TIMEOUT_MS, Unanswered } from '../../workspace/bounded-read.ts';

interface TrashEntry {
  path: string;
  worktree: string | null;
  removedAt: string | null;
  bytes: number | null;
  willDelete: boolean;
  kept: string | null;
}

export interface TrashReport {
  root: string;
  entries: TrashEntry[];
}

const CLAIM_LABEL = 'worktree trash';

function claimKept(dir: string): { kept: string | null; live: boolean } {
  const survey = readClaimSet(join(dir, TRASH_CLAIMS));
  if (survey.live.length) return { kept: 'a worktree removal is still moving or deleting it', live: true };
  const problem = survey.unresolved[0];
  if (problem)
    return {
      kept: `its ownership claim cannot be verified (${problem.reason}); run \`${claimRemoveCommand(problem.path)}\``,
      live: false,
    };
  return { kept: null, live: false };
}

async function worktreeKept(worktree: string, signal?: AbortSignal): Promise<string | null> {
  try {
    await answered(worktree, () => lstat(worktree), READ_TIMEOUT_MS, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Unanswered) return `its worktree ${worktree} did not answer in time`;
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return `its worktree ${worktree} cannot be checked (${String(code ?? 'unknown error')})`;
  }
  return `its worktree ${worktree} still exists; if it is the one this entry came from, run \`stim worktree remove\` on it to finish the removal, then gc deletes this entry`;
}

async function readManifest(dir: string): Promise<TrashManifest | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, TRASH_MANIFEST), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !('worktree' in parsed) || !('createdAt' in parsed)) return null;
    const { worktree, createdAt } = parsed;
    if (typeof worktree !== 'string' || typeof createdAt !== 'string') return null;
    return 'kind' in parsed && parsed.kind === 'warm' ? { worktree, createdAt, kind: 'warm' } : { worktree, createdAt };
  } catch {
    return null;
  }
}

/** The entries under `$STIM_HOME/trash`, each deletable only with a valid manifest, no live or unresolved ownership claim, and a worktree that is gone. */
export async function collectTrash({
  signal,
  operation,
  itemsOnly = false,
}: { signal?: AbortSignal; operation?: StimContext; itemsOnly?: boolean } = {}): Promise<TrashReport | null> {
  const root = trashRoot();
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return null;
  }
  const entries: TrashEntry[] = [];
  for (const name of names.toSorted()) {
    if (itemsOnly && !name.startsWith(ITEM_TRASH_PREFIX)) continue;
    const path = join(root, name);
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const manifest = name.startsWith(TRASH_ENTRY_PREFIX) ? await readManifest(path) : null;
    const item = name.startsWith(ITEM_TRASH_PREFIX) ? await readItemTrash(path) : null;
    const claim =
      manifest || item
        ? claimKept(path)
        : { kept: 'it has no valid trash.json, so Stim did not create it', live: false };
    const live = claim.live;
    const kept =
      claim.kept ?? (manifest && manifest.kind !== 'warm' ? await worktreeKept(manifest.worktree, signal) : null);
    entries.push({
      path,
      worktree: manifest?.worktree ?? null,
      removedAt: item?.createdAt ?? manifest?.createdAt ?? null,
      bytes: item
        ? (await lstat(join(path, 'entries', 'payload')).catch(() => null))
          ? item.bytes
          : 0
        : live
          ? null
          : await directorySizeAsync(path, { timeoutMs: 'unbounded', signal, operation }),
      willDelete: kept === null,
      kept,
    });
  }
  return entries.length ? { root, entries } : null;
}

/**
 * Deletes what a fresh `collectTrash` marks deletable, each entry under its own exclusive claim, at a low CPU and I/O
 * priority with `throttleIo`. A callback chooses each entry's priority immediately before removal; null leaves the rest.
 */
export async function deleteTrash(
  operation: StimContext | undefined,
  output: GcOutput = GC_OUTPUT,
  throttleIo: boolean | (() => Promise<boolean | null>) = false,
  itemsOnly = false,
  between?: () => Promise<void>,
): Promise<{ count: number; bytes: number; failures: number }> {
  const report = await collectTrash({ signal: operation?.signal, operation, itemsOnly });
  const done = { count: 0, bytes: 0, failures: 0 };
  for (const entry of report?.entries ?? []) {
    if (!entry.willDelete) continue;
    if (!(await lstat(entry.path).catch(() => null))?.isDirectory()) continue;
    const typed = basename(entry.path).startsWith(ITEM_TRASH_PREFIX);
    if (typed && !(await readItemTrash(entry.path))) continue;
    let claim;
    try {
      claim = tryAcquireClaim({ root: join(entry.path, TRASH_CLAIMS), mode: 'exclusive', label: CLAIM_LABEL });
    } catch (error) {
      if (!isClaimRefusal(error) && !isClaimUnavailable(error)) throw error;
      output.record('trash', 'kept', entry.path, { bytes: entry.bytes ?? 0, detail: error.reason });
      continue;
    }
    if (!claim.acquired) {
      if (claim.pending) releaseClaim(claim.pending);
      output.record('trash', 'kept', entry.path, {
        bytes: entry.bytes ?? 0,
        detail: 'a worktree removal is still moving or deleting it',
      });
      continue;
    }
    let retained = false;
    if (operation) declareSpawnsOn(operation, claim.acquired);
    try {
      const item = await readItemTrash(entry.path);
      if (typed && !item) continue;
      const payload = item ? await lstat(join(entry.path, 'entries', 'payload')).catch(() => null) : null;
      if (payload && item?.source.kind === 'archive' && item.source.part)
        await reconcileTrashedArchivePart(item.source.id, item.source.part, operation?.signal);
      const throttled = typeof throttleIo === 'function' ? await throttleIo() : throttleIo;
      if (throttled === null) break;
      await deleteTrashEntry(entry.path, operation, throttled);
      done.count++;
      done.bytes += item ? (payload ? item.bytes : 0) : (entry.bytes ?? 0);
    } catch (error) {
      retained = error instanceof WorkspaceProcessCleanupError && error.claims.includes(claim.acquired);
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      done.failures++;
      const detail = error instanceof Error ? error.message : String(error);
      output.log(chalk.red(`Could not delete ${entry.path}: ${detail}`));
      output.record('trash', 'failed', entry.path, { bytes: entry.bytes ?? 0, detail });
    } finally {
      if (operation) stopDeclaringSpawnsOn(operation, claim.acquired);
      if (!retained) releaseClaim(claim.acquired);
    }
    await between?.();
  }
  if (done.count) {
    output.log(
      chalk.green(
        `Deleted ${plural(done.count, 'worktree trash entry', 'worktree trash entries')} (${formatBytes(done.bytes)})`,
      ),
    );
    output.record('trash', 'done', report?.root ?? trashRoot(), {
      bytes: done.bytes,
      detail: `${plural(done.count, 'entry', 'entries')} deleted`,
    });
  }
  return done;
}
