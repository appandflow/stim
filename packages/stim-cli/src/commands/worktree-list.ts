import type { StimContext } from '@stim-cli/core';
import {
  readDiskUsage,
  readDiskUsageCloneGroup,
  readDiskUsagePartial,
  readGcMark,
  readGcMarks,
  type DaemonMode,
  type DiskMeasure,
} from '@stim-cli/core/state';
import { resolveMaintenanceSettings, type MaintenanceSettings } from '../stimd/passes/settings.ts';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineOp, type Op } from '../cli/define-op.ts';
import { runProcessOperation } from '../cli-operation.ts';
import { freshMeasure, refreshMeasure, trustedMeasure, unchangedSince } from '../disk-usage.ts';
import { daemonMode } from '../daemon/mode.ts';
import { formatLongDuration, phaseLine, plural } from '../command-output.ts';
import { formatSize } from '../fs-util.ts';
import {
  insideGitCheckout,
  listWorktreesAsync,
  resolveSourceCheckoutAsync,
  type WorktreeEntry,
} from '../workspace/worktree.ts';
import { canonicalPath } from './gc/paths.ts';
import { openGitReads } from '../workspace/git-reads.ts';
import { startWorktreeSizes } from './worktree-list-job.ts';
import { ARTIFACT_DIRS } from '../workspace/regenerable-dirs.ts';

const DAY = 86_400_000;
const OLD_DAYS = 30;
const LARGE_BYTES = 1024 ** 3;
const BUDGET_MS = 120_000;
const WALK_TIMEOUT_MS = 30_000;
const MEASURE_OPTIONS = { private: true, maxAgeMs: 60 * 60_000 };
const REFRESH_HINT = '; run with --refresh to measure them now';

interface ListingEntry {
  path: string;
  branch: string | null;
  idleDays: number | null;
  realBytes: number | null;
  apparentBytes: number | null;
  /** Set when a walk left part of the worktree out, so `realBytes` and `apparentBytes` are lower bounds. */
  partial?: true;
  measuredAt: string | null;
  /** Set when the saved size is past its freshness rule, so it may no longer match the disk. */
  stale?: true;
  /** Set when this call started measuring the worktree's missing or stale sizes after it returns. */
  measuring?: true;
  willRemove: boolean | null;
  reason: string | null;
  detail: string | null;
  checkedAt: string | null;
  old: boolean;
  large: boolean;
}

interface Summary {
  count: number;
  realBytes: number;
  realPartial?: true;
  unmeasured: number;
  stale: number;
  oldestStaleMeasuredAt: string | null;
  unchecked: number;
  removeBytes: number;
  removePartial?: true;
  keptBytes: number;
  keptPartial?: true;
  kept: { reason: string; count: number; realBytes: number; partial?: true }[];
}

function applyRemovalSettings(entry: ListingEntry, finished: boolean, settings: MaintenanceSettings): void {
  if (!entry.willRemove) return;
  const setting = !settings.removeFinishedWorktrees
    ? 'maintenance.removeFinishedWorktrees is off'
    : finished
      ? null
      : !settings.removeIdleWorktrees
        ? 'maintenance.removeIdleWorktrees is off'
        : settings.olderThanDays <= 0
          ? 'maintenance.olderThanDays is 0'
          : null;
  if (!setting) return;
  entry.willRemove = false;
  entry.reason = 'removal-off';
  entry.detail = `${entry.detail}; cleanup would remove it but ${setting}`;
}

function lowerBound(entry: ListingEntry): boolean {
  return entry.partial === true && entry.realBytes !== null;
}

function summarize(entries: ListingEntry[]): Summary {
  const kept = new Map<string, Summary['kept'][number]>();
  for (const entry of entries) {
    if (entry.willRemove !== false || !entry.reason) continue;
    const group = kept.get(entry.reason) ?? { reason: entry.reason, count: 0, realBytes: 0 };
    group.count++;
    group.realBytes += entry.realBytes ?? 0;
    if (lowerBound(entry)) group.partial = true;
    kept.set(entry.reason, group);
  }
  const sum = (select: (entry: ListingEntry) => boolean) =>
    entries.filter(select).reduce((bytes, entry) => bytes + (entry.realBytes ?? 0), 0);
  const bound = (select: (entry: ListingEntry) => boolean) =>
    entries.some((entry) => select(entry) && lowerBound(entry));
  return {
    count: entries.length,
    realBytes: sum(() => true),
    ...(bound(() => true) ? { realPartial: true as const } : {}),
    unmeasured: entries.filter((entry) => entry.realBytes === null).length,
    stale: entries.filter((entry) => entry.stale).length,
    oldestStaleMeasuredAt:
      entries
        .flatMap((entry) => (entry.stale && entry.measuredAt ? [entry.measuredAt] : []))
        .toSorted((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null,
    unchecked: entries.filter((entry) => entry.willRemove === null).length,
    removeBytes: sum((entry) => entry.willRemove === true),
    ...(bound((entry) => entry.willRemove === true) ? { removePartial: true as const } : {}),
    keptBytes: sum((entry) => entry.willRemove === false),
    ...(bound((entry) => entry.willRemove === false) ? { keptPartial: true as const } : {}),
    kept: [...kept.values()].toSorted((a, b) => b.realBytes - a.realBytes || a.reason.localeCompare(b.reason)),
  };
}

function restKey(root: string): string {
  return root + sep + '.';
}

function dependencies(root: string): string[] {
  return ARTIFACT_DIRS.dependencies.map((dir) => join(root, dir));
}

function wholeWalk(root: string): boolean {
  // real-size counts a file shared between two measured paths as private in neither, as a store and node_modules are.
  if (existsSync(join(root, '.pnpm-store'))) return true;
  try {
    return ![join(root, 'ios'), ...dependencies(root)].every(
      (path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? true,
    );
  } catch {
    return true;
  }
}

function restTargets(root: string): string[] {
  const skip = new Set(dependencies(root));
  const visit = (dir: string): string[] => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [dir];
    }
    return names.flatMap((name) => {
      const path = join(dir, name);
      if (skip.has(path)) return [];
      return [...skip].some((tree) => tree.startsWith(path + sep)) ? visit(path) : [path];
    });
  };
  return visit(root);
}

function sizes(root: string): Pick<ListingEntry, 'realBytes' | 'apparentBytes' | 'partial' | 'measuredAt'> {
  const whole = readDiskUsage(root);
  if (!wholeWalk(root)) {
    const paths = [...dependencies(root), restKey(root)];
    const parts = paths.map((path) => trustedMeasure(path));
    if (parts.every((part) => part !== null)) {
      const measuredAt = parts.map((part) => part.measuredAt).toSorted()[0] ?? null;
      const rest = parts.at(-1);
      if (measuredAt !== null && rest && (!whole || Date.parse(whole.measuredAt) <= Date.parse(rest.measuredAt)))
        return {
          realBytes: parts.some((part) => part.privateBytes == null)
            ? null
            : parts.reduce((sum, part) => sum + (part.privateBytes ?? 0), 0),
          apparentBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
          ...(paths.some((path) => readDiskUsagePartial(path)) ? { partial: true as const } : {}),
          measuredAt,
        };
    }
  }
  return {
    realBytes: whole?.privateBytes ?? null,
    apparentBytes: whole?.bytes ?? null,
    ...(whole && readDiskUsagePartial(root) ? { partial: true as const } : {}),
    measuredAt: whole?.measuredAt ?? null,
  };
}

function linked(entries: WorktreeEntry[], repository: string): WorktreeEntry[] {
  return entries.filter((entry) => !entry.bare && !entry.prunable && canonicalPath(entry.path) !== repository);
}

function idleDays(times: (number | null | undefined)[], now: number): number | null {
  const known = times.filter((time): time is number => time != null && Number.isFinite(time));
  return known.length ? Math.max(0, Math.floor((now - Math.max(...known)) / DAY)) : null;
}

/**
 * Whether the worktree root, its root `target/` and the fixed build output folders gained or lost no entry since
 * `measure`, so a build that creates or empties one of them makes the worktree's measurement stale. Growth inside an
 * existing profile and output elsewhere move none of their mtimes and wait for the hour.
 */
function buildOutputsUnchanged(root: string): (measure: DiskMeasure) => boolean {
  return (measure) =>
    [root, ...[...ARTIFACT_DIRS.build, 'target'].map((dir) => join(root, dir)).filter((dir) => existsSync(dir))].every(
      (dir) => unchangedSince(dir, measure),
    );
}

interface SizeJob {
  path: string;
  root: string;
  options: {
    private?: boolean;
    maxAgeMs?: number;
    valid?: (measure: DiskMeasure) => boolean;
    targets?: () => string[];
  };
}

/**
 * The size-cache entries of `roots` that are missing or stale: dependency trees follow their install and clone-group
 * validity rule, or with `assumeCloneGroups` take every recorded clone group as unchanged, which reads no sibling
 * worktree; the rest is stale after an hour, or once the worktree root or a build output folder changed after its walk. A worktree with a project-local .pnpm-store or a linked ios is one
 * whole entry.
 */
function dueSizeJobs(roots: readonly string[], { assumeCloneGroups = false } = {}): SizeJob[] {
  return roots
    .flatMap((root) =>
      wholeWalk(root)
        ? [{ path: root, root, options: { ...MEASURE_OPTIONS, valid: buildOutputsUnchanged(root) } }]
        : [
            ...dependencies(root).map((path) => ({ path, root, options: {} })),
            {
              path: restKey(root),
              root,
              options: { ...MEASURE_OPTIONS, valid: buildOutputsUnchanged(root), targets: () => restTargets(root) },
            },
          ],
    )
    .filter(
      ({ path, options }) =>
        !freshMeasure(path, {
          ...options,
          ...(assumeCloneGroups ? { cloneGroup: readDiskUsageCloneGroup(path) ?? undefined } : {}),
        }),
    );
}

async function listedWorktrees(
  repositories: readonly string[],
  operation?: StimContext,
): Promise<{ repository: string; entries: WorktreeEntry[] }[]> {
  return Promise.all(
    [...new Set(repositories.map(canonicalPath))].toSorted().map(async (repository) => ({
      repository,
      entries: linked(
        await listWorktreesAsync(repository, { env: operation?.env, signal: operation?.signal, declareFor: operation }),
        repository,
      ),
    })),
  );
}

/**
 * Walks the missing and stale size-cache entries of the linked worktrees of `repositories`, one at a time under the
 * machine-wide walk claim, for at most 30 seconds each and two minutes in all, and stops when another process holds it.
 * The order is random, so a few trees whose walks always time out cannot use every run's budget before the others.
 * `stim worktree list` starts it detached.
 */
export async function measureWorktreeSizes(
  repositories: readonly string[],
  operation?: StimContext,
  onDue?: (worktrees: number) => void,
): Promise<void> {
  const listed = await listedWorktrees(repositories, operation);
  const roots = listed.flatMap(({ entries }) => entries.map((entry) => canonicalPath(entry.path)));
  const deadline = Date.now() + BUDGET_MS;
  const jobs = dueSizeJobs(roots);
  onDue?.(new Set(jobs.map((job) => job.root)).size);
  const due = jobs.map((job) => ({ job, order: Math.random() })).toSorted((a, b) => a.order - b.order);
  for (const {
    job: { path, options },
  } of due) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const { outcome } = await refreshMeasure(path, {
      ...options,
      timeoutMs: Math.min(WALK_TIMEOUT_MS, remaining),
      claim: true,
      operation,
      admit: () => Date.now() < deadline,
    });
    if (outcome === 'busy') return;
  }
}

/** Builds a listing from saved observations and the saved sizes, at any age, marking those past freshness; it walks nothing. */
export async function worktreeListPayload(
  repositories: readonly string[],
  { operation, scope = 'repository' }: { operation?: StimContext; scope?: 'repository' | 'machine' } = {},
): Promise<{
  scope: 'repository' | 'machine';
  daemonMode: DaemonMode;
  repositories: {
    repository: string;
    checkedAt: string | null;
    oldestCheckedAt: string | null;
    worktrees: ListingEntry[];
    summary: Summary;
  }[];
  total: Summary;
}> {
  const settings = resolveMaintenanceSettings(undefined, operation?.env ?? process.env);
  const listed = await listedWorktrees(repositories, operation);
  const now = Date.now();
  const due = new Set(
    dueSizeJobs(
      listed.flatMap(({ entries }) => entries.map((entry) => canonicalPath(entry.path))),
      { assumeCloneGroups: true },
    ).map(({ root }) => root),
  );
  const result = listed.map(({ repository, entries }) => {
    const worktrees: ListingEntry[] = entries.map((entry) => {
      const path = canonicalPath(entry.path);
      const observation = (readGcMark(entry.path) ?? readGcMark(path))?.worktree;
      const idle = idleDays(
        [
          observation?.lastUsedAt ? Date.parse(observation.lastUsedAt) : null,
          observation?.activity ? Date.parse(observation.activity.at) : null,
        ],
        now,
      );
      const disk = sizes(path);
      const item: ListingEntry = {
        path,
        branch: entry.branch ?? null,
        idleDays: idle,
        ...disk,
        ...(due.has(path) && disk.measuredAt !== null ? { stale: true as const } : {}),
        willRemove: observation ? !observation.keep : null,
        reason: observation?.keep?.code ?? null,
        detail: observation
          ? (observation.keep?.reason.replace(/^kept: /, '') ?? observation.finished?.reason ?? 'no reason to keep it')
          : null,
        checkedAt: observation?.markedAt ?? null,
        old: idle !== null && idle >= OLD_DAYS,
        large: disk.realBytes !== null && disk.realBytes >= LARGE_BYTES,
      };
      applyRemovalSettings(item, observation?.finished != null || observation?.emptyBranch === true, settings);
      return item;
    });
    sortEntries(worktrees);
    const checks = worktrees
      .flatMap((entry) => (entry.checkedAt ? [entry.checkedAt] : []))
      .toSorted((a, b) => Date.parse(a) - Date.parse(b));
    return {
      repository,
      checkedAt: checks.at(-1) ?? null,
      oldestCheckedAt: checks[0] ?? null,
      worktrees,
      summary: summarize(worktrees),
    };
  });
  return {
    scope,
    daemonMode: daemonMode(operation?.env),
    repositories: result,
    total: summarize(result.flatMap((repo) => repo.worktrees)),
  };
}

export function worktreeCheckAgeLine(
  checkedAt: string | null,
  oldestCheckedAt: string | null,
  now: number = Date.now(),
): string {
  if (checkedAt === null)
    return 'The maintenance worktree check has not run for this repository; run stim worktree list in this repository for current verdicts.';
  const newest = Date.parse(checkedAt);
  const oldest = oldestCheckedAt === null ? newest : Date.parse(oldestCheckedAt);
  return `checked ${formatLongDuration(Math.max(0, now - newest))} ago${newest - oldest > DAY ? `, oldest ${formatLongDuration(Math.max(0, now - oldest))} ago` : ''}`;
}

function sortEntries(entries: ListingEntry[]): void {
  entries.sort((a, b) => (b.realBytes ?? -1) - (a.realBytes ?? -1) || a.path.localeCompare(b.path));
}

function staleClause(summary: Summary): string {
  if (!summary.stale) return '';
  const age = formatLongDuration(Math.max(0, Date.now() - Date.parse(summary.oldestStaleMeasuredAt ?? '')));
  return `; ${plural(summary.stale, 'size')} out of date, oldest measured ${age} ago`;
}

export function summaryLine(summary: Summary): string {
  return `${plural(summary.count, 'worktree')}; ${formatSize({ bytes: summary.realBytes, partial: summary.realPartial })} real; ${summary.unmeasured} without a known real size${staleClause(summary)}; cleanup removes ${formatSize({ bytes: summary.removeBytes, partial: summary.removePartial })}; reclaimable kept ${formatSize({ bytes: summary.keptBytes, partial: summary.keptPartial })}${summary.kept.length ? ` (${summary.kept.map((group) => `${group.reason}: ${group.count}, ${formatSize({ bytes: group.realBytes, partial: group.partial })}`).join('; ')})` : ''}${summary.unchecked ? `; ${summary.unchecked} not checked` : ''}`;
}

export const listOp: Op = defineOp({
  name: 'list',
  description:
    "List this repository's linked worktrees with their real and apparent size, idle time and what cleanup does with each; reads only",
  options: {
    all: {
      flags: '--all',
      description:
        'list the linked worktrees of every repository the maintenance worktree check has observed on this machine, from its saved verdicts',
    },
    json: { flags: '--json', description: 'print the listing as one JSON payload' },
    refresh: {
      flags: '--refresh',
      description:
        'measure the sizes that are missing or out of date before printing, within the usual walk budget, instead of after it returns',
    },
  },
  run: async ({ options }) => {
    const { value, interrupted } = await runProcessOperation(process.cwd(), async (operation) => {
      const closeGitReads = openGitReads(operation);
      try {
        return await list(operation);
      } finally {
        closeGitReads();
      }
    });
    process.exitCode = interrupted ?? value ?? 1;
    async function list(operation: StimContext): Promise<number> {
      const source = await resolveSourceCheckoutAsync(operation.cwd, {
        env: operation.env,
        signal: operation.signal,
        declareFor: operation,
      });
      if (!options.all && 'refusal' in source) {
        const noRepository = !source.entries.length;
        const gitFailed = noRepository && insideGitCheckout(operation.cwd);
        const message = gitFailed
          ? `git could not list the worktrees of the repository at ${operation.cwd}.`
          : noRepository
            ? 'No git repository was found from this directory.'
            : source.refusal;
        const remedy = gitFailed
          ? 'Run git worktree list here to see why, fix it, then run stim worktree list again.'
          : noRepository
            ? 'Run stim worktree list inside a git repository, or pass --all.'
            : 'Run the commands in the message, then run it again.';
        console.error(noRepository ? `${message} ${remedy}` : message);
        if (options.json) console.log(JSON.stringify({ code: 'STIM_BAD_ARG', message, remedy }));
        return 1;
      }
      const repositories = new Set<string>('refusal' in source ? [] : [source.path]);
      if (options.all)
        for (const mark of readGcMarks())
          if (mark.worktree?.source && existsSync(mark.worktree.source)) repositories.add(mark.worktree.source);
      if (options.refresh)
        await measureWorktreeSizes([...repositories], operation, (count) => {
          if (count) console.error(phaseLine('sizes', `measuring ${plural(count, 'worktree')}`));
        });
      const payload = await worktreeListPayload([...repositories], {
        operation,
        scope: options.all ? 'machine' : 'repository',
      });
      const due = new Set(
        payload.repositories.flatMap((repo) =>
          repo.worktrees.flatMap((entry) => (entry.stale || entry.apparentBytes === null ? [entry.path] : [])),
        ),
      );
      if (
        due.size &&
        startWorktreeSizes(
          payload.repositories.map((repo) => repo.repository),
          operation.env,
        )
      )
        for (const repo of payload.repositories)
          for (const entry of repo.worktrees) if (due.has(entry.path)) entry.measuring = true;
      if (options.all && payload.daemonMode === 'off')
        console.error(
          'Automatic maintenance is off on this machine, so saved verdicts are not refreshed. Run stim worktree list in a repository to check it now.',
        );
      if (!options.all) {
        const settings = resolveMaintenanceSettings(undefined, operation.env);
        const roots = payload.repositories.flatMap((repo) => repo.worktrees.map((entry) => entry.path));
        const { collectWorktreeSweep, worktreeRemovalReason, worktreeActivityOfAsync } =
          await import('./gc/worktrees.ts');
        const sweep = await collectWorktreeSweep({
          idle: false,
          olderThan: null,
          refresh: false,
          now: Date.now(),
          operation,
          within: roots,
        });
        for (const repo of payload.repositories) {
          repo.checkedAt = new Date(sweep.now).toISOString();
          repo.oldestCheckedAt = repo.checkedAt;
          for (const entry of repo.worktrees) {
            const verdict = sweep.worktrees.find((candidate) => canonicalPath(candidate.path) === entry.path);
            if (!verdict) {
              Object.assign(entry, { willRemove: null, reason: null, detail: null, checkedAt: null });
              continue;
            }
            entry.willRemove = !verdict.skipped;
            entry.reason = verdict.skipCode;
            entry.detail = verdict.skipped?.replace(/^kept: /, '') ?? worktreeRemovalReason(verdict, sweep);
            applyRemovalSettings(entry, true, settings);
            entry.checkedAt = new Date(sweep.now).toISOString();
            const activity =
              verdict.idleDays === null && verdict.activity === null
                ? await worktreeActivityOfAsync(entry.path, [], operation)
                : verdict.activity;
            entry.idleDays = idleDays(
              [verdict.idleDays === null ? null : sweep.now - verdict.idleDays * DAY, activity?.at],
              sweep.now,
            );
            entry.old = entry.idleDays !== null && entry.idleDays >= OLD_DAYS;
          }
          repo.summary = summarize(repo.worktrees);
        }
        payload.total = summarize(payload.repositories.flatMap((repo) => repo.worktrees));
      }
      for (const repo of payload.repositories) sortEntries(repo.worktrees);
      if (options.json) console.log(JSON.stringify(payload));
      else {
        for (const repo of payload.repositories) {
          if (options.all)
            console.log(`${repo.repository} | ${worktreeCheckAgeLine(repo.checkedAt, repo.oldestCheckedAt)}`);
          for (const entry of repo.worktrees) {
            const rel = relative(repo.repository, entry.path);
            const path = rel && !rel.startsWith(`..${sep}`) && rel !== '..' ? rel : entry.path;
            const size =
              entry.apparentBytes === null
                ? entry.measuring
                  ? 'measuring'
                  : 'not measured'
                : `${entry.realBytes === null ? 'real unknown' : `${formatSize({ bytes: entry.realBytes, partial: entry.partial })} real`}, ${formatSize({ bytes: entry.apparentBytes, partial: entry.partial })} apparent${entry.stale && entry.measuredAt ? `, measured ${formatLongDuration(Math.max(0, Date.now() - Date.parse(entry.measuredAt)))} ago` : ''}`;
            const state =
              entry.willRemove === null
                ? 'not checked'
                : `${entry.willRemove ? 'removed by cleanup' : 'kept'}: ${entry.detail}`;
            console.log(
              `${path} | ${entry.branch ?? 'detached'} | idle ${entry.idleDays === null ? '?' : `${entry.idleDays}d`} | ${size} | ${state}${entry.old ? ' | old' : ''}${entry.large ? ' | large' : ''}`,
            );
          }
          console.log(`${summaryLine(repo.summary)}${!options.all && repo.summary.stale ? REFRESH_HINT : ''}`);
        }
        if (options.all)
          console.log(
            `${payload.repositories.length} repositories; ${summaryLine(payload.total)}${payload.total.stale ? REFRESH_HINT : ''}`,
          );
      }
      return 0;
    }
  },
});
