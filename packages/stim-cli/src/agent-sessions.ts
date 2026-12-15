import { readFileSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isJsonObject, type AgentSession, type AgentTool } from '@stim-cli/core/state';
import type { StimContext } from '@stim-cli/core';
import { runOperationFile } from './engine/operation-exec.ts';
import { answered } from './workspace/bounded-read.ts';
import { getExecutor } from './exec.ts';
import { inspectProcessStart } from './process-identity.ts';

const TITLE_MAX_LENGTH = 120;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const T3_SESSION_ID = /^[A-Za-z0-9._:%-]{1,256}$/;
const T3_ENV_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ACTIVE_WINDOW_MS = 30 * 60_000;
const SQLITE_QUERY_TIMEOUT_MS = 5000;
export const COMMAND_ATTRIBUTION_MS: number = 30 * 60_000;

/**
 * Claude desktop opens a Claude Code session with `claude://code/continue?session=<id>`, and accepts only its own
 * `local_` session ids there, which a session file carries as `hostSessionId` when the desktop app hosts the session.
 */
const CLAUDE_DESKTOP_SESSION = /^local_[A-Za-z0-9-]{1,64}$/;

/**
 * Claude Code writes a Remote Control session's claude.ai id to its session file as `bridgeSessionId`, and prints
 * `https://claude.ai/code/<id>` as the session URL, which the Claude mobile app also opens as a universal link.
 */
const CLAUDE_REMOTE_SESSION = /^session_[A-Za-z0-9]{1,64}$/;

/** Which desktop apps that open agent sessions are installed on this machine. */
export interface AgentApps {
  claude: boolean;
  codex: boolean;
  t3: boolean;
}

/** A discovered agent session list together with native-to-T3 ownership aliases for recorded command attribution. */
export interface AgentSessionSnapshot {
  sessions: AgentSession[];
  aliases: Record<string, string>;
}

/** A T3 Code thread that owns an underlying provider session (Codex, Claude Code, or Antigravity). */
export interface T3ProviderOwner {
  tool: AgentTool;
  nativeId: string;
  threadId: string;
  title?: string;
  cwd?: string;
  hasWorktreePath: boolean;
  isSubagent: boolean;
  active: boolean;
  startedAt?: string;
  lastActiveAt?: string;
  openUrl?: string;
}

function shortTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const title = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return undefined;
  return title.length > TITLE_MAX_LENGTH ? `${title.slice(0, TITLE_MAX_LENGTH - 3)}...` : title;
}

function isoFromMs(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : undefined;
}

function isoFromString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed.includes(' ') && !trimmed.includes('T') ? trimmed.replace(' ', 'T') : trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function newerIso(a: string | undefined, b: string | undefined): string | undefined {
  const aMs = a ? Date.parse(a) : NaN;
  const bMs = b ? Date.parse(b) : NaN;
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs >= bMs ? a : b;
  if (Number.isFinite(aMs)) return a;
  if (Number.isFinite(bMs)) return b;
  return undefined;
}

function withOptional(session: AgentSession, fields: Partial<AgentSession>): AgentSession {
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) Object.assign(session, { [key]: value });
  }
  return session;
}

/**
 * The agent session a shell's environment names. Checks `T3CODE_THREAD_ID` first because T3 Code sets it alongside
 * the underlying provider's session variable (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, or
 * `ANTIGRAVITY_CONVERSATION_ID`).
 */
export function agentFromEnv(env: NodeJS.ProcessEnv): { tool: AgentTool; sessionId: string } | null {
  const t3 = env.T3CODE_THREAD_ID?.trim();
  if (t3 && T3_SESSION_ID.test(t3)) return { tool: 't3-code', sessionId: t3 };
  const claude = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (claude && SESSION_ID.test(claude)) return { tool: 'claude-code', sessionId: claude };
  const codex = env.CODEX_THREAD_ID?.trim();
  if (codex && SESSION_ID.test(codex)) return { tool: 'codex', sessionId: codex };
  const antigravity = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (antigravity && SESSION_ID.test(antigravity)) return { tool: 'antigravity', sessionId: antigravity };
  return null;
}

/**
 * A Claude Code session from one `~/.claude/sessions/<pid>.json` file, or null when the entry lacks a pid, session id
 * or absolute cwd. The format is Claude Code's own and undocumented, so every other field is optional.
 */
export function parseClaudeSession(entry: unknown, apps: AgentApps): AgentSession | null {
  if (!isJsonObject(entry)) return null;
  const raw = entry;
  if (typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return null;
  if (typeof raw.sessionId !== 'string' || !SESSION_ID.test(raw.sessionId)) return null;
  if (typeof raw.cwd !== 'string' || !isAbsolute(raw.cwd)) return null;
  const host = raw.hostSessionId;
  const bridge = raw.bridgeSessionId;
  return withOptional(
    { tool: 'claude-code', sessionId: raw.sessionId, cwd: raw.cwd },
    {
      title: shortTitle(raw.name),
      startedAt: isoFromMs(raw.startedAt),
      lastActiveAt: isoFromMs(raw.updatedAt),
      pid: raw.pid,
      openUrl:
        apps.claude && typeof host === 'string' && CLAUDE_DESKTOP_SESSION.test(host)
          ? `claude://code/continue?session=${host}`
          : undefined,
      webUrl:
        typeof bridge === 'string' && CLAUDE_REMOTE_SESSION.test(bridge)
          ? `https://claude.ai/code/${bridge}`
          : undefined,
    },
  );
}

function isSubagentSource(source: unknown): boolean {
  if (typeof source !== 'string' || !source.startsWith('{')) return false;
  try {
    const parsed: unknown = JSON.parse(source);
    return Boolean(parsed && typeof parsed === 'object' && 'subagent' in parsed);
  } catch {
    return false;
  }
}

/**
 * Codex threads from rows of its `threads` table. `name` is the thread's short name; `title` there is the first
 * prompt, so it is never read. Subagent threads, which Codex spawns inside a thread, are left out.
 */
export function parseCodexThreads(rows: unknown, apps: AgentApps): AgentSession[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    if (!isJsonObject(row)) return [];
    if (typeof row.id !== 'string' || !SESSION_ID.test(row.id)) return [];
    if (typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || isSubagentSource(row.source)) return [];
    return [
      withOptional(
        { tool: 'codex', sessionId: row.id, cwd: row.cwd },
        {
          title: shortTitle(row.name),
          startedAt: isoFromMs(row.created_at_ms),
          lastActiveAt: isoFromMs(row.updated_at_ms),
          openUrl: apps.codex ? `codex://threads/${encodeURIComponent(row.id)}` : undefined,
        },
      ),
    ];
  });
}

function t3ProviderTool(value: unknown): AgentTool | null {
  if (value === 'codex') return 'codex';
  if (value === 'claudeAgent' || value === 'claude' || value === 'claude-code') return 'claude-code';
  if (value === 'antigravity') return 'antigravity';
  return null;
}

function isValidT3EnvId(value: string | null): value is string {
  return value !== null && value !== '.' && value !== '..' && T3_ENV_ID.test(value);
}

function t3OpenUrl(threadId: string, environmentId: string | null, apps: AgentApps): string | undefined {
  if (!apps.t3 || !isValidT3EnvId(environmentId)) return undefined;
  return `t3code://threads/${environmentId}/${encodeURIComponent(threadId)}`;
}

// T3 CLI initializes an untitled thread with the first line of the user's prompt; emit a title only when T3 records
// an explicit user rename or generated summary rename so raw prompt text is never exposed.
function verifiedT3Title(row: Record<string, unknown>): string | undefined {
  const renamed = row.title_renamed === true || row.title_renamed === 1;
  const regenerated = row.title_regen_status === 'renamed';
  return renamed || regenerated ? shortTitle(row.title) : undefined;
}

/**
 * T3 Code threads and their underlying provider-thread ownership links from `~/.t3/userdata/statev2.sqlite`.
 * Top-level threads and subagent threads with their own `worktreePath` emit sessions directly; provider links map
 * native Codex, Claude Code, and Antigravity sessions back to the owning T3 Code thread.
 */
export function parseT3State(
  data: unknown,
  apps: AgentApps,
  environmentId: string | null,
  now?: number,
): { sessions: AgentSession[]; owners: Map<string, T3ProviderOwner> } {
  const sessions: AgentSession[] = [];
  const owners = new Map<string, T3ProviderOwner>();
  if (!isJsonObject(data)) return { sessions, owners };

  if (Array.isArray(data.threads)) {
    for (const row of data.threads) {
      if (!isJsonObject(row)) continue;
      if (typeof row.thread_id !== 'string' || !T3_SESSION_ID.test(row.thread_id)) continue;
      const hasWorktreePath = typeof row.worktree_path === 'string' && isAbsolute(row.worktree_path);
      const cwd = hasWorktreePath
        ? row.worktree_path
        : typeof row.workspace_root === 'string' && isAbsolute(row.workspace_root)
          ? row.workspace_root
          : null;
      if (typeof cwd !== 'string') continue;
      const isSubagent = row.relationship === 'subagent';
      if (isSubagent && !hasWorktreePath) continue;
      const lastActiveAt = isoFromString(row.updated_at);
      if (now !== undefined && (!lastActiveAt || Date.parse(lastActiveAt) < now - ACTIVE_WINDOW_MS)) continue;
      sessions.push(
        withOptional(
          { tool: 't3-code', sessionId: row.thread_id, cwd },
          {
            title: verifiedT3Title(row),
            startedAt: isoFromString(row.created_at),
            lastActiveAt,
            openUrl: t3OpenUrl(row.thread_id, environmentId, apps),
          },
        ),
      );
    }
  }

  if (Array.isArray(data.providerLinks)) {
    for (const row of data.providerLinks) {
      if (!isJsonObject(row)) continue;
      const tool = t3ProviderTool(row.native_driver) ?? t3ProviderTool(row.provider);
      if (!tool) continue;
      if (typeof row.native_id !== 'string' || !SESSION_ID.test(row.native_id)) continue;
      if (typeof row.thread_id !== 'string' || !T3_SESSION_ID.test(row.thread_id)) continue;
      const key = `${tool}:${row.native_id}`;
      if (owners.has(key)) continue;
      const hasWorktreePath = typeof row.worktree_path === 'string' && isAbsolute(row.worktree_path);
      const cwd = hasWorktreePath
        ? row.worktree_path
        : typeof row.workspace_root === 'string' && isAbsolute(row.workspace_root)
          ? row.workspace_root
          : undefined;
      const title = verifiedT3Title(row);
      const startedAt = isoFromString(row.created_at);
      const lastActiveAt = isoFromString(row.updated_at);
      const openUrl = t3OpenUrl(row.thread_id, environmentId, apps);
      const owner: T3ProviderOwner = {
        tool,
        nativeId: row.native_id,
        threadId: row.thread_id,
        hasWorktreePath,
        isSubagent: row.relationship === 'subagent',
        active: row.deleted_at == null && row.archived_at == null && row.completed !== true,
      };
      if (title !== undefined) owner.title = title;
      if (typeof cwd === 'string') owner.cwd = cwd;
      if (startedAt !== undefined) owner.startedAt = startedAt;
      if (lastActiveAt !== undefined) owner.lastActiveAt = lastActiveAt;
      if (openUrl !== undefined) owner.openUrl = openUrl;
      owners.set(key, owner);
    }
  }

  return { sessions, owners };
}

function parseWorkspaceUris(value: unknown): string[] {
  if (typeof value !== 'string' || !value.startsWith('[')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const directories = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== 'string' || !item.startsWith('file://')) continue;
    try {
      const path = fileURLToPath(item);
      if (isAbsolute(path)) directories.add(path);
    } catch {}
  }
  return [...directories];
}

/**
 * Antigravity conversations from rows of `conversation_summaries`. Reads `title` only; `preview` holds raw prompt
 * text and is never queried or read. Killed and nested subagent conversations are left out.
 */
export function parseAntigravityConversations(rows: unknown, now?: number): AgentSession[] {
  if (!Array.isArray(rows)) return [];
  const sessions: AgentSession[] = [];
  for (const row of rows) {
    if (!isJsonObject(row)) continue;
    if (typeof row.conversation_id !== 'string' || !SESSION_ID.test(row.conversation_id)) continue;
    if (row.killed != null && row.killed !== 0 && row.killed !== false) continue;
    if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim()) continue;
    if (typeof row.nesting_depth === 'number' && row.nesting_depth > 0) continue;
    const running = row.status === 'CASCADE_RUN_STATUS_RUNNING';
    const lastActiveAt = isoFromString(row.last_modified_time);
    if (now !== undefined && !running && (!lastActiveAt || Date.parse(lastActiveAt) < now - ACTIVE_WINDOW_MS)) continue;
    const title = shortTitle(row.title);
    for (const cwd of parseWorkspaceUris(row.workspace_uris)) {
      sessions.push(
        withOptional({ tool: 'antigravity', sessionId: row.conversation_id, cwd }, { title, lastActiveAt }),
      );
    }
  }
  return sessions;
}

/**
 * Reconciles T3 Code sessions with underlying provider sessions (Claude Code, Codex, Antigravity). Native sessions
 * owned by a T3 Code thread are suppressed or re-attributed to `t3-code` when they work in a distinct directory.
 */
export function reconcileAgentSessions(
  t3: AgentSession[],
  native: AgentSession[],
  owners: Map<string, T3ProviderOwner>,
): AgentSession[] {
  const merged = new Map<string, AgentSession>();
  const add = (session: AgentSession) => {
    const key = `${session.tool}:${session.sessionId}:${session.cwd}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, session);
      return;
    }
    const lastActiveAt = newerIso(existing.lastActiveAt, session.lastActiveAt);
    merged.set(
      key,
      withOptional(
        { tool: existing.tool, sessionId: existing.sessionId, cwd: existing.cwd },
        {
          title: existing.title ?? session.title,
          startedAt: existing.startedAt ?? session.startedAt,
          lastActiveAt,
          pid: existing.pid ?? session.pid,
          openUrl: existing.openUrl ?? session.openUrl,
          webUrl: existing.webUrl ?? session.webUrl,
        },
      ),
    );
  };

  for (const session of t3) add(session);
  for (const session of native) {
    const owner = owners.get(agentKey(session));
    if (!owner) {
      add(session);
      continue;
    }
    if (!owner.active) continue;
    const sameCwd = owner.cwd !== undefined && owner.cwd === session.cwd;
    if (sameCwd && owner.isSubagent && !owner.hasWorktreePath) continue;
    add(
      withOptional(
        { tool: 't3-code', sessionId: owner.threadId, cwd: session.cwd },
        {
          title: owner.title,
          startedAt: owner.startedAt ?? session.startedAt,
          lastActiveAt: newerIso(owner.lastActiveAt, session.lastActiveAt),
          openUrl: owner.openUrl,
        },
      ),
    );
  }
  return [...merged.values()];
}

function codexStateDatabase(names: string[]): string | null {
  let best: { name: string; version: number } | null = null;
  for (const name of names) {
    const version = Number(/^state_(\d+)\.sqlite$/.exec(name)?.[1]);
    if (Number.isFinite(version) && (!best || version > best.version)) best = { name, version };
  }
  return best?.name ?? null;
}

const APP_BUNDLES: Record<keyof AgentApps, { names: string[]; bundleId: string }> = {
  claude: { names: ['Claude'], bundleId: 'com.anthropic.claudefordesktop' },
  codex: { names: ['ChatGPT', 'Codex'], bundleId: 'com.openai.codex' },
  t3: { names: ['T3 Code', 'T3 Code (Beta)'], bundleId: 'com.t3tools.t3code' },
};

function bundleInstalled(home: string, { names, bundleId }: { names: string[]; bundleId: string }): boolean {
  for (const folder of ['/Applications', join(home, 'Applications')]) {
    for (const name of names) {
      try {
        if (readFileSync(join(folder, `${name}.app`, 'Contents', 'Info.plist'), 'latin1').includes(bundleId)) {
          return true;
        }
      } catch {}
    }
  }
  return false;
}

function installedAgentApps(home: string = homedir()): AgentApps {
  if (process.platform !== 'darwin') return { claude: false, codex: false, t3: false };
  return {
    claude: bundleInstalled(home, APP_BUNDLES.claude),
    codex: bundleInstalled(home, APP_BUNDLES.codex),
    t3: bundleInstalled(home, APP_BUNDLES.t3),
  };
}

function canonical(session: AgentSession): AgentSession | null {
  try {
    return { ...session, cwd: realpathSync(session.cwd) };
  } catch {
    return null;
  }
}

function canonicalPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// unique-pid reads a process start time only on macOS, so elsewhere a recycled pid still counts as running.
function sessionProcessRuns(session: AgentSession): boolean {
  const start = inspectProcessStart(session.pid!);
  if (start.status === 'gone') return false;
  if (start.status === 'unknown' || !session.startedAt) return true;
  return start.startedAtMs <= Date.parse(session.startedAt) + 2000;
}

async function claudeSessions(home: string, apps: AgentApps, operation?: StimContext): Promise<AgentSession[]> {
  const directory = join(home, '.claude', 'sessions');
  let names: string[];
  try {
    const listed = operation
      ? await answered(directory, () => readdir(directory), 3_000, operation.signal)
      : await readdir(directory);
    names = listed.filter((name) => name.endsWith('.json'));
  } catch (error) {
    operation?.signal.throwIfAborted();
    if (operation && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return [];
  }
  const readSession = async (name: string) => {
    try {
      const file = join(directory, name);
      const text = operation
        ? await answered(file, () => readFile(file, 'utf8'), 3_000, operation.signal)
        : await readFile(file, 'utf8');
      const session = parseClaudeSession(JSON.parse(text), apps);
      return session && sessionProcessRuns(session) ? canonical(session) : null;
    } catch (error) {
      operation?.signal.throwIfAborted();
      if (operation) throw error;
      return null;
    }
  };
  const sessions = operation ? [] : await Promise.all(names.map(readSession));
  if (operation) for (const name of names) sessions.push(await readSession(name));
  return sessions.filter((session): session is AgentSession => session !== null);
}

async function runSqliteQuery(query: string, args: string[], operation?: StimContext): Promise<string> {
  // node:sqlite needs --experimental-sqlite on Node 22.12, and prints an experimental warning without --no-warnings.
  return runOperationFile(
    operation,
    getExecutor(),
    process.execPath,
    ['--no-warnings', '--experimental-sqlite', '-e', query, ...args],
    { timeoutMs: SQLITE_QUERY_TIMEOUT_MS, ...(operation ? { signal: operation.signal } : {}) },
  );
}

const CODEX_QUERY = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const rows = db.prepare('SELECT id, cwd, name, source, created_at_ms, updated_at_ms FROM threads WHERE archived = 0 AND updated_at_ms >= ? AND source NOT LIKE ? ORDER BY updated_at_ms DESC LIMIT 50').all(Number(process.argv[2]), '%"subagent"%');
db.close();
process.stdout.write(JSON.stringify(rows));`;

async function codexSessions(
  codexHome: string,
  apps: AgentApps,
  now: number,
  operation?: StimContext,
): Promise<AgentSession[]> {
  let database: string | null;
  try {
    database = codexStateDatabase(
      operation
        ? await answered(codexHome, () => readdir(codexHome), 3_000, operation.signal)
        : await readdir(codexHome),
    );
  } catch (error) {
    operation?.signal.throwIfAborted();
    if (operation && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return [];
  }
  if (!database) return [];
  try {
    const out = await runSqliteQuery(
      CODEX_QUERY,
      [join(codexHome, database), String(now - ACTIVE_WINDOW_MS)],
      operation,
    );
    const sessions = parseCodexThreads(JSON.parse(out), apps).map(canonical);
    return sessions.filter((session): session is AgentSession => session !== null);
  } catch (error) {
    if (operation && error instanceof Error && 'reportCleanup' in error) throw error;
    operation?.signal.throwIfAborted();
    if (operation) throw error;
    return [];
  }
}

const T3_QUERY = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
let threads = [];
let providerLinks = [];
if (tables.has('orchestration_v2_projection_threads')) {
  const hasProjects = tables.has('projection_projects');
  const projectJoin = hasProjects ? 'LEFT JOIN projection_projects p ON p.project_id = t.project_id' : '';
  const workspaceCol = hasProjects ? 'p.workspace_root' : 'NULL AS workspace_root';
  threads = db.prepare(\`SELECT t.thread_id, t.title, t.created_at, t.updated_at, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END AS worktree_path, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.relationshipToParent') END AS relationship, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.titleRenamed') END AS title_renamed, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lastTitleRegeneration.status') END AS title_regen_status, \${workspaceCol} FROM orchestration_v2_projection_threads t \${projectJoin} WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND julianday(t.updated_at) >= julianday(?) ORDER BY julianday(t.updated_at) DESC LIMIT 200\`).all(process.argv[2]);
  if (tables.has('orchestration_v2_projection_provider_threads')) {
    providerLinks = db.prepare(\`SELECT pt.provider, CASE WHEN json_valid(pt.payload_json) THEN json_extract(pt.payload_json, '$.nativeThreadRef.driver') END AS native_driver, CASE WHEN json_valid(pt.payload_json) THEN json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') END AS native_id, t.thread_id, t.title, t.created_at, t.updated_at, t.deleted_at, t.archived_at, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END AS worktree_path, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lineage.relationshipToParent') END AS relationship, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.titleRenamed') END AS title_renamed, CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.lastTitleRegeneration.status') END AS title_regen_status, \${workspaceCol} FROM orchestration_v2_projection_provider_threads pt JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id \${projectJoin} WHERE CASE WHEN json_valid(pt.payload_json) THEN json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') END IS NOT NULL ORDER BY (t.deleted_at IS NULL AND t.archived_at IS NULL) DESC, julianday(t.updated_at) DESC LIMIT 1000\`).all();
  }
}
const completed = new Set();
if (tables.has('orchestration_v2_projection_runs')) {
  const columns = db.prepare('PRAGMA table_info(orchestration_v2_projection_runs)').all().map(row => row.name);
  if (['thread_id', 'status', 'completed_at'].every(name => columns.includes(name))) {
    const tasks = [...threads, ...providerLinks]
      .filter(row => row.relationship === 'subagent' && row.thread_id.startsWith('thread:delegated-task:'))
      .map(row => row.thread_id);
    const finished = db.prepare(\`SELECT thread_id FROM orchestration_v2_projection_runs
      WHERE thread_id IN (SELECT value FROM json_each(?))
      GROUP BY thread_id
      HAVING min(CASE WHEN status IN ('completed', 'failed', 'interrupted', 'cancelled')
        AND completed_at IS NOT NULL THEN 1 ELSE 0 END) = 1\`);
    for (const row of finished.all(JSON.stringify(tasks))) completed.add(row.thread_id);
    if (completed.size && tables.has('orchestration_v2_projection_provider_threads')) {
      const busy = db.prepare(\`SELECT DISTINCT thread_id FROM orchestration_v2_projection_provider_threads
        WHERE thread_id IN (SELECT value FROM json_each(?))
        AND (NOT json_valid(payload_json)
          OR (json_type(payload_json, '$.pendingBackgroundTasks') IS NOT NULL
            AND json_type(payload_json, '$.pendingBackgroundTasks') != 'null'
            AND (json_type(payload_json, '$.pendingBackgroundTasks') != 'array'
              OR json_array_length(payload_json, '$.pendingBackgroundTasks') > 0)))\`);
      for (const row of busy.all(JSON.stringify([...completed]))) completed.delete(row.thread_id);
    }
    threads = threads.filter(row => !completed.has(row.thread_id));
    for (const row of providerLinks) if (completed.has(row.thread_id)) row.completed = true;
  }
}
db.close();
process.stdout.write(JSON.stringify({ threads, providerLinks, completed: [...completed] }));`;

async function readT3EnvironmentId(t3Home: string, operation?: StimContext): Promise<string | null> {
  const file = join(t3Home, 'environment-id');
  try {
    const raw = operation
      ? await answered(file, () => readFile(file, 'utf8'), 3_000, operation.signal)
      : await readFile(file, 'utf8');
    const id = raw.trim();
    return isValidT3EnvId(id) ? id : null;
  } catch {
    operation?.signal.throwIfAborted();
    return null;
  }
}

async function t3Sessions(
  t3Home: string,
  apps: AgentApps,
  now: number,
  operation?: StimContext,
): Promise<{ sessions: AgentSession[]; owners: Map<string, T3ProviderOwner>; completed?: string[] }> {
  let names: string[];
  try {
    names = operation ? await answered(t3Home, () => readdir(t3Home), 3_000, operation.signal) : await readdir(t3Home);
  } catch (error) {
    operation?.signal.throwIfAborted();
    if (operation && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return { sessions: [], owners: new Map() };
  }
  if (!names.includes('statev2.sqlite')) return { sessions: [], owners: new Map() };
  const environmentId = names.includes('environment-id') ? await readT3EnvironmentId(t3Home, operation) : null;
  try {
    const out = await runSqliteQuery(
      T3_QUERY,
      [join(t3Home, 'statev2.sqlite'), new Date(now - ACTIVE_WINDOW_MS).toISOString()],
      operation,
    );
    const data = JSON.parse(out);
    const parsed = parseT3State(data, apps, environmentId, now);
    const sessions = parsed.sessions.map(canonical).filter((session): session is AgentSession => session !== null);
    for (const owner of parsed.owners.values()) {
      const resolved = canonicalPath(owner.cwd);
      if (resolved !== undefined) owner.cwd = resolved;
    }
    return { sessions, owners: parsed.owners, completed: data.completed };
  } catch (error) {
    if (operation && error instanceof Error && 'reportCleanup' in error) throw error;
    operation?.signal.throwIfAborted();
    if (operation) throw error;
    return { sessions: [], owners: new Map() };
  }
}

const ANTIGRAVITY_QUERY = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'").get();
const rows = hasTable
  ? db.prepare("SELECT conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, nesting_depth, killed FROM conversation_summaries WHERE (killed IS NULL OR killed = 0) AND (parent_conversation_id IS NULL OR parent_conversation_id = '') AND (nesting_depth IS NULL OR nesting_depth = 0) ORDER BY CASE WHEN status = 'CASCADE_RUN_STATUS_RUNNING' THEN 0 ELSE 1 END, last_modified_time DESC LIMIT 50").all()
  : [];
db.close();
process.stdout.write(JSON.stringify(rows));`;

async function antigravitySessions(
  antigravityHome: string,
  now: number,
  operation?: StimContext,
): Promise<AgentSession[]> {
  let names: string[];
  try {
    names = operation
      ? await answered(antigravityHome, () => readdir(antigravityHome), 3_000, operation.signal)
      : await readdir(antigravityHome);
  } catch (error) {
    operation?.signal.throwIfAborted();
    if (operation && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return [];
  }
  if (!names.includes('conversation_summaries.db')) return [];
  try {
    const out = await runSqliteQuery(
      ANTIGRAVITY_QUERY,
      [join(antigravityHome, 'conversation_summaries.db')],
      operation,
    );
    return parseAntigravityConversations(JSON.parse(out), now)
      .map(canonical)
      .filter((session): session is AgentSession => session !== null);
  } catch (error) {
    if (operation && error instanceof Error && 'reportCleanup' in error) throw error;
    operation?.signal.throwIfAborted();
    if (operation) throw error;
    return [];
  }
}

function ownerAliases({ owners, completed }: Awaited<ReturnType<typeof t3Sessions>>): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const [key, owner] of owners) {
    aliases[key] = owner.active ? agentKey({ tool: 't3-code', sessionId: owner.threadId }) : '';
  }
  for (const id of completed ?? []) aliases[`t3-code:${id}`] = '';
  return aliases;
}

/**
 * Discovers running/recent coding-agent sessions together with T3 provider-ownership aliases so recorded command
 * attribution does not restore a native provider session that T3 Code owns.
 */
export async function discoverAgentSessionSnapshot({
  home = homedir(),
  codexHome = process.env.CODEX_HOME || join(home, '.codex'),
  t3Home = join(home, '.t3', 'userdata'),
  antigravityHome = join(home, '.gemini', 'antigravity'),
  apps = installedAgentApps(home),
  now = Date.now(),
  operation,
}: {
  home?: string;
  codexHome?: string;
  t3Home?: string;
  antigravityHome?: string;
  apps?: AgentApps;
  now?: number;
  operation?: StimContext;
} = {}): Promise<AgentSessionSnapshot> {
  if (operation) {
    const claude = await claudeSessions(home, apps, operation);
    operation.signal.throwIfAborted();
    const codex = await codexSessions(codexHome, apps, now, operation);
    operation.signal.throwIfAborted();
    const t3 = await t3Sessions(t3Home, apps, now, operation);
    operation.signal.throwIfAborted();
    const antigravity = await antigravitySessions(antigravityHome, now, operation);
    return {
      sessions: reconcileAgentSessions(t3.sessions, [...claude, ...codex, ...antigravity], t3.owners),
      aliases: ownerAliases(t3),
    };
  }
  const [claude, codex, t3, antigravity] = await Promise.all([
    claudeSessions(home, apps),
    codexSessions(codexHome, apps, now),
    t3Sessions(t3Home, apps, now),
    antigravitySessions(antigravityHome, now),
  ]);
  return {
    sessions: reconcileAgentSessions(t3.sessions, [...claude, ...codex, ...antigravity], t3.owners),
    aliases: ownerAliases(t3),
  };
}

/**
 * The Claude Code sessions whose process runs, Codex and T3 Code threads updated in the last 30 minutes, and
 * Antigravity conversations running or updated in the last 30 minutes, with canonical working directories. Native
 * sessions owned by a T3 Code thread are attributed to `t3-code`. Without an operation, missing or unreadable sources
 * yield no sessions. An operation bounds filesystem and subprocess reads, and unreadable evidence rejects so cleanup
 * reports can keep uncertain roots.
 */
export async function discoverAgentSessions(
  options?: Parameters<typeof discoverAgentSessionSnapshot>[0],
): Promise<AgentSession[]> {
  return (await discoverAgentSessionSnapshot(options)).sessions;
}

function within(directory: string, candidate: string): boolean {
  const path = relative(directory, candidate);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

/** A workspace as attribution sees it: canonical `path`, its git worktree `root`, and the session it recorded. */
export interface AgentWorkspace {
  path: string;
  root: string | null;
  recorded: AgentSession | null;
}

export function agentKey(session: Pick<AgentSession, 'tool' | 'sessionId'>): string {
  return `${session.tool}:${session.sessionId}`;
}

function activeAt(session: AgentSession): number {
  const at = Date.parse(session.lastActiveAt ?? '');
  return Number.isFinite(at) ? at : -Infinity;
}

/**
 * Rewrites or drops a recorded command session when T3 Code ownership maps that native provider session to a T3 Code
 * thread (or suppresses it because the owning T3 thread is deleted or archived).
 */
export function resolveRecordedSession(
  recorded: AgentSession,
  aliases?: Readonly<Record<string, string>>,
): AgentSession | null {
  if (!aliases) return recorded;
  const key = agentKey(recorded);
  if (!Object.hasOwn(aliases, key)) return recorded;
  const target = aliases[key];
  if (!target) return null;
  if (target.startsWith('t3-code:')) {
    const threadId = target.slice('t3-code:'.length);
    if (T3_SESSION_ID.test(threadId)) return { ...recorded, tool: 't3-code', sessionId: threadId };
  }
  return null;
}

/**
 * The sessions working in each workspace, most recently active first. A session belongs to the deepest workspace
 * whose path holds its cwd, and to every workspace whose git worktree root is its cwd. A workspace's recorded session
 * is added with the discovered session's details when it is running, or on its own for `COMMAND_ATTRIBUTION_MS`
 * after the command, after applying any known T3 Code provider-ownership aliases.
 */
export function attributeAgentSessions(
  workspaces: AgentWorkspace[],
  sessions: AgentSession[],
  now: number,
  aliases?: Readonly<Record<string, string>>,
): AgentSession[][] {
  const found = workspaces.map(() => new Map<string, AgentSession>());
  for (const session of sessions) {
    const holders = workspaces.flatMap((workspace, i) => (within(workspace.path, session.cwd) ? [i] : []));
    const deepest = Math.max(-1, ...holders.map((i) => workspaces[i]!.path.length));
    workspaces.forEach((workspace, i) => {
      const inside = holders.includes(i) && workspace.path.length === deepest;
      if (inside || workspace.root === session.cwd) found[i]!.set(agentKey(session), session);
    });
  }
  workspaces.forEach(({ recorded }, i) => {
    if (!recorded) return;
    const effective = resolveRecordedSession(recorded, aliases);
    if (!effective) return;
    const key = agentKey(effective);
    const running = found[i]!.get(key) ?? sessions.find((session) => agentKey(session) === key);
    if (running) {
      const newer = activeAt(effective) > activeAt(running);
      found[i]!.set(key, newer ? { ...running, lastActiveAt: effective.lastActiveAt } : running);
    } else if (now - activeAt(effective) <= COMMAND_ATTRIBUTION_MS) {
      found[i]!.set(key, effective);
    }
  });
  return found.map((map) => [...map.values()].toSorted((a, b) => activeAt(b) - activeAt(a)));
}
