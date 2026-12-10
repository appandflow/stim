import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  isPathPrefix,
  readWorkspaceTestRecords,
  selectPublicTestEntries,
  TEST_HISTORY_LIMIT,
  TEST_RUNS_KEY,
  type TestRunEntry,
  type TestRunOwner,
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
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const NODE_VALUE_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '-C',
  '--conditions',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-shard',
  '--test-timeout',
]);

function stripOscSequences(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const isEscOsc = code === 0x1b && text.charCodeAt(i + 1) === 0x5d;
    const isC1Osc = code === 0x9d;
    if (isEscOsc || isC1Osc) {
      i += isEscOsc ? 2 : 1;
      while (i < text.length) {
        const ch = text.charCodeAt(i);
        if (ch === 0x07 || ch === 0x9c) {
          i += 1;
          break;
        }
        if (ch === 0x1b && text.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function stripControlChars(text: string, preserveWhitespace: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += preserveWhitespace ? text[i] : ' ';
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    out += text[i];
  }
  return out;
}

function sanitizeSingleLine(raw: string): string {
  return stripControlChars(stripAnsi(stripOscSequences(raw)), false)
    .replace(/\s+/g, ' ')
    .trim();
}

function boundCommandLabel(label: string): string {
  const clean = sanitizeSingleLine(label);
  if (!clean) return 'test';
  if (clean.length <= TEST_COMMAND_MAX_CHARS) return clean;
  return `${clean.slice(0, TEST_COMMAND_MAX_CHARS - 3)}...`;
}

function executableName(word: string): string {
  return sanitizeSingleLine(basename(sanitizeSingleLine(word)).replace(/\.(cmd|exe|js|mjs|cjs)$/i, ''));
}

function isNodeTestInvocation(argv: readonly string[], offset: number): boolean {
  for (let i = offset + 1; i < argv.length; i += 1) {
    const word = argv[i] ?? '';
    if (word === '--test') return true;
    if (NODE_VALUE_FLAGS.has(word)) {
      i += 1;
      continue;
    }
    if (word === '--' || !word.startsWith('-')) return false;
  }
  return false;
}

function cargoSubcommand(argv: readonly string[], offset: number): string | undefined {
  return argv[offset + 1]?.startsWith('+') ? argv[offset + 2] : argv[offset + 1];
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
    return cargoSubcommand(argv, 0) === 'nextest' ? 'nextest' : 'cargo';
  }
  if (KNOWN_DIRECT_RUNNERS.has(program)) return program;
  for (const prefix of LAUNCHER_PREFIXES) {
    if (!prefix.every((word, idx) => executableName(argv[idx] ?? '') === word)) continue;
    const target = argv[prefix.length];
    if (!target) continue;
    const targetName = executableName(target);
    if (KNOWN_DIRECT_RUNNERS.has(targetName)) return targetName;
    if (targetName === 'cargo') {
      return cargoSubcommand(argv, prefix.length) === 'nextest' ? 'nextest' : 'cargo';
    }
  }
  return program || null;
}

/**
 * Formats a safe, fixed, bounded single-line command summary for workspace test history without persisting
 * arbitrary CLI argument values or secrets.
 */
export function formatTestCommand(
  argv: readonly string[],
  options: { script?: string | null; manager?: string | null; kind?: string | null } = {},
): string {
  const { script = null, manager = null, kind = null } = options;
  if (script !== null) {
    const pm =
      (manager && PACKAGE_MANAGERS.has(manager) ? manager : null) ??
      (argv[0] && PACKAGE_MANAGERS.has(executableName(argv[0])) ? executableName(argv[0]) : null);
    if (pm) return boundCommandLabel(`${pm} test`);
  }

  const first = argv[0];
  if (!first) return kind === 'rust' ? 'cargo test' : 'test';
  const program = executableName(first);

  if (program === 'cargo') {
    const sub = cargoSubcommand(argv, 0);
    if (sub === 'nextest') return 'cargo nextest run';
    if (sub === 'test' || kind === 'rust') return 'cargo test';
    return 'cargo';
  }
  if (program === 'vitest' || program === 'jest') return program;
  if (program === 'node') return isNodeTestInvocation(argv, 0) ? 'node --test' : 'node';

  for (const prefix of LAUNCHER_PREFIXES) {
    if (!prefix.every((word, idx) => executableName(argv[idx] ?? '') === word)) continue;
    const target = argv[prefix.length];
    if (!target) continue;
    const targetName = executableName(target);
    if (targetName === 'vitest' || targetName === 'jest') return targetName;
    if (targetName === 'cargo') {
      const sub = cargoSubcommand(argv, prefix.length);
      if (sub === 'nextest') return 'cargo nextest run';
      if (sub === 'test' || kind === 'rust') return 'cargo test';
      return 'cargo';
    }
  }

  return boundCommandLabel(program || 'test');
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

/** Strips ANSI/OSC sequences and control characters and keeps at most the last 12 non-empty lines within 2048 bytes. */
export function formatTestErrorTail(raw: string): string | null {
  if (!raw) return null;
  const clean = stripControlChars(stripAnsi(stripOscSequences(raw)), true).replaceAll('\r\n', '\n');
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

function joinedBytes(lines: readonly string[]): number {
  return Buffer.byteLength(lines.join('\n'), 'utf8');
}

function joinStreamTails(stdoutTail: string, stderrTail: string): string {
  const sLines = stdoutTail.split('\n').filter((line) => line.length > 0);
  const eLines = stderrTail.split('\n').filter((line) => line.length > 0);
  const halfLines = Math.floor(TEST_ERROR_TAIL_MAX_LINES / 2);
  const eKeep = Math.min(eLines.length, Math.max(halfLines, TEST_ERROR_TAIL_MAX_LINES - sLines.length));
  const sKeep = Math.min(sLines.length, TEST_ERROR_TAIL_MAX_LINES - eKeep);
  const sKept = sLines.slice(sLines.length - sKeep);
  const eKept = eLines.slice(eLines.length - eKeep);
  while (joinedBytes([...sKept, ...eKept]) > TEST_ERROR_TAIL_MAX_BYTES) {
    if (sKept.length > 1 && eKept.length > 1) {
      if (joinedBytes(sKept) >= joinedBytes(eKept)) sKept.shift();
      else eKept.shift();
    } else if (sKept.length > 1) {
      sKept.shift();
    } else if (eKept.length > 1) {
      const lastStderr = eKept[eKept.length - 1] ?? '';
      if (sKept.length === 1 && joinedBytes([sKept[0] ?? '', lastStderr]) > TEST_ERROR_TAIL_MAX_BYTES) {
        sKept.shift();
      } else {
        eKept.shift();
      }
    } else if (sKept.length === 1 && eKept.length === 1) {
      sKept.shift();
    } else {
      break;
    }
  }
  return truncateUtf8Suffix([...sKept, ...eKept].join('\n'), TEST_ERROR_TAIL_MAX_BYTES);
}

/** Collects a bounded tail of remote test output, with stderr after stdout and a shared line budget. */
export function createTestOutputTail(): {
  push(chunk: string, stream?: 'stdout' | 'stderr'): void;
  tail(): string | null;
} {
  const buffers = { stdout: '', stderr: '' };
  return {
    push(chunk: string, stream: 'stdout' | 'stderr' = 'stdout') {
      if (!chunk) return;
      buffers[stream] += chunk;
      if (buffers[stream].length > ROLLING_TAIL_MAX_CHARS) {
        buffers[stream] = buffers[stream].slice(-ROLLING_TAIL_MAX_CHARS);
      }
    },
    tail() {
      const stdoutTail = formatTestErrorTail(buffers.stdout);
      const stderrTail = formatTestErrorTail(buffers.stderr);
      if (!stdoutTail || !stderrTail) return stdoutTail ?? stderrTail;
      return joinStreamTails(stdoutTail, stderrTail);
    },
  };
}

export interface TestLivenessChecks {
  inspect?: typeof inspectProcessIdentity;
  alive?: (pid: number) => boolean;
}

function isOwnerDead(
  owner: TestRunOwner | undefined,
  { inspect = inspectProcessIdentity, alive = pidExists }: TestLivenessChecks = {},
): boolean {
  if (!owner) return false;
  if (owner.processToken !== null) {
    const identity = inspect(owner);
    return identity === 'gone' || identity === 'different';
  }
  return !alive(owner.pid);
}

function normalizeRunningRecord(record: TestRunRecord, checks?: TestLivenessChecks): TestRunRecord {
  if (record.status !== 'running' || !isOwnerDead(record.owner, checks)) return record;
  const { owner: _owner, ...rest } = record;
  return {
    ...rest,
    status: 'cancelled',
    finishedAt: null,
    durationMs: null,
  };
}

function sanitizeRecord(record: TestRunRecord): TestRunRecord {
  const kind = record.kind ? sanitizeSingleLine(record.kind) || null : null;
  const runner = record.runner ? sanitizeSingleLine(record.runner) || null : null;
  const command = boundCommandLabel(record.command);
  const machine = record.machine ? sanitizeSingleLine(record.machine) || null : null;
  const errorTail =
    record.errorTail === undefined
      ? undefined
      : record.errorTail === null
        ? null
        : formatTestErrorTail(record.errorTail);
  return {
    ...record,
    kind,
    runner,
    command,
    machine,
    ...(errorTail !== undefined ? { errorTail } : {}),
  };
}

/**
 * Inserts or updates a run by `id`, downgrading provably dead `running` records to `cancelled` before pruning.
 * Keeps every genuinely active `running` record on disk plus up to `TEST_HISTORY_LIMIT` completed records.
 */
export function mergeTestRunRecord(
  existing: readonly TestRunRecord[],
  next: TestRunRecord,
  checks?: TestLivenessChecks,
): TestRunRecord[] {
  const sanitizedNext = sanitizeRecord(next);
  const normalized = existing.map((entry) =>
    entry.id === sanitizedNext.id ? entry : normalizeRunningRecord(entry, checks),
  );
  const index = normalized.findIndex((entry) => entry.id === sanitizedNext.id);
  const updated =
    index >= 0
      ? [...normalized.slice(0, index), sanitizedNext, ...normalized.slice(index + 1)]
      : [sanitizedNext, ...normalized];

  let finishedKept = 0;
  return updated.filter((entry) => {
    if (entry.status === 'running') return true;
    if (finishedKept >= TEST_HISTORY_LIMIT) return false;
    finishedKept += 1;
    return true;
  });
}

function removeTestRunRecord(existing: readonly TestRunRecord[], id: string): TestRunRecord[] {
  return existing.filter((entry) => entry.id !== id);
}

/**
 * Returns public `TestRunEntry[]` for `status`, degrading any on-disk `running` entry whose owning `stim test`
 * process is provably gone to `cancelled` (`finishedAt: null`, `durationMs: null`), stripping `owner`, and capping at
 * `TEST_HISTORY_LIMIT` with live running entries prioritized over completed ones.
 */
export function workspaceTestEntries(
  state: WorkspaceState | null | undefined,
  checks: TestLivenessChecks = {},
): TestRunEntry[] {
  const entries = readWorkspaceTestRecords(state).map((record) => {
    const { owner: _owner, ...entry } = normalizeRunningRecord(record, checks);
    return entry;
  });
  return selectPublicTestEntries(entries);
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function nearestRegisteredProject(target: string, boundary: string | null): string | null {
  let projects: Record<string, { worktreeRoot?: boolean }> | undefined;
  try {
    projects = loadConfig()?.projects;
  } catch {
    return null;
  }
  if (!projects) return null;
  const canonical = canonicalPath(target);
  if (boundary && !isPathPrefix(boundary, canonical)) return null;
  let best: { path: string; length: number } | null = null;
  for (const [registered, record] of Object.entries(projects)) {
    if (record?.worktreeRoot) continue;
    const regCanonical = canonicalPath(registered);
    if (!isPathPrefix(regCanonical, canonical)) continue;
    if (boundary && !isPathPrefix(boundary, regCanonical)) continue;
    if (!best || regCanonical.length > best.length) best = { path: registered, length: regCanonical.length };
  }
  return best?.path ?? null;
}

/**
 * Resolves the canonical workspace root for a `stim test` run within the current Git checkout boundary when inside
 * one: nearest registered project, else Stim app/server workspace, else nearest Cargo workspace/manifest root, else
 * Git checkout root; null outside any project or repo.
 */
export function resolveTestWorkspaceRoot(cwd: string, dir: string): string | null {
  const rawGitRoot = repoRoot(cwd) ?? repoRoot(dir);
  const gitRoot = rawGitRoot ? canonicalPath(rawGitRoot) : null;
  const withinBoundary = (candidate: string | null | undefined): string | null => {
    if (!candidate) return null;
    const canonical = canonicalPath(candidate);
    if (gitRoot && !isPathPrefix(gitRoot, canonical)) return null;
    return canonical;
  };

  const registered = nearestRegisteredProject(dir, gitRoot) ?? nearestRegisteredProject(cwd, gitRoot);
  if (registered) return registered;
  const serverWorkspace =
    withinBoundary(findServerWorkspace(dir)?.root) ?? withinBoundary(findServerWorkspace(cwd)?.root);
  if (serverWorkspace) return serverWorkspace;
  const project = withinBoundary(findProjectRoot(dir)) ?? withinBoundary(findProjectRoot(cwd));
  if (project) return project;

  const canonicalDir = canonicalPath(dir);
  const canonicalCwd = canonicalPath(cwd);
  const cargoRoot =
    (gitRoot === null || isPathPrefix(gitRoot, canonicalDir)
      ? withinBoundary(cargoWorkspaceRoot(canonicalDir, gitRoot ?? undefined))
      : null) ??
    (gitRoot === null || isPathPrefix(gitRoot, canonicalCwd)
      ? withinBoundary(cargoWorkspaceRoot(canonicalCwd, gitRoot ?? undefined))
      : null);
  if (cargoRoot) return cargoRoot;
  if (gitRoot) return gitRoot;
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
