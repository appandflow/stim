import type { Config, ProjectRecord } from '@stim-cli/core/state';
import type { StimContext } from '@stim-cli/core';
import {
  gcMarkFile,
  readGcMark,
  readGcMarks,
  readGcReportCache,
  GC_REPORT_STALE_MS,
  GC_REPORT_IDLE_REFRESH_MS,
} from '@stim-cli/core/state';
import { stat, unlink } from 'node:fs/promises';
import { isAbsentPathBounded, isOnMountedVolume } from '../fs-util.ts';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { loadConfig } from '../workspace/config.ts';
import { targetedCheckouts, type RepositoryListing } from '../workspace/discovery.ts';
import { listedRoots } from '../commands/gc/worktrees.ts';
import { MarkInterrupted, requestMark } from './disk-owner.ts';
import { realpathAsync } from '../commands/gc/paths.ts';
import { answered, hungRead, Unanswered } from '../workspace/bounded-read.ts';
import { markDue, markWriter, type HolderMarkScope } from './marks.ts';
import { inheritDeclaredSpawns, operationState } from '../engine/operation-state.ts';
import { dormantAfterMs, readCheckout, type DeviceReading } from './stages.ts';

class MissingMarkRoot extends Error {}

export async function refreshKnownOutputMark(
  config: Config,
  path: string,
  project: ProjectRecord,
  reading: DeviceReading & { operation: StimContext },
  options: { signal?: AbortSignal; holder?: HolderMarkScope; listings?: Map<string, RepositoryListing> } = {},
): Promise<void> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Unanswered('mark read deadline')), 3_000);
  const signal = AbortSignal.any([
    reading.operation.signal,
    options.signal ?? reading.operation.signal,
    operationState(reading.operation).runSignal ?? reading.operation.signal,
    deadline.signal,
  ]);
  const operation = { ...reading.operation, signal };
  inheritDeclaredSpawns(reading.operation, operation);
  operationState(operation).runSignal = signal;
  try {
    const root = await answered(path, () => realpathAsync(path), 3_000, signal).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        throw new MissingMarkRoot(error.message, { cause: error });
      throw error;
    });
    const previous = readGcMark(root);
    if (!markDue(previous, Date.now(), dormantAfterMs(config, operation.env))) return;
    const holder = options.holder;
    if (holder && (holder.root !== root || holder.markedAt !== previous?.markedAt)) return;
    if (holder && (await answered(root, () => stat(root), 3_000, signal)).dev !== holder.device) return;
    if (!holder && !Object.hasOwn(config.projects, path) && !Object.hasOwn(config.projects, root)) {
      const allowed = await targetedCheckouts(config, listedRoots(), [root], operation, {
        listings: options.listings,
      });
      if (!allowed.some((entry) => entry.path === root)) return;
    }
    const current = await readCheckout(path, project, { ...reading, operation }, 2 * 60_000);
    signal.throwIfAborted();
    await markWriter(config, signal, true, holder ? new Map([[path, holder]]) : undefined)(current);
  } finally {
    clearTimeout(timer);
  }
}

export interface MarkRefreshInput extends Pick<DeviceReading, 'devices' | 'simsFailed'> {
  config: Config;
  known: readonly string[];
  holders: readonly HolderMarkScope[];
  at: number;
  intervalMs: number;
}

const MISSING_ROOT_RETRY_MS = 10 * 60_000;
const missingRootRetryAt = new Map<string, number>();
const reportedMissing = new Set<string>();
let lastAttempted: string | undefined;

/** Deletes the mark of a root that is gone from a mounted volume; false when it is kept or there is none to delete. */
async function dropMissingMark(path: string, signal: AbortSignal): Promise<boolean> {
  // @ref LLP 0001#the-lane-marks-what-each-checkout-could-free -- a root missing from an unmounted volume keeps its mark
  if (!(await isAbsentPathBounded(path, signal)) || !isOnMountedVolume(path)) return false;
  try {
    await unlink(gcMarkFile(path));
    return true;
  } catch {
    return false;
  }
}

/** Refreshes the due marks of known roots; false when pressure work took the disk or the config is unreadable. */
export async function refreshKnownMarks(
  input: MarkRefreshInput,
  operation: StimContext,
  log?: DeviceReading['log'],
): Promise<boolean> {
  const known = new Set([...Object.keys(input.config.projects), ...input.known]);
  for (const path of missingRootRetryAt.keys()) {
    if (!known.has(path)) missingRootRetryAt.delete(path);
  }
  for (const path of reportedMissing) {
    if (!known.has(path)) reportedMissing.delete(path);
  }
  const candidates = [...known];
  const start = lastAttempted ? candidates.indexOf(lastAttempted) + 1 : 0;
  const roots = [...candidates.slice(start), ...candidates.slice(0, start)];
  const signature = JSON.stringify(input.config);
  const listings = new Map<string, RepositoryListing>();
  for (const path of roots) {
    operation.signal.throwIfAborted();
    const now = Date.now();
    if ((missingRootRetryAt.get(path) ?? 0) > now) continue;
    missingRootRetryAt.delete(path);
    const config = loadConfig();
    if (!config) return false;
    if (!markDue(readGcMark(path), now, dormantAfterMs(config, operation.env))) continue;
    lastAttempted = path;
    const asked = requestMark((signal) => {
      const current = loadConfig();
      if (!current) return Promise.resolve();
      const holder =
        Date.now() - input.at <= input.intervalMs && JSON.stringify(current) === signature
          ? input.holders.find(({ root }) => root === path)
          : undefined;
      return refreshKnownOutputMark(
        current,
        path,
        current.projects[path] ?? {},
        { ...input, operation, log },
        { signal, holder, listings },
      );
    });
    const cancel = () => asked.leave();
    operation.signal.addEventListener('abort', cancel, { once: true });
    if (operation.signal.aborted) cancel();
    try {
      await asked.result;
      reportedMissing.delete(path);
    } catch (error) {
      if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
      operation.signal.throwIfAborted();
      if (error instanceof MarkInterrupted) return false;
      if (error instanceof MissingMarkRoot) {
        missingRootRetryAt.set(path, Date.now() + MISSING_ROOT_RETRY_MS);
        if (reportedMissing.has(path)) continue;
        reportedMissing.add(path);
        if (await dropMissingMark(path, operation.signal)) {
          log?.('info', 'gc_mark_dropped', `dropped the cleanup mark of ${path}: the checkout is gone`, { root: path });
          continue;
        }
      }
      log?.('debug', 'gc_mark_refresh_failed', error instanceof Error ? error.message : String(error), { root: path });
      if (error instanceof Unanswered) return true;
    } finally {
      operation.signal.removeEventListener('abort', cancel);
    }
  }
  lastAttempted = undefined;
  return true;
}

const REPORT_BUDGET_MS = 15 * 60_000;
let reportFailedAt = -Infinity;

/**
 * Sweeps the shared gc report into `$STIM_HOME/gc/report-cache.json` right after a complete mark refresh, so its plan
 * reads fresh marks: once the cached report is `GC_REPORT_STALE_MS` old and a mark was written after it, or
 * `GC_REPORT_IDLE_REFRESH_MS` old, or read at another level than normal; not within `GC_REPORT_STALE_MS` of a failed
 * sweep or while a timed-out read of this isolate is pending. The sweep runs as a report with a 15 minute budget.
 */
export async function refreshGcReport(operation: StimContext, log?: DeviceReading['log']): Promise<void> {
  // @ref LLP 0001#stimd-keeps-the-gc-report-fresh -- swept after a complete mark refresh
  if (Date.now() - reportFailedAt < GC_REPORT_STALE_MS || hungRead() !== null) return;
  const cached = readGcReportCache();
  if (cached && cached.report.level === 'normal') {
    const measuredAt = Date.parse(cached.measuredAt);
    const age = Date.now() - measuredAt;
    if (age < GC_REPORT_STALE_MS) return;
    if (age < GC_REPORT_IDLE_REFRESH_MS && !readGcMarks().some(({ markedAt }) => Date.parse(markedAt) > measuredAt))
      return;
  }
  const [{ saveGcReportCache }, { sweepGcReportBounded }] = await Promise.all([
    import('../commands/gc.ts'),
    import('../stimd/gc-item.ts'),
  ]);
  try {
    const cache = await sweepGcReportBounded(operation, REPORT_BUDGET_MS);
    operation.signal.throwIfAborted();
    saveGcReportCache(cache);
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    operation.signal.throwIfAborted();
    reportFailedAt = Date.now();
    log?.('warn', 'gc_report_refresh_failed', error instanceof Error ? error.message : String(error));
  }
}
