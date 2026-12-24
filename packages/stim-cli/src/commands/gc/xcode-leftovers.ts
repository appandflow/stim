import { randomUUID } from 'node:crypto';
import { readdirSync, renameSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isScopedHome, type StimContext } from '@stim-cli/core';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { userHome } from '@stim-cli/core/state';
import { runOperationFile } from '../../engine/operation-exec.ts';
import { getExecutor } from '../../exec.ts';
import { formatBytes, measuredDirectorySizeAsync } from '../../fs-util.ts';
import { parseSimctlList } from '../../devices/ios.ts';
import { deleteXcodeTestClone } from '../../devices/teardown.ts';
import { orphanedDerivedData } from '../../devices/machine-cache-usage.ts';
import { machineCleanupRefusal, XCODE_RUNNING } from '../../stimd/passes/unowned.ts';
import { readCommandLinesAsync } from '../../workspace/running-from.ts';

const DAY_MS = 86_400_000;
const SIZE_TIMEOUT_MS = 60_000;
const SIMCTL_TIMEOUT_MS = 60_000;

/** Xcode names a project's DerivedData folder `<Name>-<28 lowercase letters>`. */
const PROJECT_ENTRY = /^.+-[a-z]{28}$/;

interface XcodeLeftover {
  /** The DerivedData folder, or the test clone's UDID. */
  target: string;
  path: string;
  bytes: number;
  /** The newest change to its use marks when planned, or null for a folder an unfinished deletion left aside. */
  used: number | null;
}

export interface XcodeLeftovers {
  root: string;
  entries: XcodeLeftover[];
  /** What the entries are and why they go. */
  reason: string;
  /** Why nothing is taken now, or null. */
  kept: string | null;
}

async function xcodeBusy(signal?: AbortSignal): Promise<string | null> {
  const commands = await readCommandLinesAsync(signal);
  if (!commands) return 'the running processes cannot be listed';
  const busy = commands.find(({ pid, line }) => pid !== process.pid && XCODE_RUNNING.test(line));
  return busy ? `an Xcode process runs: ${busy.line.slice(0, 120)}` : null;
}

function newestMtime(paths: readonly string[]): number | null {
  let newest: number | null = null;
  for (const path of paths) {
    try {
      const { mtimeMs } = statSync(path);
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {}
  }
  return newest;
}

const STAGED = '.stim-delete-';

function formatIdleWindow(days: number): string {
  const minutes = Math.round(days * 24 * 60);
  if (days >= 1) return `${Number(days.toFixed(1))} ${days === 1 ? 'day' : 'days'}`;
  if (minutes >= 60) {
    const hours = Math.round(minutes / 60);
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

const derivedDataUseMarks = (path: string) => [path, join(path, 'info.plist'), join(path, 'Logs', 'Build')];

// @ref LLP 0003#xcode-deriveddata-goes-by-age -- a live project's folder goes only under disk pressure
/**
 * The project folders in Xcode's DerivedData to delete: one whose recorded workspace is gone, unused for
 * `olderThanDays`, and under disk pressure any project folder unused for `pressureIdleDays`. Use is the newest
 * change to the folder, its `info.plist` (Xcode rewrites it when it opens or builds the project) and `Logs/Build`.
 * Nothing goes while an Xcode build or test runs.
 */
export async function collectDerivedData({
  now,
  olderThanDays,
  pressureIdleDays = null,
  operation,
}: {
  now: number;
  olderThanDays: number;
  /** `idle.dormantDays` when disk pressure plans the sweep, or null. */
  pressureIdleDays?: number | null;
  operation?: StimContext;
}): Promise<XcodeLeftovers | null> {
  const env = operation?.env ?? process.env;
  if (process.platform !== 'darwin' || isScopedHome(env)) return null;
  const root = join(userHome(env), 'Library', 'Developer', 'Xcode', 'DerivedData');
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => PROJECT_ENTRY.test(name) || name.startsWith(STAGED));
  } catch {
    return null;
  }
  const orphans = new Map(
    (await orphanedDerivedData(env, [], operation)).map(({ dir, workspacePath }) => [dir, workspacePath]),
  );
  const groups: Record<'gone' | 'idle' | 'staged', string[]> = { gone: [], idle: [], staged: [] };
  const usedAt = new Map<string, number>();
  for (const name of names) {
    operation?.signal.throwIfAborted();
    const path = join(root, name);
    if (name.startsWith(STAGED)) {
      groups.staged.push(path);
      continue;
    }
    const used = newestMtime(derivedDataUseMarks(path));
    if (used === null) continue;
    usedAt.set(path, used);
    const idle = now - used;
    if (orphans.has(path) && olderThanDays > 0 && idle >= olderThanDays * DAY_MS) groups.gone.push(path);
    else if (pressureIdleDays !== null && pressureIdleDays > 0 && idle >= pressureIdleDays * DAY_MS)
      groups.idle.push(path);
  }
  const paths = [...groups.gone, ...groups.idle, ...groups.staged];
  const reason = `Xcode DerivedData project folders: ${[
    groups.gone.length && `${groups.gone.length} whose workspace is gone, unused for ${olderThanDays} days`,
    groups.idle.length &&
      pressureIdleDays !== null &&
      `${groups.idle.length} unused for ${formatIdleWindow(pressureIdleDays)} under disk pressure`,
    groups.staged.length && `${groups.staged.length} left by an unfinished deletion`,
  ]
    .filter(Boolean)
    .join('; ')}`;
  if (!paths.length) return { root, entries: [], reason, kept: null };
  const kept = await xcodeBusy(operation?.signal);
  const entries: XcodeLeftover[] = [];
  for (const path of paths) {
    const bytes = kept
      ? null
      : await measuredDirectorySizeAsync(path, { timeoutMs: SIZE_TIMEOUT_MS, signal: operation?.signal });
    entries.push({ target: path, path, bytes: bytes ?? 0, used: usedAt.get(path) ?? null });
  }
  return { root, entries, reason, kept };
}

/**
 * Xcode's parallel-testing clones in simctl's `testing` device set that are shut down and whose `device.plist`
 * (rewritten on every boot and shutdown) is unmodified for `olderThanDays`. Their `data/` folder changes whenever the
 * set is listed, so it says nothing about use. Nothing goes while an Xcode build or test runs.
 */
export async function collectTestClones({
  now,
  olderThanDays,
  operation,
}: {
  now: number;
  olderThanDays: number;
  operation?: StimContext;
}): Promise<XcodeLeftovers | null> {
  const env = operation?.env ?? process.env;
  if (process.platform !== 'darwin' || isScopedHome(env) || olderThanDays <= 0) return null;
  const root = join(userHome(env), 'Library', 'Developer', 'XCTestDevices');
  try {
    if (!readdirSync(root).length) return null;
  } catch {
    return null;
  }
  let listed: ReturnType<typeof parseSimctlList>;
  try {
    const listing = await runOperationFile(
      operation,
      getExecutor(),
      'xcrun',
      ['simctl', '--set', 'testing', 'list', 'devices', '--json'],
      { timeoutMs: SIMCTL_TIMEOUT_MS, killSignal: 'SIGKILL', cwd: operation?.cwd },
    );
    listed = parseSimctlList(listing, { includeUnavailable: true });
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    operation?.signal.throwIfAborted();
    return {
      root,
      entries: [],
      reason: '',
      kept: `the test clones cannot be listed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const entries: XcodeLeftover[] = [];
  for (const clone of listed) {
    if (clone.state !== 'Shutdown' || !clone.dataPath) continue;
    const path = dirname(clone.dataPath);
    const used = newestMtime([join(path, 'device.plist')]);
    if (used === null || now - used < olderThanDays * DAY_MS) continue;
    entries.push({ target: clone.udid, path, bytes: clone.dataPathSize ?? 0, used });
  }
  return {
    root,
    entries,
    reason: `${entries.length} Xcode parallel-testing simulator clones, shut down and unused for ${olderThanDays} days`,
    kept: entries.length ? await xcodeBusy(operation?.signal) : null,
  };
}

export interface XcodeLeftoverResult {
  status: 'done' | 'kept' | 'failed';
  bytes: number;
  detail: string;
}

function summary(
  removed: readonly XcodeLeftover[],
  failures: readonly string[],
  used: number,
  stopped: string | null,
): XcodeLeftoverResult {
  const notes = [used ? `kept ${used} used since planning` : '', stopped ? `stopped: ${stopped}` : ''].filter(Boolean);
  if (!removed.length && !failures.length) return { status: 'kept', bytes: 0, detail: notes.join('; ') };
  const bytes = removed.reduce((sum, entry) => sum + entry.bytes, 0);
  const detail = [
    `removed ${removed.length} (${formatBytes(bytes)})`,
    ...notes,
    ...(failures.length ? [`failed: ${failures.join('; ')}`] : []),
  ].join('; ');
  return { status: removed.length ? 'done' : 'failed', bytes, detail };
}

/**
 * Collects again and deletes what still qualifies: each DerivedData folder renamed aside on its volume, then removed.
 * Right before each rename it lists the processes and reads the folder's use marks again, since measuring the folders
 * can take minutes: it stops at the first Xcode process and keeps a folder used since planning.
 */
export async function deleteDerivedData(
  options: Parameters<typeof collectDerivedData>[0],
): Promise<XcodeLeftoverResult> {
  const found = await collectDerivedData(options);
  const refusal = machineCleanupRefusal(
    options.operation?.env ?? process.env,
    found?.entries.map((entry) => entry.path),
  );
  if (refusal) return { status: 'kept', bytes: 0, detail: refusal };
  if (!found?.entries.length) return { status: 'kept', bytes: 0, detail: 'no DerivedData folder qualifies any more' };
  if (found.kept) return { status: 'kept', bytes: 0, detail: found.kept };
  const removed: XcodeLeftover[] = [];
  const failures: string[] = [];
  let used = 0;
  let stopped: string | null = null;
  for (const entry of found.entries) {
    options.operation?.signal.throwIfAborted();
    stopped = await xcodeBusy(options.operation?.signal);
    if (stopped) break;
    if (entry.used !== null && newestMtime(derivedDataUseMarks(entry.path)) !== entry.used) {
      used++;
      continue;
    }
    try {
      const aside = entry.path.startsWith(join(found.root, STAGED))
        ? entry.path
        : join(found.root, `${STAGED}${randomUUID()}`);
      if (aside !== entry.path) renameSync(entry.path, aside);
      await rm(aside, { recursive: true, force: true });
      removed.push(entry);
    } catch (error) {
      failures.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return summary(removed, failures, used, stopped);
}

/**
 * Collects again and deletes each clone that still qualifies with `xcrun simctl --set testing delete <udid>`. Each
 * delete can take minutes, so before each one it collects again: it stops when an Xcode process runs and keeps a clone
 * that no longer qualifies.
 */
export async function deleteTestClones(options: Parameters<typeof collectTestClones>[0]): Promise<XcodeLeftoverResult> {
  const found = await collectTestClones(options);
  const refusal = machineCleanupRefusal(
    options.operation?.env ?? process.env,
    found?.entries.map((entry) => entry.path),
  );
  if (refusal) return { status: 'kept', bytes: 0, detail: refusal };
  if (!found?.entries.length) return { status: 'kept', bytes: 0, detail: 'no test clone qualifies any more' };
  if (found.kept) return { status: 'kept', bytes: 0, detail: found.kept };
  const removed: XcodeLeftover[] = [];
  const failures: string[] = [];
  let used = 0;
  let stopped: string | null = null;
  for (const entry of found.entries) {
    const current = await collectTestClones(options);
    stopped = current?.kept ?? null;
    if (stopped) break;
    if (!current?.entries.some((clone) => clone.target === entry.target && clone.used === entry.used)) {
      used++;
      continue;
    }
    try {
      await deleteXcodeTestClone(entry.target, options.operation);
      removed.push(entry);
    } catch (error) {
      if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
      options.operation?.signal.throwIfAborted();
      failures.push(`${entry.target}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return summary(removed, failures, used, stopped);
}
