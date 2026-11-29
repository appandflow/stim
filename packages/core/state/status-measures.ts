import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isJsonObject, readJsonObject } from './json-file.ts';
import {
  agentSessionsCacheFile,
  diskUsageCacheDir,
  gitMergeCacheDir,
  pullRequestCacheDir,
  workspaceBuildDetailFile,
  workspaceEndedAgentsFile,
} from './paths.ts';
import {
  AGENT_TOOLS,
  NATIVE_BUILD_STEPS,
  type AgentSession,
  type BuildDetail,
  type DiskMeasure,
  type EndedAgentSession,
  type WorktreePullRequest,
} from './status.ts';

function cacheName(path: string): string {
  return `${createHash('sha256').update(path).digest('hex').slice(0, 32)}.json`;
}

/** The file that caches `path`'s measured size, one file per folder. */
export function diskUsageCacheFile(path: string): string {
  return join(diskUsageCacheDir(), cacheName(path));
}

/** The file that records when the last walk of `path` failed, so other processes do not repeat it at once. */
export function diskUsageFailureFile(path: string): string {
  return join(diskUsageCacheDir(), cacheName(path).replace(/\.json$/, '.failed.json'));
}

/** The file that records whether a sample of the dependency tree at `path` found mostly hard links. */
export function diskUsageLinksFile(path: string): string {
  return join(diskUsageCacheDir(), cacheName(path).replace(/\.json$/, '.links.json'));
}

/** The file that records which packages of the dependency tree at `path` hold a native project folder. */
export function diskUsageNativeFile(path: string): string {
  return join(diskUsageCacheDir(), cacheName(path).replace(/\.json$/, '.native.json'));
}

/**
 * A local native build of the workspace at `path` ended: the folders it wrote are stale. Every mark is its own file, so
 * a consumer removes only the marks it listed before it measured, never one written after.
 */
export interface BuildEndMarker {
  file: string;
  /** The workspace the marker names, or null when its content cannot be read or does not match its file name. */
  path: string | null;
  /** When the build ended (epoch milliseconds), or null when the file cannot be read. */
  markedAt: number | null;
}

const buildEndMarkerName = /^[0-9a-f]{32}\.[0-9a-f-]{36}\.stale\.json$/;

/** A new, unused marker file for the workspace at `path`. */
export function newBuildEndMarkerFile(path: string): string {
  return join(diskUsageCacheDir(), cacheName(path).replace(/\.json$/, `.${randomUUID()}.stale.json`));
}

function buildEndMarkerNames(): string[] {
  try {
    return readdirSync(diskUsageCacheDir()).filter((name) => buildEndMarkerName.test(name));
  } catch {
    return [];
  }
}

/** Every marker file of the workspace at `path`, including one whose content cannot be read. */
export function buildEndMarkerFilesOf(path: string): string[] {
  const prefix = cacheName(path).replace(/\.json$/, '.');
  return buildEndMarkerNames()
    .filter((name) => name.startsWith(prefix))
    .map((name) => join(diskUsageCacheDir(), name));
}

/** The markers of finished builds that nothing has measured yet, oldest name first, including unreadable ones. */
export function listBuildEndMarkers(): BuildEndMarker[] {
  return buildEndMarkerNames()
    .toSorted()
    .map((name) => {
      const file = join(diskUsageCacheDir(), name);
      const entry = readJsonObject(file);
      const path = entry?.path;
      const markedAt = typeof entry?.markedAt === 'number' && Number.isFinite(entry.markedAt) ? entry.markedAt : null;
      const named =
        typeof path === 'string' && isAbsolute(path) && name.startsWith(cacheName(path).replace(/\.json$/, '.'));
      return { file, path: named ? path : null, markedAt };
    });
}

/** The file that caches the pull request of the worktree at `path`. */
export function pullRequestCacheFile(path: string): string {
  return join(pullRequestCacheDir(), cacheName(path));
}

/** The file that caches the merge verdict of the worktree at `path`. */
export function gitMergeCacheFile(path: string): string {
  return join(gitMergeCacheDir(), cacheName(path));
}

/** One file of the disk-usage, pull-request or git-merge cache. */
export interface StatusCacheEntry {
  kind: 'disk-usage' | 'pull-request' | 'git-merge';
  file: string;
  /** The folder or worktree the file caches, or null when the file does not record one under its own name. */
  path: string | null;
  bytes: number;
}

const statusCacheDirs = (): readonly (readonly [StatusCacheEntry['kind'], string])[] => [
  ['disk-usage', diskUsageCacheDir()],
  ['pull-request', pullRequestCacheDir()],
  ['git-merge', gitMergeCacheDir()],
];

const isCacheFileName = (name: string) => /^[0-9a-f]{32}(\.links|\.native)?\.json$/.test(name);

function statusCacheEntry(
  kind: StatusCacheEntry['kind'],
  file: string,
  name: string,
  bytes: number,
  recorded: unknown,
): StatusCacheEntry {
  const path =
    typeof recorded === 'string' &&
    isAbsolute(recorded) &&
    cacheName(recorded) === name.replace(/\.(links|native)\.json$/, '.json')
      ? recorded
      : null;
  return { kind, file, path, bytes };
}

/** Every finished file in the disk-usage, pull-request and git-merge caches; a file being written is not listed. */
export function listStatusCacheEntries(): StatusCacheEntry[] {
  const entries: StatusCacheEntry[] = [];
  for (const [kind, dir] of statusCacheDirs()) {
    let names: string[];
    try {
      names = readdirSync(dir).toSorted();
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isCacheFileName(name)) continue;
      const file = join(dir, name);
      let bytes: number;
      try {
        bytes = statSync(file).size;
      } catch {
        continue;
      }
      entries.push(statusCacheEntry(kind, file, name, bytes, readJsonObject(file)?.path));
    }
  }
  return entries;
}

/** `listStatusCacheEntries` without blocking the event loop; cancellation propagates. */
export async function listStatusCacheEntriesAsync(signal?: AbortSignal): Promise<StatusCacheEntry[]> {
  const entries: StatusCacheEntry[] = [];
  for (const [kind, dir] of statusCacheDirs()) {
    signal?.throwIfAborted();
    let names: string[];
    try {
      names = (await readdir(dir)).toSorted();
    } catch {
      continue;
    }
    for (const name of names) {
      signal?.throwIfAborted();
      if (!isCacheFileName(name)) continue;
      const file = join(dir, name);
      let bytes: number;
      try {
        bytes = (await stat(file)).size;
      } catch {
        continue;
      }
      let recorded: unknown;
      try {
        const value: unknown = JSON.parse(await readFile(file, 'utf-8'));
        recorded = isJsonObject(value) ? value.path : undefined;
      } catch {}
      entries.push(statusCacheEntry(kind, file, name, bytes, recorded));
    }
  }
  return entries;
}

/**
 * A worktree's cached pull request lookup: the branch and HEAD it was looked up for, and when. A null branch is a
 * detached HEAD looked up by commit. `containsHead` and `endedAt` (epoch milliseconds) carry the lookup's pull request
 * facts; entries written before them leave them out. `partial` marks a lookup made without the title, checks and
 * review decision.
 */
export interface PullRequestCacheEntry {
  path: string;
  branch: string | null;
  head: string;
  checkedAt: string;
  pullRequest: WorktreePullRequest | null;
  containsHead?: boolean;
  endedAt?: number | null;
  partial?: true;
}

const PR_STATES = new Set(['open', 'draft', 'merged', 'closed']);
const REVIEW_DECISIONS = new Set(['approved', 'changes-requested', 'review-required']);

function pullRequestOf(value: unknown): WorktreePullRequest | null | undefined {
  if (value === null) return null;
  if (!isJsonObject(value)) return undefined;
  const pr = value;
  if (!Number.isInteger(pr.number) || typeof pr.url !== 'string' || typeof pr.title !== 'string') return undefined;
  if (!PR_STATES.has(pr.state as string) || typeof pr.checkedAt !== 'string') return undefined;
  const checks = pr.checks as Record<string, unknown> | null | undefined;
  const counts =
    checks && typeof checks === 'object'
      ? [checks.passing, checks.failing, checks.pending].map((count) => countOrNull(count))
      : null;
  return {
    number: pr.number as number,
    url: pr.url,
    title: pr.title,
    state: pr.state as WorktreePullRequest['state'],
    checks:
      counts && counts.every((count) => count !== null)
        ? { passing: counts[0]!, failing: counts[1]!, pending: counts[2]! }
        : null,
    reviewDecision: REVIEW_DECISIONS.has(pr.reviewDecision as string)
      ? (pr.reviewDecision as WorktreePullRequest['reviewDecision'])
      : null,
    checkedAt: pr.checkedAt,
  };
}

/** The cached pull request lookup of the worktree at `path`, or null before one succeeded. */
export function readPullRequestCache(path: string): PullRequestCacheEntry | null {
  const entry = readJsonObject(pullRequestCacheFile(path));
  if (!entry || entry.path !== path || typeof entry.head !== 'string') return null;
  if (typeof entry.branch !== 'string' && entry.branch !== null) return null;
  if (typeof entry.checkedAt !== 'string') return null;
  const pullRequest = pullRequestOf(entry.pullRequest);
  if (pullRequest === undefined) return null;
  const { containsHead, endedAt } = entry;
  return {
    path,
    branch: entry.branch,
    head: entry.head,
    checkedAt: entry.checkedAt,
    pullRequest,
    ...(typeof containsHead === 'boolean' ? { containsHead } : {}),
    ...(endedAt === null || (typeof endedAt === 'number' && Number.isFinite(endedAt)) ? { endedAt } : {}),
    ...(entry.partial === true ? { partial: true as const } : {}),
  };
}

/** The cached size of the folder at `path`, or null before it was measured. */
export function readDiskUsage(path: string): DiskMeasure | null {
  const entry = readJsonObject(diskUsageCacheFile(path));
  if (!entry || entry.path !== path) return null;
  const { bytes, measuredAt } = entry;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || typeof measuredAt !== 'string') return null;
  if (!Number.isFinite(Date.parse(measuredAt))) return null;
  const { privateBytes, signature } = entry;
  return {
    bytes,
    measuredAt,
    ...(typeof privateBytes === 'number' && Number.isFinite(privateBytes) && privateBytes >= 0 ? { privateBytes } : {}),
    ...(typeof signature === 'string' ? { signature } : {}),
  };
}

/**
 * Whether the cached walk of `path` ended with `du` exiting non-zero, so its bytes are a lower bound. A separate reader:
 * `DiskMeasure` and everything that reads it stay as they were, and an entry without the field reads as complete.
 */
export function readDiskUsagePartial(path: string): boolean {
  const entry = readJsonObject(diskUsageCacheFile(path));
  return entry !== null && entry.path === path && entry.partial === true;
}

/** The clone-group stamp recorded before the walk, or null for an entry without one. */
export function readDiskUsageCloneGroup(path: string): string | null {
  const entry = readJsonObject(diskUsageCacheFile(path));
  return entry !== null && entry.path === path && typeof entry.cloneGroup === 'string' ? entry.cloneGroup : null;
}

/**
 * Why the cached walk of `path` has no private bytes although it tried to count them: its volume cannot report shared
 * blocks, or the counting walk failed. Null for an entry without the field.
 */
export function readDiskUsagePrivateUnknown(path: string): 'volume' | 'walk' | null {
  const entry = readJsonObject(diskUsageCacheFile(path));
  if (entry === null || entry.path !== path) return null;
  return entry.privateUnknown === 'volume' || entry.privateUnknown === 'walk' ? entry.privateUnknown : null;
}

/** The install signature of the dependency tree whose last walk failed, or null when none is recorded. */
export function readDiskUsageFailureSignature(path: string): string | null {
  const entry = readJsonObject(diskUsageFailureFile(path));
  return entry !== null && entry.path === path && typeof entry.signature === 'string' ? entry.signature : null;
}

/**
 * The last link sample of the dependency tree at `path`: the install signature it was taken under, when, and its
 * verdict (`links` when most sampled files are hard links, `other` when not or too few files were found, `timeout`
 * when the reads did not answer in time), with the counts.
 */
export interface LinkSample {
  signature: string;
  sampledAt: string;
  verdict: 'links' | 'other' | 'timeout';
  linked: number;
  sampled: number;
  /** The pnpm store a `links` verdict found outside the tree. */
  store?: string;
}

/** The recorded link sample of the dependency tree at `path`, or null when none is recorded. */
export function readDiskUsageLinks(path: string): LinkSample | null {
  const entry = readJsonObject(diskUsageLinksFile(path));
  if (!entry || entry.path !== path || typeof entry.signature !== 'string' || typeof entry.sampledAt !== 'string')
    return null;
  const { verdict, linked, sampled } = entry;
  if (verdict !== 'links' && verdict !== 'other' && verdict !== 'timeout') return null;
  if (!Number.isFinite(Date.parse(entry.sampledAt))) return null;
  const count = (value: unknown) => countOrNull(value) ?? 0;
  return {
    signature: entry.signature,
    sampledAt: entry.sampledAt,
    verdict,
    linked: count(linked),
    sampled: count(sampled),
    ...(typeof entry.store === 'string' ? { store: entry.store } : {}),
  };
}

/** When the last walk of `path` failed (an ISO time), or null when none is recorded. */
export function readDiskUsageFailure(path: string): string | null {
  const entry = readJsonObject(diskUsageFailureFile(path));
  if (!entry || entry.path !== path || typeof entry.failedAt !== 'string') return null;
  return Number.isFinite(Date.parse(entry.failedAt)) ? entry.failedAt : null;
}

/** How long the cached walk of `path` took, in milliseconds, or null when the entry does not record it. */
export function readDiskUsageWalkMs(path: string): number | null {
  const entry = readJsonObject(diskUsageCacheFile(path));
  if (entry === null || entry.path !== path) return null;
  return typeof entry.walkMs === 'number' && Number.isFinite(entry.walkMs) && entry.walkMs >= 0 ? entry.walkMs : null;
}

/** The file that records until when no status measurer on this machine may start a disk walk. */
export function statusWalkRestFile(): string {
  return join(diskUsageCacheDir(), 'status-walk-rest.json');
}

/**
 * When the status walk rest was written and until when (epoch milliseconds) no status measurer may start a disk walk;
 * null when nothing readable is recorded.
 */
export function readStatusWalkRest(): { writtenAt: number; until: number } | null {
  const entry = readJsonObject(statusWalkRestFile());
  const writtenAt = entry?.writtenAt;
  const until = entry?.until;
  return typeof writtenAt === 'number' &&
    Number.isFinite(writtenAt) &&
    typeof until === 'number' &&
    Number.isFinite(until)
    ? { writtenAt, until }
    : null;
}

function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The running build's tool detail its process last wrote, when the file belongs to the build with `claimId`. */
export function readBuildDetail(root: string, claimId: string): BuildDetail | null {
  const file = readJsonObject(workspaceBuildDetailFile(root));
  if (!file || file.claimId !== claimId) return null;
  const detail = file.detail;
  if (!isJsonObject(detail)) return null;
  const raw = detail;
  if (typeof raw.updatedAt !== 'string') return null;
  return {
    step: (NATIVE_BUILD_STEPS as readonly unknown[]).includes(raw.step) ? (raw.step as BuildDetail['step']) : null,
    unit: raw.unit === 'targets' || raw.unit === 'tasks' || raw.unit === 'steps' ? raw.unit : null,
    done: countOrNull(raw.done),
    total: countOrNull(raw.total),
    line: typeof raw.line === 'string' ? raw.line : null,
    updatedAt: raw.updatedAt,
  };
}

/** The coding-agent sessions `status --watch` last found running on this machine, and when it looked. */
export interface AgentSessionsCache {
  discoveredAt: string;
  sessions: AgentSession[];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** An agent session as Stim wrote it to its cache or workspace state, or null when it is not one. */
export function agentSessionOf(value: unknown): AgentSession | null {
  if (!isJsonObject(value)) return null;
  const raw = value;
  if (!(AGENT_TOOLS as readonly unknown[]).includes(raw.tool)) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId || typeof raw.cwd !== 'string' || !raw.cwd) return null;
  const session: AgentSession = { tool: raw.tool as AgentSession['tool'], sessionId: raw.sessionId, cwd: raw.cwd };
  const title = optionalString(raw.title);
  const startedAt = optionalString(raw.startedAt);
  const lastActiveAt = optionalString(raw.lastActiveAt);
  const openUrl = optionalString(raw.openUrl);
  const webUrl = optionalString(raw.webUrl);
  if (title) session.title = title;
  if (startedAt) session.startedAt = startedAt;
  if (lastActiveAt) session.lastActiveAt = lastActiveAt;
  if (typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0) session.pid = raw.pid;
  if (openUrl) session.openUrl = openUrl;
  if (webUrl) session.webUrl = webUrl;
  return session;
}

/** How long a workspace keeps an agent session after it stopped running. */
export const ENDED_AGENT_RETENTION_MS: number = 3 * 24 * 60 * 60_000;

/** An ended agent session as Stim wrote it, or null when it is not one. */
export function endedAgentSessionOf(value: unknown): EndedAgentSession | null {
  const session = agentSessionOf(value);
  const endedAt = optionalString((value as Record<string, unknown> | null)?.endedAt);
  if (!session || !endedAt || !Number.isFinite(Date.parse(endedAt))) return null;
  const { pid: _pid, ...ended } = session;
  return { ...ended, endedAt };
}

/** The workspace's agent sessions that ended within `ENDED_AGENT_RETENTION_MS` of `now`, most recently ended first. */
export function readEndedAgentSessions(root: string, now: number): EndedAgentSession[] {
  const entry = readJsonObject(workspaceEndedAgentsFile(root));
  if (!entry || !Array.isArray(entry.sessions)) return [];
  return entry.sessions
    .map(endedAgentSessionOf)
    .filter(
      (session): session is EndedAgentSession =>
        session !== null && now - Date.parse(session.endedAt) <= ENDED_AGENT_RETENTION_MS,
    )
    .toSorted((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));
}

/** The agent sessions `status --watch` last cached, or null before it cached any. */
export function readAgentSessionsCache(): AgentSessionsCache | null {
  const entry = readJsonObject(agentSessionsCacheFile());
  if (!entry || typeof entry.discoveredAt !== 'string' || !Array.isArray(entry.sessions)) return null;
  return {
    discoveredAt: entry.discoveredAt,
    sessions: entry.sessions.map(agentSessionOf).filter((session): session is AgentSession => session !== null),
  };
}
