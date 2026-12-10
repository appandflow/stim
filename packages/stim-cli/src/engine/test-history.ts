import { realpathSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import {
  isPathPrefix,
  readWorkspaceTestRecords,
  TEST_HISTORY_LIMIT,
  TEST_RUNS_KEY,
  type TestRunEntry,
  type TestRunRecord,
  type WorkspaceState,
} from '@stim-cli/core/state';
import { pidExists } from '../metro.ts';
import { inspectProcessIdentity } from '../process-identity.ts';
import { stripAnsi } from '../process-output.ts';
import { getProject, loadConfig, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { findProjectRoot, findServerWorkspace } from '../workspace/project.ts';
import { updateWorkspaceState, updateWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import { repoRoot } from '../workspace/worktree.ts';
import { scriptRunsKinds } from './test-kinds.ts';
import { cargoWorkspaceRoot, scriptRunner } from './test-run.ts';

export const TEST_COMMAND_MAX_CHARS = 200;
export const TEST_ERROR_TAIL_MAX_LINES = 12;
export const TEST_ERROR_TAIL_MAX_BYTES = 2048;

const ROLLING_TAIL_MAX_CHARS = TEST_ERROR_TAIL_MAX_BYTES * 8;
const LAUNCHER_PREFIXES: readonly (readonly string[])[] = [['pnpm', 'exec'], ['npx'], ['bunx'], ['pnpm'], ['yarn']];
const KNOWN_DIRECT_RUNNERS = new Set(['jest', 'vitest', 'node']);

function executableName(word: string): string {
  return basename(word).replace(/\.(cmd|exe|js|mjs|cjs)$/i, '');
}

/** Infers a short runner label (`nextest`, `cargo`, `vitest`, `jest`, `node`, or the program name). */
export function inferTestRunner(argv: readonly string[], script: string | null): string | null {
  if (script !== null) {
    const plain = scriptRunner(script);
    if (plain) return plain;
    const cargo = scriptRunsKinds(script).get('rust');
    if (cargo === 'cargo-nextest') return 'nextest';
    if (cargo === 'cargo') return 'cargo';
  }
  const first = argv[0];
  if (!first) return null;
  const program = executableName(first);
  if (program === 'cargo') {
    const sub = argv[1]?.startsWith('+') ? argv[2] : argv[1];
    return sub === 'nextest' ? 'nextest' : 'cargo';
  }
  if (KNOWN_DIRECT_RUNNERS.has(program)) return program;
  for (const prefix of LAUNCHER_PREFIXES) {
    if (!prefix.every((word, idx) => executableName(argv[idx] ?? '') === word)) continue;
    const target = argv[prefix.length];
    if (!target) continue;
    const targetName = executableName(target);
    if (KNOWN_DIRECT_RUNNERS.has(targetName)) return targetName;
    if (targetName === 'cargo') {
      const sub = argv[prefix.length + 1]?.startsWith('+') ? argv[prefix.length + 2] : argv[prefix.length + 1];
      return sub === 'nextest' ? 'nextest' : 'cargo';
    }
  }
  return program || null;
}

/** Formats a single-line bounded command label for workspace test history. */
export function formatTestCommand(argv: readonly string[], extra: readonly string[] = []): string {
  const words = [...argv, ...extra];
  if (words.length === 0) return '';
  const first = words[0] ?? '';
  const displayFirst = isAbsolute(first) ? basename(first) : first;
  const joined = [displayFirst, ...words.slice(1)]
    .map((word) => word.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
  if (joined.length <= TEST_COMMAND_MAX_CHARS) return joined;
  return `${joined.slice(0, TEST_COMMAND_MAX_CHARS - 3)}...`;
}

function truncateUtf8Suffix(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = [...text];
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const char = chars[start - 1] ?? '';
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    start -= 1;
  }
  return chars.slice(start).join('');
}

/** Strips ANSI sequences and keeps at most the last 12 non-empty lines within 2048 UTF-8 bytes. */
export function formatTestErrorTail(raw: string): string | null {
  if (!raw) return null;
  const clean = stripAnsi(raw).replaceAll('\r\n', '\n');
  const lines: string[] = [];
  for (const line of clean.split('\n')) {
    const settled = line.includes('\r')
      ? (line
          .split('\r')
          .findLast((part) => part.trim().length > 0)
          ?.trimEnd() ?? '')
      : line.trimEnd();
    if (settled.trim().length > 0) lines.push(settled);
  }
  if (lines.length === 0) return null;
  const kept = lines.slice(-TEST_ERROR_TAIL_MAX_LINES);
  while (kept.length > 1 && Buffer.byteLength(kept.join('\n'), 'utf8') > TEST_ERROR_TAIL_MAX_BYTES) {
    kept.shift();
  }
  const joined = kept.join('\n');
  const bounded = truncateUtf8Suffix(joined, TEST_ERROR_TAIL_MAX_BYTES);
  return bounded.length > 0 ? bounded : null;
}

/** Rolling bounded tail collector for streamed remote test output. */
export function createTestOutputTail(): { push(chunk: string): void; tail(): string | null } {
  let buffer = '';
  return {
    push(chunk: string) {
      if (!chunk) return;
      buffer += chunk;
      if (buffer.length > ROLLING_TAIL_MAX_CHARS) {
        buffer = buffer.slice(-ROLLING_TAIL_MAX_CHARS);
      }
    },
    tail() {
      return formatTestErrorTail(buffer);
    },
  };
}

/** Inserts or updates a run by `id` while preserving running entries and capping history at `TEST_HISTORY_LIMIT`. */
export function mergeTestRunRecord(existing: readonly TestRunRecord[], next: TestRunRecord): TestRunRecord[] {
  const index = existing.findIndex((entry) => entry.id === next.id);
  const updated = index >= 0 ? [...existing.slice(0, index), next, ...existing.slice(index + 1)] : [next, ...existing];
  if (updated.length <= TEST_HISTORY_LIMIT) return updated;
  const keepRunning = new Set(
    updated
      .filter((entry) => entry.status === 'running')
      .slice(0, TEST_HISTORY_LIMIT)
      .map((entry) => entry.id),
  );
  const finishedBudget = Math.max(0, TEST_HISTORY_LIMIT - keepRunning.size);
  const keepFinished = new Set(
    updated
      .filter((entry) => entry.status !== 'running')
      .slice(0, finishedBudget)
      .map((entry) => entry.id),
  );
  return updated.filter((entry) => keepRunning.has(entry.id) || keepFinished.has(entry.id));
}

function removeTestRunRecord(existing: readonly TestRunRecord[], id: string): TestRunRecord[] {
  return existing.filter((entry) => entry.id !== id);
}

/**
 * Returns public `TestRunEntry[]` for `status`, degrading any on-disk `running` entry whose owning `stim test`
 * process is provably gone to `cancelled` (`finishedAt: null`, `durationMs: null`) and stripping `owner`.
 */
export function workspaceTestEntries(
  state: WorkspaceState | null | undefined,
  {
    inspect = inspectProcessIdentity,
    alive = pidExists,
  }: {
    inspect?: typeof inspectProcessIdentity;
    alive?: (pid: number) => boolean;
  } = {},
): TestRunEntry[] {
  return readWorkspaceTestRecords(state).map((record) => {
    const { owner, ...entry } = record;
    if (entry.status !== 'running' || !owner) return entry;
    const dead =
      owner.processToken !== null
        ? (() => {
            const identity = inspect(owner);
            return identity === 'gone' || identity === 'different';
          })()
        : !alive(owner.pid);
    if (dead) {
      entry.status = 'cancelled';
      entry.finishedAt = null;
      entry.durationMs = null;
    }
    return entry;
  });
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function nearestRegisteredProject(target: string): string | null {
  let projects: Record<string, { worktreeRoot?: boolean }> | undefined;
  try {
    projects = loadConfig()?.projects;
  } catch {
    return null;
  }
  if (!projects) return null;
  const canonical = canonicalPath(target);
  let best: { path: string; length: number } | null = null;
  for (const [registered, record] of Object.entries(projects)) {
    if (record?.worktreeRoot) continue;
    const regCanonical = canonicalPath(registered);
    if (!isPathPrefix(regCanonical, canonical)) continue;
    if (!best || regCanonical.length > best.length) best = { path: registered, length: regCanonical.length };
  }
  return best?.path ?? null;
}

/**
 * Resolves the canonical workspace root for a `stim test` run: nearest registered project, else Stim app/server
 * workspace, else nearest Cargo workspace/manifest root, else Git checkout root; null outside any project or repo.
 */
export function resolveTestWorkspaceRoot(cwd: string, dir: string): string | null {
  const registered = nearestRegisteredProject(dir) ?? nearestRegisteredProject(cwd);
  if (registered) return registered;
  const serverWorkspace = findServerWorkspace(dir)?.root ?? findServerWorkspace(cwd)?.root;
  if (serverWorkspace) return canonicalPath(serverWorkspace);
  const project = findProjectRoot(dir) ?? findProjectRoot(cwd);
  if (project) return canonicalPath(project);
  const gitRoot = repoRoot(dir) ?? repoRoot(cwd);
  const cargoRoot = cargoWorkspaceRoot(dir, gitRoot ?? undefined) ?? cargoWorkspaceRoot(cwd, gitRoot ?? undefined);
  if (cargoRoot) return canonicalPath(cargoRoot);
  if (gitRoot) return canonicalPath(gitRoot);
  return null;
}

export async function ensureTestWorkspaceRegistered(root: string, signal?: AbortSignal): Promise<void> {
  await withConfigLockAsync(() => {
    if (!getProject(root)) upsertProject(root, {});
  }, signal);
}

export async function upsertWorkspaceTestRunAsync(
  root: string,
  record: TestRunRecord,
  signal?: AbortSignal,
): Promise<void> {
  await updateWorkspaceStateAsync(
    root,
    (state) => ({
      ...state,
      [TEST_RUNS_KEY]: mergeTestRunRecord(readWorkspaceTestRecords(state), record),
    }),
    signal,
  );
}

export function upsertWorkspaceTestRun(root: string, record: TestRunRecord): void {
  updateWorkspaceState(root, (state) => ({
    ...state,
    [TEST_RUNS_KEY]: mergeTestRunRecord(readWorkspaceTestRecords(state), record),
  }));
}

export function removeWorkspaceTestRun(root: string, id: string): void {
  updateWorkspaceState(root, (state) => {
    const next = removeTestRunRecord(readWorkspaceTestRecords(state), id);
    if (next.length > 0) return { ...state, [TEST_RUNS_KEY]: next };
    const { [TEST_RUNS_KEY]: _removed, ...rest } = state;
    return rest;
  });
}
