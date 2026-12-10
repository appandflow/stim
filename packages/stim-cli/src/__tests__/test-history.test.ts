import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_HISTORY_LIMIT, type TestRunRecord } from '@stim-cli/core/state';
import {
  createTestOutputTail,
  formatTestCommand,
  formatTestErrorTail,
  inferTestRunner,
  mergeTestRunRecord,
  resolveTestWorkspaceRoot,
  TEST_COMMAND_MAX_CHARS,
  TEST_ERROR_TAIL_MAX_BYTES,
  TEST_ERROR_TAIL_MAX_LINES,
  workspaceTestEntries,
} from '../engine/test-history.ts';
import { upsertProject } from '../workspace/config.ts';

describe('inferTestRunner', () => {
  test.each([
    { argv: ['cargo', 'nextest', 'run'], script: null, expected: 'nextest' },
    { argv: ['cargo', '+nightly', 'nextest', 'run'], script: null, expected: 'nextest' },
    { argv: ['cargo', 'test'], script: null, expected: 'cargo' },
    { argv: ['npm', 'run', 'test'], script: 'jest --ci', expected: 'jest' },
    { argv: ['pnpm', 'run', 'test'], script: 'vitest run', expected: 'vitest' },
    { argv: ['npm', 'run', 'test'], script: 'node --test', expected: 'node' },
    { argv: ['npm', 'run', 'test'], script: 'cargo test --workspace', expected: 'cargo' },
    { argv: ['npx', 'jest', 'src/a.test.ts'], script: null, expected: 'jest' },
    { argv: ['pnpm', 'exec', 'vitest', 'run'], script: null, expected: 'vitest' },
    { argv: ['/usr/local/bin/node', '--test', 'a.test.mjs'], script: null, expected: 'node' },
    { argv: ['pytest', '-q'], script: null, expected: 'pytest' },
  ])('$argv (script=$script) -> $expected', ({ argv, script, expected }) => {
    expect(inferTestRunner(argv, script)).toBe(expected);
  });
});

describe('formatTestCommand', () => {
  test('strips absolute executable path directory, appends extra args, and bounds length', () => {
    expect(formatTestCommand(['/opt/homebrew/bin/node', '--test'], ['a.test.mjs'])).toBe('node --test a.test.mjs');
    const long = formatTestCommand(['cargo', 'nextest', 'run'], ['--filter', 'x'.repeat(250)]);
    expect(long.length).toBe(TEST_COMMAND_MAX_CHARS);
    expect(long.endsWith('...')).toBe(true);
  });
});

describe('formatTestErrorTail', () => {
  test('strips ANSI escapes, collapses carriage-return progress lines, and bounds lines and UTF-8 bytes', () => {
    const tail = createTestOutputTail();
    tail.push('\u001b[32mcompiling 1/2\rcompiling 2/2\u001b[0m\n\n');
    for (let i = 1; i <= 20; i += 1) {
      tail.push(`\u001b[31mline ${i}\u001b[0m\n`);
    }
    const result = tail.tail();
    expect(result).toBe(Array.from({ length: TEST_ERROR_TAIL_MAX_LINES }, (_, i) => `line ${i + 9}`).join('\n'));
    expect(result).not.toContain('\u001b');

    const oversized = formatTestErrorTail(`${'a'.repeat(1500)}\n${'b'.repeat(3000)}`);
    expect(oversized).not.toBeNull();
    expect(Buffer.byteLength(oversized ?? '', 'utf8')).toBeLessThanOrEqual(TEST_ERROR_TAIL_MAX_BYTES);
    expect((oversized ?? '').endsWith('b'.repeat(100))).toBe(true);
  });
});

describe('mergeTestRunRecord', () => {
  const make = (id: string, status: TestRunRecord['status'] = 'passed'): TestRunRecord => ({
    id,
    kind: 'rust',
    runner: 'cargo',
    command: 'cargo test',
    status,
    placement: 'local',
    machine: null,
    startedAt: '2026-12-09T10:00:00.000Z',
    finishedAt: status === 'running' ? null : '2026-12-09T10:00:01.000Z',
    durationMs: status === 'running' ? null : 1000,
    exitCode: status === 'running' ? null : 0,
  });

  test('updates an existing id in place without duplicates and keeps running runs under the cap', () => {
    const initial: TestRunRecord[] = [
      { ...make('r1', 'running'), placement: 'remote', machine: 'worker-1' },
      ...Array.from({ length: TEST_HISTORY_LIMIT - 1 }, (_, i) => make(`done-${i}`)),
    ];
    const fellBack = mergeTestRunRecord(initial, { ...make('r1', 'running'), placement: 'local', machine: null });
    expect(fellBack).toHaveLength(TEST_HISTORY_LIMIT);
    expect(fellBack.filter((entry) => entry.id === 'r1')).toEqual([
      expect.objectContaining({ id: 'r1', placement: 'local', machine: null }),
    ]);

    const withSecondRunning = mergeTestRunRecord(fellBack, make('r2', 'running'));
    expect(withSecondRunning).toHaveLength(TEST_HISTORY_LIMIT);
    expect(withSecondRunning.filter((entry) => entry.status === 'running').map((entry) => entry.id)).toEqual([
      'r2',
      'r1',
    ]);
  });
});

describe('workspaceTestEntries liveness', () => {
  const running = (id: string, owner: TestRunRecord['owner']): TestRunRecord => ({
    id,
    kind: 'rust',
    runner: 'cargo',
    command: 'cargo test',
    status: 'running',
    placement: 'local',
    machine: null,
    startedAt: '2026-12-09T10:00:00.000Z',
    finishedAt: null,
    durationMs: null,
    exitCode: null,
    owner,
  });

  test('degrades provably gone running entries to cancelled and strips owner from every entry', () => {
    const entries = workspaceTestEntries(
      {
        tests: [
          running('alive', { pid: 100, processToken: 'tok-alive' }),
          running('gone', { pid: 101, processToken: 'tok-gone' }),
          running('reused', { pid: 102, processToken: 'tok-reused' }),
          running('no-token-dead', { pid: 103, processToken: null }),
          running('no-token-live', { pid: 104, processToken: null }),
        ],
      },
      {
        inspect: (owner) =>
          owner?.processToken === 'tok-alive' ? 'same' : owner?.processToken === 'tok-gone' ? 'gone' : 'different',
        alive: (pid) => pid === 104,
      },
    );
    expect(entries.map((entry) => ({ id: entry.id, status: entry.status, finishedAt: entry.finishedAt }))).toEqual([
      { id: 'alive', status: 'running', finishedAt: null },
      { id: 'gone', status: 'cancelled', finishedAt: null },
      { id: 'reused', status: 'cancelled', finishedAt: null },
      { id: 'no-token-dead', status: 'cancelled', finishedAt: null },
      { id: 'no-token-live', status: 'running', finishedAt: null },
    ]);
    for (const entry of entries) expect(entry).not.toHaveProperty('owner');
  });
});

describe('resolveTestWorkspaceRoot', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-test-ws-root-')));
    vi.stubEnv('STIM_HOME', join(root, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test('resolves Cargo workspace root, nearest registered project, Git checkout root, and null outside projects', () => {
    const bare = join(root, 'scratch');
    mkdirSync(bare);
    expect(resolveTestWorkspaceRoot(bare, bare)).toBeNull();

    const rustRepo = join(root, 'rust-repo');
    const crateSrc = join(rustRepo, 'crates', 'core', 'src');
    mkdirSync(crateSrc, { recursive: true });
    writeFileSync(join(rustRepo, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core"]\n');
    writeFileSync(join(rustRepo, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n');
    expect(resolveTestWorkspaceRoot(crateSrc, join(rustRepo, 'crates', 'core'))).toBe(rustRepo);

    const registeredSub = join(rustRepo, 'crates', 'core');
    upsertProject(registeredSub, {});
    expect(resolveTestWorkspaceRoot(crateSrc, registeredSub)).toBe(registeredSub);

    const gitOnly = join(root, 'git-only');
    const nested = join(gitOnly, 'sub');
    mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: gitOnly });
    expect(resolveTestWorkspaceRoot(nested, nested)).toBe(gitOnly);
  });
});
