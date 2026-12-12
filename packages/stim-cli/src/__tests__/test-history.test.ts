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
  test.each([
    {
      name: 'rust nextest ignores extra args and inline secrets',
      argv: ['cargo', 'nextest', 'run', '--token=s3cr3t', 'API_KEY=xyz'],
      options: { kind: 'rust' },
      expected: 'cargo nextest run',
    },
    {
      name: 'rust cargo test ignores extra args',
      argv: ['cargo', 'test', '--lib', '--', '--nocapture'],
      options: { kind: 'rust' },
      expected: 'cargo test',
    },
    {
      name: 'package manager script uses safe manager test summary',
      argv: ['pnpm', 'run', 'test'],
      options: { script: 'vitest run --token=s3cr3t', manager: 'pnpm', kind: 'js' },
      expected: 'pnpm test',
    },
    {
      name: 'direct node --test strips path and trailing args/secrets',
      argv: ['/opt/homebrew/bin/node', '--test', 'a.test.mjs', '--token=s3cr3t'],
      options: {},
      expected: 'node --test',
    },
    {
      name: 'direct node -e never persists inline code or secrets',
      argv: ['/opt/homebrew/bin/node', '-e', 'console.log("API_KEY=xyz")'],
      options: {},
      expected: 'node',
    },
    {
      name: 'launcher-wrapped direct runner omits all flags and secrets',
      argv: ['pnpm', 'exec', 'vitest', 'run', '--token=s3cr3t'],
      options: {},
      expected: 'vitest',
    },
    {
      name: 'custom arbitrary command keeps only sanitized executable basename',
      argv: ['/usr/local/bin/pytest', '-k', 'auth', '--token=s3cr3t', 'API_KEY=xyz'],
      options: {},
      expected: 'pytest',
    },
    {
      name: 'strips ANSI/OSC escape sequences and control characters from command basename',
      argv: ['/tmp/\u001b]0;title\u0007\u001b[31mmy-runner\u001b[0m\u0000\u0007\u0008', '--password=secret'],
      options: {},
      expected: 'my-runner',
    },
  ])('$name', ({ argv, options, expected }) => {
    const formatted = formatTestCommand(argv, options);
    expect(formatted).toBe(expected);
    expect(formatted).not.toContain('s3cr3t');
    expect(formatted).not.toContain('API_KEY=xyz');
    expect(formatted).not.toContain('\u001b');
  });

  test('bounds overlong custom executable names', () => {
    const long = formatTestCommand([`/usr/local/bin/${'x'.repeat(250)}`, '--token=s3cr3t']);
    expect(long.length).toBe(TEST_COMMAND_MAX_CHARS);
    expect(long.endsWith('...')).toBe(true);
    expect(long).not.toContain('s3cr3t');
  });
});

describe('formatTestErrorTail', () => {
  test('strips ANSI/OSC escapes and NUL/BEL/BS/C1 control chars, collapses CR progress, preserves tabs, and bounds output', () => {
    const tail = createTestOutputTail();
    tail.push('\u001b]0;window title\u0007\u001b[32mcompiling 1/2\rcompiling 2/2\u001b[0m\n\n');
    for (let i = 1; i <= 20; i += 1) {
      tail.push(`\u001b[31m\tline\u0000\u0007\u0008\u009b31m ${i}\u001b[0m\r\n`);
    }
    const result = tail.tail();
    expect(result).toBe(Array.from({ length: TEST_ERROR_TAIL_MAX_LINES }, (_, i) => `\tline ${i + 9}`).join('\n'));
    expect(result).not.toContain('\u001b');
    expect(result).not.toContain('\u0000');
    expect(result).not.toContain('\u0007');
    expect(result).not.toContain('\u0008');
    expect(result).not.toContain('\r');

    const oscOnly = formatTestErrorTail(
      '\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\\u009d0;c1\u009c ok',
    );
    expect(oscOnly).toBe('link ok');

    const oversized = formatTestErrorTail(`${'a'.repeat(1500)}\n${'b'.repeat(3000)}`);
    expect(oversized).not.toBeNull();
    expect(Buffer.byteLength(oversized ?? '', 'utf8')).toBeLessThanOrEqual(TEST_ERROR_TAIL_MAX_BYTES);
    expect((oversized ?? '').endsWith('b'.repeat(100))).toBe(true);
  });

  test('keeps stderr when more stdout arrives after it, with stderr lines last', () => {
    const flooded = createTestOutputTail();
    flooded.push('err-line\n', 'stderr');
    flooded.push(`${'x'.repeat(300000)}\nout-line src\n`, 'stdout');
    expect(flooded.tail()).toBe('out-line src\nerr-line');

    const stderrOnly = createTestOutputTail();
    stderrOnly.push('err-line\n', 'stderr');
    expect(stderrOnly.tail()).toBe('err-line');

    const stderrFull = createTestOutputTail();
    stderrFull.push('out-line\n');
    for (let i = 1; i <= 20; i += 1) stderrFull.push(`err ${i}\n`, 'stderr');
    expect(stderrFull.tail()).toBe(
      ['out-line', ...Array.from({ length: TEST_ERROR_TAIL_MAX_LINES - 1 }, (_, i) => `err ${i + 10}`)].join('\n'),
    );

    const stdoutFull = createTestOutputTail();
    for (let i = 1; i <= 50; i += 1) stdoutFull.push(`out ${i}\n`);
    stdoutFull.push('err-line\n', 'stderr');
    expect(stdoutFull.tail()).toBe(
      [...Array.from({ length: TEST_ERROR_TAIL_MAX_LINES - 1 }, (_, i) => `out ${i + 40}`), 'err-line'].join('\n'),
    );

    const stderrHuge = createTestOutputTail();
    stderrHuge.push('out-line\n');
    stderrHuge.push(`${'e'.repeat(5000)}\n`, 'stderr');
    expect(stderrHuge.tail()).toBe('e'.repeat(TEST_ERROR_TAIL_MAX_BYTES));
  });

  test('keeps stdout failure lines when cargo test fills stderr with Compiling lines', () => {
    const cargo = createTestOutputTail();
    for (let i = 1; i <= 20; i += 1) cargo.push(`   Compiling crate-${i} v0.1.0\n`, 'stderr');
    cargo.push('running 5 tests\ntest first ... ok\ntest second ... ok\ntest third ... ok\ntest ok_case ... ok\n');
    cargo.push('test bad_case ... FAILED\n\nfailures:\n');
    cargo.push("---- bad_case stdout ----\nthread 'bad_case' panicked at src/lib.rs:9:5\n");
    cargo.push('test result: FAILED. 4 passed; 1 failed\n');
    cargo.push('error: test failed, to rerun pass `--lib`\n', 'stderr');
    const tail = cargo.tail() ?? '';
    expect(tail.split('\n')).toEqual([
      'test ok_case ... ok',
      'test bad_case ... FAILED',
      'failures:',
      '---- bad_case stdout ----',
      "thread 'bad_case' panicked at src/lib.rs:9:5",
      'test result: FAILED. 4 passed; 1 failed',
      ...Array.from({ length: 5 }, (_, i) => `   Compiling crate-${i + 16} v0.1.0`),
      'error: test failed, to rerun pass `--lib`',
    ]);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(TEST_ERROR_TAIL_MAX_BYTES);
  });

  test('trims the larger stream by UTF-8 bytes and trims stdout first on ties', () => {
    const wide = createTestOutputTail();
    const text = '\u{1f680}'.repeat(150);
    wide.push(`out 1 ${text}\nout 2 ${text}\n`);
    wide.push(`err 1 ${text}\nerr 2 ${text}\n`, 'stderr');
    expect(wide.tail()).toBe(`out 2 ${text}\nerr 1 ${text}\nerr 2 ${text}`);
  });

  test('keeps stderr when the last line of each stream cannot fit together', () => {
    const longStderr = createTestOutputTail();
    const stderr = 'e'.repeat(1700);
    longStderr.push('o'.repeat(400));
    longStderr.push(stderr, 'stderr');
    expect(longStderr.tail()).toBe(stderr);
  });

  test('trims two older stdout lines to keep a single stderr error', () => {
    const output = createTestOutputTail();
    const stdout = Array.from({ length: 10 }, (_, i) => `${i}${'o'.repeat(99)}`);
    const stderr = 'e'.repeat(1200);
    output.push(stdout.join('\n'));
    output.push(stderr, 'stderr');
    expect(output.tail()).toBe([...stdout.slice(2), stderr].join('\n'));
  });

  test('trims the oldest stderr line when the stdout failure still fits', () => {
    const output = createTestOutputTail();
    const stdout = 'o'.repeat(1800);
    const stderr = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(80));
    output.push(stdout);
    output.push(stderr.join('\n'), 'stderr');
    expect(output.tail()).toBe([stdout, ...stderr.slice(1)].join('\n'));
  });

  test('keeps all stderr lines when the stdout failure cannot fit with the last one', () => {
    const output = createTestOutputTail();
    const stderr = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(100)).join('\n');
    output.push('o'.repeat(2000));
    output.push(stderr, 'stderr');
    expect(output.tail()).toBe(stderr);
  });

  test('keeps older stderr lines when both newest lines cannot fit together', () => {
    const output = createTestOutputTail();
    const stderr = [...['a', 'b', 'c', 'd', 'e'].map((letter) => letter.repeat(50)), 'e'.repeat(1100)].join('\n');
    output.push(`x\n${'o'.repeat(1000)}\n`);
    output.push(stderr, 'stderr');
    expect(output.tail()).toBe(stderr);
  });

  test('uses the full stderr line budget when the newest stdout line cannot fit', () => {
    const output = createTestOutputTail();
    const stderr = Array.from({ length: 12 }, (_, i) => `${i % 10}${'e'.repeat(99)}`).join('\n');
    output.push(`${'o'.repeat(2000)}\n`);
    output.push(stderr, 'stderr');
    expect(output.tail()).toBe(stderr);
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

  test('updates an existing id in place without duplicates and preserves all live running records plus completed cap', () => {
    const initial: TestRunRecord[] = [
      { ...make('r1', 'running'), placement: 'remote', machine: 'worker-1' },
      ...Array.from({ length: TEST_HISTORY_LIMIT }, (_, i) => make(`done-${i}`)),
    ];
    const updated = mergeTestRunRecord(initial, { ...make('r1', 'running'), placement: 'local', machine: null });
    expect(updated.filter((entry) => entry.id === 'r1')).toEqual([
      expect.objectContaining({ id: 'r1', placement: 'local', machine: null }),
    ]);

    const withSecondRunning = mergeTestRunRecord(updated, make('r2', 'running'));
    expect(withSecondRunning.filter((entry) => entry.status === 'running').map((entry) => entry.id)).toEqual([
      'r2',
      'r1',
    ]);
    expect(withSecondRunning.filter((entry) => entry.status !== 'running')).toHaveLength(TEST_HISTORY_LIMIT);
    const pub = workspaceTestEntries({ tests: withSecondRunning });
    expect(pub).toHaveLength(TEST_HISTORY_LIMIT);
    expect(pub.filter((entry) => entry.status === 'running').map((entry) => entry.id)).toEqual(['r2', 'r1']);
  });

  test('never evicts the oldest live running record when more than TEST_HISTORY_LIMIT runs are concurrently active', () => {
    let records: TestRunRecord[] = [];
    const checks = { inspect: () => 'same' as const, alive: () => true };
    const total = TEST_HISTORY_LIMIT + 3;
    for (let i = 1; i <= total; i += 1) {
      records = mergeTestRunRecord(
        records,
        { ...make(`live-${i}`, 'running'), owner: { pid: 2000 + i, processToken: `tok-${i}` } },
        checks,
      );
    }
    expect(records).toHaveLength(total);
    expect(records.some((entry) => entry.id === 'live-1')).toBe(true);
    expect(records.some((entry) => entry.id === `live-${total}`)).toBe(true);
    expect(workspaceTestEntries({ tests: records }, checks)).toHaveLength(TEST_HISTORY_LIMIT);
  });

  test('downgrades crashed running records with dead owners to cancelled before pruning so they never outrank newer completed runs', () => {
    const existing: TestRunRecord[] = [
      ...Array.from({ length: TEST_HISTORY_LIMIT - 1 }, (_, i) => make(`done-${i}`)),
      {
        ...make('crashed', 'running'),
        owner: { pid: 99999, processToken: 'tok-dead' },
      },
    ];
    const checks = { inspect: () => 'gone' as const, alive: () => false };

    const afterOne = mergeTestRunRecord(existing, make('newest-1'), checks);
    expect(afterOne.find((entry) => entry.id === 'crashed')).toBeUndefined();
    expect(afterOne).toHaveLength(TEST_HISTORY_LIMIT);
    expect(afterOne.map((entry) => entry.id)).toEqual([
      'newest-1',
      ...Array.from({ length: TEST_HISTORY_LIMIT - 1 }, (_, i) => `done-${i}`),
    ]);

    const recentDead: TestRunRecord[] = [
      {
        ...make('crashed-recent', 'running'),
        owner: { pid: 99998, processToken: 'tok-dead' },
      },
      make('done-old'),
    ];
    const afterNext = mergeTestRunRecord(recentDead, make('done-new'), checks);
    const downgraded = afterNext.find((entry) => entry.id === 'crashed-recent');
    expect(downgraded).toMatchObject({
      id: 'crashed-recent',
      status: 'cancelled',
      finishedAt: null,
      durationMs: null,
    });
    expect(downgraded).not.toHaveProperty('owner');
  });

  test('sanitizes control characters and ANSI sequences in persisted display fields', () => {
    const merged = mergeTestRunRecord([], {
      ...make('dirty', 'failed'),
      kind: 'rust\u0007\n',
      runner: '\u001b[32mcargo\u001b[0m\u0000',
      command: '\u001b]0;x\u0007cargo\ttest\r\n',
      machine: 'worker-1\u0008\u001b[31m',
      errorTail: '\u001b[31mfail\u0000\u0007\u0008!\u001b[0m\r\n',
    });
    expect(merged[0]).toMatchObject({
      kind: 'rust',
      runner: 'cargo',
      command: 'cargo test',
      machine: 'worker-1',
      errorTail: 'fail!',
    });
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

  test('keeps nested linked worktrees inside their own Git checkout boundary instead of a registered parent main checkout', () => {
    const mainRepo = join(root, 'repo');
    mkdirSync(join(mainRepo, 'crates', 'core', 'src'), { recursive: true });
    writeFileSync(join(mainRepo, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core"]\n');
    writeFileSync(join(mainRepo, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n');
    execFileSync('git', ['init', '-q'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
    execFileSync('git', ['add', '.'], { cwd: mainRepo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: mainRepo });

    upsertProject(mainRepo, {});

    const worktree = join(mainRepo, '.worktrees', 'feature');
    mkdirSync(join(mainRepo, '.worktrees'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', worktree], { cwd: mainRepo });
    const canonicalWorktree = realpathSync(worktree);
    const worktreeCrate = join(canonicalWorktree, 'crates', 'core');
    const worktreeCrateSrc = join(worktreeCrate, 'src');

    expect(resolveTestWorkspaceRoot(worktreeCrateSrc, worktreeCrate)).toBe(canonicalWorktree);
    expect(resolveTestWorkspaceRoot(canonicalWorktree, canonicalWorktree)).toBe(canonicalWorktree);

    const standalone = join(canonicalWorktree, 'standalone');
    mkdirSync(standalone, { recursive: true });
    writeFileSync(
      join(standalone, 'Cargo.toml'),
      '[package]\nname = "standalone"\nversion = "0.1.0"\nworkspace = "../../.."\n',
    );
    expect(resolveTestWorkspaceRoot(standalone, standalone)).toBe(standalone);
  });
});
