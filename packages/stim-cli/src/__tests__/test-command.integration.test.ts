import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestExitEvent } from '@stim-cli/core/protocol';
import { readWorkspaceState, readWorkspaceTestRecords, readWorkspaceTests } from '@stim-cli/core/state';
import { loadConfig, upsertProject } from '../workspace/config.ts';
import { listBuildSlots } from '../engine/build-slots.ts';
import { listTestSlots, tryAcquireTestSlot } from '../engine/test-slots.ts';
import { listTestWaiting } from '../engine/wait-queue.ts';
import { signalLedGroup, stopGroupLeftovers } from '../engine/slot-command.ts';
import { BuildHost } from '../job/offload/host.ts';
import { TestRuns } from '../job/offload/test-host.ts';
import { captureProcessIdentity, inspectProcessIdentity } from '../process-identity.ts';

vi.mock('../process-identity.ts', async (load) => {
  const actual = await load<typeof import('../process-identity.ts')>();
  return {
    ...actual,
    inspectProcessIdentity: vi.fn<typeof actual.inspectProcessIdentity>(actual.inspectProcessIdentity),
  };
});

const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));

const FAKE_RUNNER = `#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs');
const [hold] = (process.env.FAKE_HOLD ?? '').split(',').filter(Boolean);
const line = JSON.stringify({ argv: process.argv.slice(2), vitest: process.env.VITEST_MAX_WORKERS ?? null, run: process.env.STIM_TEST_RUN ?? null });
console.log(line);
if (hold) writeFileSync(hold + '.out', line);
if (hold && process.env.FAKE_WORKER) {
  const onTerm = process.env.FAKE_WORKER === 'slow' ? \`setInterval(() => require('node:fs').existsSync(\${JSON.stringify(hold + '.release')}) && process.exit(0), 20)\` : '';
  const worker = require('node:child_process').spawn(process.execPath, ['-e', \`require('node:fs').writeFileSync(\${JSON.stringify(hold + '.worker')}, String(process.pid)); process.on('SIGTERM', () => { \${onTerm} }); setInterval(() => {}, 1000);\`], { stdio: 'ignore' });
  worker.unref();
}
if (process.env.FAKE_IGNORE_TERM) process.on('SIGTERM', () => {});
if (process.env.FAKE_TERM_EXIT_0) process.on('SIGTERM', () => process.exit(0));
if (process.env.FAKE_NESTED_HOLD) {
  const inner = require('node:child_process').spawn(process.execPath, [process.env.FAKE_NESTED_HOLD, 'test', '--', 'jest'], { env: { ...process.env, FAKE_NESTED_HOLD: '', FAKE_HOLD: hold + '-inner' }, stdio: 'ignore' });
  writeFileSync(hold + '.inner-stim', String(inner.pid));
  inner.on('exit', (code, signal) => writeFileSync(hold + '.inner-exit', String(code ?? signal)));
}
if (process.env.FAKE_NESTED) {
  const r = require('node:child_process').spawnSync(process.execPath, [process.env.FAKE_NESTED, 'test', '--', 'jest'], { env: { ...process.env, FAKE_NESTED: '', FAKE_WORKER: 'ignore', FAKE_HOLD: hold + '-inner', FAKE_EXIT_AFTER_START: '1' }, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (hold) {
  writeFileSync(hold + '.started', String(process.pid));
  if (process.env.FAKE_EXIT_AFTER_START) setTimeout(() => process.exit(0), 200);
  const wait = setInterval(() => { if (existsSync(hold + '.go')) { clearInterval(wait); process.exit(0); } }, 20);
} else process.exit(Number(process.env.FAKE_EXIT ?? 0));
`;

let home: string;
let app: string;
let bin: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-test-command-')));
  app = join(home, 'app');
  bin = join(app, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['jest', 'vitest']) {
    writeFileSync(join(bin, name), FAKE_RUNNER);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'jest --ci' } }));
  writeFileSync(join(app, 'package-lock.json'), '{}');
  mkdirSync(join(app, 'node_modules', 'vitest'));
  writeFileSync(join(app, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ version: '5.0.4' }));
  vi.stubEnv('STIM_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

interface Run {
  child: ReturnType<typeof spawn>;
  done: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function start(args: string[], env: NodeJS.ProcessEnv = {}, cwd = app): Run {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.STIM_TEST_RUN;
  delete childEnv.VITEST_MAX_WORKERS;
  delete childEnv.CARGO_BUILD_JOBS;
  delete childEnv.RUST_TEST_THREADS;
  delete childEnv.NEXTEST_TEST_THREADS;
  Object.assign(childEnv, {
    STIM_HOME: home,
    STIM_DAEMON: 'off',
    STIM_MAX_TESTS: '1',
    RUSTC_WRAPPER: '',
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    ...env,
  });
  const child = spawn(process.execPath, [cli, 'test', ...args], { cwd, env: childEnv });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once('close', (code) => resolve({ code, stdout, stderr })),
  );
  return { child, done };
}

const ran = (stdout: string): { argv: string[]; vitest: string | null; run: string | null } =>
  JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
const announced = (stderr: string) => /test\s+(\d+) workers \(/.exec(stderr)?.[1];
const liveSlots = () => listTestSlots().filter((slot) => slot.alive || slot.unresolved);

function fakeCargo() {
  writeFileSync(
    join(bin, 'cargo'),
    `#!/usr/bin/env node
console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), jobs: process.env.CARGO_BUILD_JOBS, threads: process.env.RUST_TEST_THREADS, wrapper: process.env.RUSTC_WRAPPER || undefined, cache: process.env.SCCACHE_DIR }));
process.exit(Number(process.env.CARGO_EXIT ?? 0));
`,
    { mode: 0o755 },
  );
}

describe.skipIf(process.platform === 'win32')('stim test', () => {
  test('passes a direct Jest run its worker count and its exit status, and frees the slot on a failure', async () => {
    const { code, stdout, stderr } = await start(['--', 'npx', 'jest', 'src/a.test.ts'], { FAKE_EXIT: '3' }).done;
    expect(code).toBe(3);
    const workers = announced(stderr);
    expect(Number(workers)).toBeGreaterThan(0);
    expect(ran(stdout)).toMatchObject({ argv: ['src/a.test.ts', `--maxWorkers=${workers}`], vitest: null });
    expect(liveSlots()).toEqual([]);
  }, 60_000);

  test("runs the project's test script through its package manager with the count forwarded to Jest", async () => {
    const { code, stdout, stderr } = await start([]).done;
    expect(code).toBe(0);
    expect(ran(stdout).argv).toEqual(['--ci', `--maxWorkers=${announced(stderr)}`]);
  }, 60_000);

  test('runs from a monorepo root without a workspace selection note', async () => {
    execFileSync('git', ['init', '-q'], { cwd: app });
    const mobile = join(app, 'mobile');
    mkdirSync(mobile);
    writeFileSync(
      join(mobile, 'package.json'),
      JSON.stringify({ name: 'mobile', dependencies: { 'react-native': '*' } }),
    );
    upsertProject(mobile, {});
    const { code, stderr } = await start([]).done;
    expect(code).toBe(0);
    expect(stderr).not.toContain('Using the Stim workspace');
  }, 60_000);

  test('Vitest gets the flag, with --minWorkers=1 before 3.2.4, and a serial Vitest config or a caller -w is kept', async () => {
    const vitest = await start(['--', 'vitest', 'run']).done;
    expect(ran(vitest.stdout)).toEqual({
      argv: ['run', `--maxWorkers=${announced(vitest.stderr)}`],
      vitest: null,
      run: expect.any(String),
    });
    writeFileSync(join(app, 'vitest.config.ts'), 'export default { test: { fileParallelism: false } };');
    const serial = await start(['--', 'vitest', 'run']).done;
    expect(ran(serial.stdout).argv).toEqual(['run']);
    expect(serial.stderr).toContain('no worker count passed: a Vitest config here may set its workers or run serially');
    rmSync(join(app, 'vitest.config.ts'));
    writeFileSync(join(app, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ version: '2.1.9' }));
    const old = await start(['--', 'vitest', 'run']).done;
    expect(ran(old.stdout).argv).toEqual(['run', `--maxWorkers=${announced(old.stderr)}`, '--minWorkers=1']);
    const outside = join(home, 'tools', 'vitest');
    mkdirSync(join(home, 'tools'));
    writeFileSync(outside, FAKE_RUNNER);
    chmodSync(outside, 0o755);
    const unknown = await start(['--', outside, 'run']).done;
    expect(ran(unknown.stdout).argv).toEqual(['run']);
    expect(unknown.stderr).toContain('cannot read the installed Vitest version');
    const jest = await start(['--', 'jest', '-w', '2']).done;
    expect(ran(jest.stdout).argv).toEqual(['-w', '2']);
    expect(jest.stderr).toContain('no worker count passed: the command already sets Jest workers');
  }, 60_000);

  test('concurrency.testWorkers fixes the count whatever concurrency.maxTests is, only where a count is passed, and 0 derives it', async () => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ concurrency: { testWorkers: 2 } }));
    const fixed = await start(['--', 'npx', 'jest'], { STIM_MAX_TESTS: '4' }).done;
    expect(fixed.code).toBe(0);
    expect(ran(fixed.stdout).argv).toEqual(['--maxWorkers=2']);
    expect(fixed.stderr).toMatch(/2 workers \(set by concurrency\.testWorkers\) through --maxWorkers=2/);
    const kept = await start(['--', 'jest', '-w', '3'], { STIM_MAX_TESTS: '4' }).done;
    expect(ran(kept.stdout).argv).toEqual(['-w', '3']);
    expect(kept.stderr).toMatch(
      /no worker count passed: the command already sets Jest workers.*\(concurrency\.testWorkers 2\)/,
    );
    const derived = await start(['--', 'npx', 'jest'], { STIM_TEST_WORKERS: '0' }).done;
    expect(derived.stderr).toMatch(/\d+ workers \(\d+ cores, 1 test slot, load [\d.]+\) through --maxWorkers=\d+/);
  }, 60_000);

  test('a test script that is not a plain runner command runs unchanged, with no worker variables', async () => {
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({ name: 'app', scripts: { test: 'node -e "console.log(process.env.VITEST_MAX_WORKERS ?? 0)"' } }),
    );
    const { code, stdout, stderr } = await start([]).done;
    expect(code).toBe(0);
    expect(stdout.trim().split('\n').at(-1)).toBe('0');
    expect(stderr).toContain('the test script is not a plain jest, vitest or node --test command');
  }, 60_000);

  test('runs an unrecognised command unchanged under the slot and says so', async () => {
    const { code, stdout, stderr } = await start([
      '--',
      process.execPath,
      '-e',
      'console.log(process.argv.length)',
      'x',
    ]).done;
    expect(code).toBe(0);
    expect(stdout.trim()).toBe('2');
    expect(stderr).toContain('no worker count passed: Stim recognises no direct');
  }, 60_000);

  test('a second run waits for the slot, then runs once the first exits', async () => {
    const hold = join(home, 'first');
    const first = start(['--', 'jest'], { FAKE_HOLD: hold });
    await vi.waitFor(() => expect(existsSync(`${hold}.started`)).toBe(true), { timeout: 20_000 });
    expect(liveSlots()).toHaveLength(1);
    const refused = await start(['--no-wait', '--', 'jest'], { STIM_TEST_RUN: '1' }).done;
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('STIM_AT_CAPACITY');
    const marker = ran(readFileSync(`${hold}.out`, 'utf8')).run ?? '';
    const nested = await start(['--no-wait', '--', 'jest'], { STIM_TEST_RUN: marker }).done;
    expect(nested.code).toBe(0);
    expect(nested.stderr).toContain('inside another stim test run');
    const second = start(['--', 'jest']);
    await vi.waitFor(() => expect(listTestWaiting()).toHaveLength(1), { timeout: 20_000 });
    writeFileSync(`${hold}.go`, '');
    expect((await first.done).code).toBe(0);
    const result = await second.done;
    expect(result.code).toBe(0);
    expect(ran(result.stdout).run).not.toBe(marker);
    const stale = await start(['--no-wait', '--', 'jest'], { STIM_TEST_RUN: marker }).done;
    expect(stale.stderr).not.toContain('inside another stim test run');
    expect(listTestWaiting()).toEqual([]);
    expect(liveSlots()).toEqual([]);
  }, 60_000);

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const runnerPid = (hold: string) => Number(readFileSync(`${hold}.started`, 'utf8'));

  function runStatusJson(cwd = app): { environments: Array<{ path: string; tests?: Array<Record<string, unknown>> }> } {
    const out = execFileSync(process.execPath, [cli, 'status', '--json'], {
      cwd,
      env: { ...process.env, STIM_HOME: home, STIM_DAEMON: 'off' },
      encoding: 'utf8',
    });
    return JSON.parse(out);
  }

  test.each([
    { signal: 'SIGTERM' as const, exit: 143 },
    { signal: 'SIGINT' as const, exit: 130 },
    { signal: 'SIGHUP' as const, exit: 129 },
  ])(
    '$signal to stim alone reaches the runner under the package manager and frees the slot',
    async ({ signal, exit }) => {
      const hold = join(home, 'held');
      const run = start([], { FAKE_HOLD: hold });
      await vi.waitFor(() => expect(existsSync(`${hold}.started`)).toBe(true), { timeout: 20_000 });
      const pid = runnerPid(hold);
      run.child.kill(signal);
      expect((await run.done).code).toBe(exit);
      expect(alive(pid)).toBe(false);
      expect(liveSlots()).toEqual([]);
      expect(readWorkspaceTests(readWorkspaceState(app))[0]).toMatchObject({
        kind: 'js',
        runner: 'jest',
        status: 'cancelled',
        finishedAt: expect.any(String),
        durationMs: expect.any(Number),
      });
    },
    60_000,
  );

  test('a killed stim leaves the slot held until the runner it started exits', async () => {
    const hold = join(home, 'orphan');
    const run = start(['--', 'jest'], { FAKE_HOLD: hold });
    await vi.waitFor(() => expect(existsSync(`${hold}.started`)).toBe(true), { timeout: 20_000 });
    const pid = runnerPid(hold);
    const activeOnDisk = readWorkspaceTestRecords(readWorkspaceState(app));
    expect(activeOnDisk).toHaveLength(1);
    expect(activeOnDisk[0]).toMatchObject({
      runner: 'jest',
      status: 'running',
      owner: { pid: run.child.pid },
    });
    const runningStatus = runStatusJson().environments.find((env) => env.path === app);
    expect(runningStatus?.tests?.[0]).toMatchObject({ runner: 'jest', status: 'running' });
    expect(runningStatus?.tests?.[0]).not.toHaveProperty('owner');
    const exited = new Promise((resolve) => run.child.once('exit', resolve));
    run.child.kill('SIGKILL');
    await exited;
    const degradedStatus = runStatusJson().environments.find((env) => env.path === app);
    expect(degradedStatus?.tests?.[0]).toMatchObject({
      runner: 'jest',
      status: 'cancelled',
      finishedAt: null,
      durationMs: null,
    });
    expect(degradedStatus?.tests?.[0]).not.toHaveProperty('owner');
    expect(alive(pid)).toBe(true);
    expect(liveSlots()).toHaveLength(1);
    writeFileSync(`${hold}.go`, '');
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 20_000 });
    expect(liveSlots()).toEqual([]);
    await run.done;
  }, 60_000);

  test.each([
    { worker: 'slow', why: 'keeps stopping after SIGTERM' },
    { worker: 'ignore', why: 'ignores SIGTERM' },
  ])(
    'the slot stays taken while a worker that $why outlives the runner',
    async ({ worker }) => {
      const hold = join(home, `worker-${worker}`);
      const run = start(['--', 'jest'], { FAKE_HOLD: hold, FAKE_WORKER: worker });
      await vi.waitFor(() => expect(existsSync(`${hold}.worker`)).toBe(true), { timeout: 20_000 });
      const workerPid = Number(readFileSync(`${hold}.worker`, 'utf8'));
      run.child.kill('SIGTERM');
      await vi.waitFor(() => expect(alive(runnerPid(hold))).toBe(false), { timeout: 20_000 });
      expect(alive(workerPid)).toBe(true);
      expect(tryAcquireTestSlot({ max: 1 })).toBeNull();
      writeFileSync(`${hold}.release`, '');
      await run.done;
      expect(alive(workerPid)).toBe(false);
      expect(liveSlots()).toEqual([]);
    },
    60_000,
  );

  test('a cancelled run exits with the signal code even when its runner exits 0', async () => {
    const hold = join(home, 'trap');
    const run = start(['--', 'jest'], { FAKE_HOLD: hold, FAKE_TERM_EXIT_0: '1' });
    await vi.waitFor(() => expect(existsSync(`${hold}.started`)).toBe(true), { timeout: 20_000 });
    run.child.kill('SIGTERM');
    expect((await run.done).code).toBe(143);
    expect(liveSlots()).toEqual([]);
  }, 60_000);

  test('a second interrupt kills the whole group before stim exits', async () => {
    const hold = join(home, 'twice');
    const run = start(['--', 'jest'], { FAKE_HOLD: hold, FAKE_WORKER: 'ignore' });
    await vi.waitFor(() => expect(existsSync(`${hold}.worker`)).toBe(true), { timeout: 20_000 });
    const workerPid = Number(readFileSync(`${hold}.worker`, 'utf8'));
    run.child.kill('SIGTERM');
    await vi.waitFor(() => expect(alive(runnerPid(hold))).toBe(false), { timeout: 20_000 });
    run.child.kill('SIGTERM');
    expect((await run.done).code).toBe(143);
    await vi.waitFor(() => expect(alive(workerPid)).toBe(false), { timeout: 20_000 });
    expect(liveSlots()).toEqual([]);
  }, 60_000);

  test('a leader that ignores SIGTERM gets SIGKILL after the grace period', async () => {
    const hold = join(home, 'stubborn');
    const run = start(['--', 'jest'], { FAKE_HOLD: hold, FAKE_IGNORE_TERM: '1' });
    await vi.waitFor(() => expect(existsSync(`${hold}.started`)).toBe(true), { timeout: 20_000 });
    run.child.kill('SIGTERM');
    expect((await run.done).code).toBe(143);
    expect(alive(runnerPid(hold))).toBe(false);
    expect(liveSlots()).toEqual([]);
  }, 120_000);

  test("the outer run stops a nested run's worker left in its group, then frees the slot", async () => {
    const hold = join(home, 'outer');
    const run = start(['--', 'jest'], { FAKE_HOLD: hold, FAKE_NESTED: cli, STIM_HOME: home });
    await vi.waitFor(() => expect(existsSync(`${hold}-inner.worker`)).toBe(true), { timeout: 30_000 });
    const workerPid = Number(readFileSync(`${hold}-inner.worker`, 'utf8'));
    const { code, stderr } = await run.done;
    expect(code).toBe(0);
    expect(stderr).toContain('stopped the processes the test command left running in its process group');
    expect(alive(workerPid)).toBe(false);
    expect(liveSlots()).toEqual([]);
  }, 180_000);

  test('a process the command left in its group is stopped after the grace period and the slot is freed', async () => {
    const pidFile = join(home, 'leftover');
    const { code, stderr } = await start(['--', 'sh', '-c', `sleep 600 & echo $! > ${JSON.stringify(pidFile)}; exit 0`])
      .done;
    expect(code).toBe(0);
    expect(stderr).toContain('stopped the processes the test command left running in its process group');
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    expect(liveSlots()).toEqual([]);
  }, 180_000);

  test('a bare operand before -- is refused with the -- form as the remedy', async () => {
    const { code, stdout, stderr } = await start(['echo', 'hi']).done;
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('STIM_BAD_ARG: echo is not a test kind');
    expect(stderr).toContain('stim test -- echo hi');
    expect(liveSlots()).toEqual([]);
  }, 60_000);

  test('stim test js runs the test script with the arguments after -- behind the worker count', async () => {
    const { code, stdout, stderr } = await start(['js', '--', 'src/a.test.ts']).done;
    expect(code).toBe(0);
    expect(ran(stdout).argv).toEqual(['--ci', `--maxWorkers=${announced(stderr)}`, 'src/a.test.ts']);
  }, 60_000);

  test('discovers the nearest Cargo package from a subdirectory and runs it with the slot worker count', async () => {
    fakeCargo();
    rmSync(join(app, 'package.json'));
    writeFileSync(join(app, 'Cargo.toml'), '[workspace]\nmembers = ["crate"]\n');
    const crate = join(app, 'crate');
    const src = join(crate, 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(crate, 'Cargo.toml'), '[package]\nname = "fixture"\nversion = "0.1.0"\n');
    const listed = await start(['--list', '--json'], {}, src).done;
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toMatchObject({
      kinds: [{ kind: 'rust', command: ['cargo', 'test'], cwd: crate, runner: 'cargo', runnable: true }],
      skipped: [],
    });
    expect(loadConfig()?.projects?.[app]).toBeUndefined();
    const { code, stdout } = await start(['rust', '--', '--lib', '--', '--nocapture'], { STIM_TEST_WORKERS: '2' }, src)
      .done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      cwd: crate,
      argv: ['test', '--lib', '--', '--nocapture'],
      jobs: '2',
      threads: '2',
    });
    expect(loadConfig()?.projects?.[app]).toBeDefined();
    expect(readWorkspaceTests(readWorkspaceState(app))).toEqual([
      expect.objectContaining({
        kind: 'rust',
        runner: 'cargo',
        command: 'cargo test',
        status: 'passed',
        placement: 'local',
        machine: null,
        exitCode: 0,
      }),
    ]);
    const statusEnv = runStatusJson(src).environments.find((env) => env.path === app);
    expect(statusEnv?.tests).toEqual([
      expect.objectContaining({
        kind: 'rust',
        runner: 'cargo',
        command: 'cargo test',
        status: 'passed',
        exitCode: 0,
      }),
    ]);
  }, 60_000);

  test('plain stim test runs Rust after JS, even if JS fails, and returns the first failure', async () => {
    fakeCargo();
    writeFileSync(join(app, 'Cargo.toml'), '[workspace]\n');
    const { code, stdout, stderr } = await start([], { FAKE_EXIT: '3', STIM_TEST_WORKERS: '2' }).done;
    expect(code).toBe(3);
    expect(
      stdout
        .trim()
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line).argv),
    ).toEqual([['--ci', '--maxWorkers=2'], ['test']]);
    expect(stderr).toContain('js: failed (exit 3)');
    expect(stderr).toContain('rust: passed');
  }, 60_000);

  test('plain stim test skips Rust when the test script already invokes Cargo, but naming Rust still runs it', async () => {
    fakeCargo();
    writeFileSync(join(app, 'Cargo.toml'), '[workspace]\n');
    writeFileSync(join(app, 'package.json'), JSON.stringify({ scripts: { test: 'cargo test --workspace' } }));
    const plain = await start([]).done;
    expect(plain.code).toBe(0);
    expect(plain.stderr).toContain('rust: skipped, the test script runs cargo');
    expect(JSON.parse(plain.stdout.trim().split('\n').at(-1) ?? '').argv).toEqual(['test', '--workspace']);
    const explicit = await start(['rust'], { STIM_TEST_WORKERS: '2' }).done;
    expect(explicit.code).toBe(0);
    expect(JSON.parse(explicit.stdout)).toMatchObject({ argv: ['test'], jobs: '2', threads: '2' });

    writeFileSync(join(app, 'package.json'), JSON.stringify({ scripts: { test: 'true && cargo test' } }));
    const failedCargo = await start([], { CARGO_EXIT: '101', STIM_TEST_WORKERS: '2' }).done;
    expect(failedCargo.code).toBe(101);
    expect(failedCargo.stderr).toContain('rust: skipped, the test script runs cargo');
    const cargoRuns = failedCargo.stdout
      .trim()
      .split('\n')
      .filter((line) => line.startsWith('{'));
    expect(cargoRuns).toHaveLength(1);
    expect(JSON.parse(cargoRuns[0] ?? '').argv).toEqual(['test']);
  }, 60_000);

  test('Cargo gets the compiler cache independently of the worker-count planner', async () => {
    fakeCargo();
    const sccache = join(bin, 'sccache');
    writeFileSync(sccache, '#!/bin/sh\n[ "$1" = "--start-server" ]\n', { mode: 0o755 });
    const { code, stdout } = await start(['--remote', 'local', '--', 'cargo', 'test', '-j1'], {
      RUSTC_WRAPPER: undefined,
    }).done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      argv: ['test', '-j1'],
      wrapper: sccache,
      cache: join(home, 'cache', 'sccache.noindex'),
    });
    const overridden = await start(['--remote', 'local', '--', 'cargo', 'test', '--config', 'build.rustc-wrapper=""'], {
      RUSTC_WRAPPER: undefined,
    }).done;
    expect(overridden.code).toBe(0);
    expect(JSON.parse(overridden.stdout)).not.toHaveProperty('wrapper');
  }, 60_000);

  test('detects cargo nextest run when .config/nextest.toml exists and cargo-nextest is on PATH', async () => {
    fakeCargo();
    writeFileSync(join(bin, 'cargo-nextest'), '#!/usr/bin/env node\n', { mode: 0o755 });
    rmSync(join(app, 'package.json'));
    writeFileSync(join(app, 'Cargo.toml'), '[workspace]\n');
    mkdirSync(join(app, '.config'), { recursive: true });
    writeFileSync(join(app, '.config', 'nextest.toml'), '[profile.default]\n');
    const listed = await start(['--list', '--json']).done;
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toMatchObject({
      kinds: [{ kind: 'rust', command: ['cargo', 'nextest', 'run'], cwd: app, runner: 'cargo', runnable: true }],
    });
    const { code, stdout } = await start(['rust', '--', '--no-fail-fast'], { STIM_TEST_WORKERS: '2' }).done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      cwd: app,
      argv: ['nextest', 'run', '--no-fail-fast', '--test-threads', '2'],
      jobs: '2',
    });
    expect(readWorkspaceTests(readWorkspaceState(app))).toEqual([
      expect.objectContaining({
        kind: 'rust',
        runner: 'nextest',
        command: 'cargo nextest run',
        status: 'passed',
        exitCode: 0,
      }),
    ]);
  }, 60_000);

  test('skips missing Cargo on a plain default-placement run and refuses when rust is named explicitly', async () => {
    writeFileSync(join(app, 'Cargo.toml'), '[workspace]\n');
    const pathWithoutCargo = [
      bin,
      ...(process.env.PATH ?? '').split(delimiter).filter((dir) => !existsSync(join(dir, 'cargo'))),
    ]
      .filter(Boolean)
      .join(delimiter);
    const plain = await start([], { PATH: pathWithoutCargo, STIM_TEST_WORKERS: '2' }).done;
    expect(plain.code).toBe(0);
    expect(ran(plain.stdout).argv).toEqual(['--ci', '--maxWorkers=2']);
    expect(plain.stderr).toContain('rust: skipped, cargo not on PATH');
    expect(plain.stderr).toContain('rust: skipped (cargo not on PATH)');

    const explicit = await start(['rust'], { PATH: pathWithoutCargo }).done;
    expect(explicit.code).toBe(1);
    expect(explicit.stderr).toContain('STIM_BAD_ARG: Cannot run the rust test kind on this host: cargo not on PATH.');

    rmSync(join(app, 'package.json'));
    const rustOnly = await start([], { PATH: pathWithoutCargo }).done;
    expect(rustOnly.code).toBe(1);
    expect(rustOnly.stderr).toContain('STIM_BAD_ARG: Cannot run the rust test kind on this host: cargo not on PATH.');
  }, 60_000);

  test('continues running detected kinds when another named kind is missing from the project', async () => {
    fakeCargo();
    rmSync(join(app, 'package.json'));
    writeFileSync(join(app, 'Cargo.toml'), '[workspace]\n');

    for (const args of [
      ['js', 'rust'],
      ['rust', 'js'],
    ]) {
      const { code, stdout, stderr } = await start(args, { STIM_TEST_WORKERS: '2' }).done;
      expect(code).toBe(1);
      expect(JSON.parse(stdout.trim())).toMatchObject({ argv: ['test'], jobs: '2', threads: '2' });
      expect(stderr).toContain('STIM_BAD_ARG: No js test kind found');
      expect(stderr).toContain('js: failed (not found)');
      expect(stderr).toContain('rust: passed');
    }
  }, 60_000);

  test.each([
    { args: ['android'], message: 'Stim cannot run the android test kind yet' },
    { args: ['e2e'], message: 'Stim cannot run the e2e-ios, e2e-android test kinds yet' },
    { args: ['js', 'rust', '--', 'x'], message: 'Arguments after -- go to one kind' },
    { args: ['--json'], message: '--json applies only to --list' },
    { args: ['--list', 'js'], message: 'stim test --list takes no kind or command' },
  ])(
    'stim test $args is refused before it takes a slot',
    async ({ args, message }) => {
      const { code, stdout, stderr } = await start(args).done;
      expect(code).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain(`STIM_BAD_ARG: ${message}`);
      expect(liveSlots()).toEqual([]);
    },
    60_000,
  );

  test('macos builds the tests under a build slot, then runs swift test with the given flags, and test.macos.command replaces both', async () => {
    const calls = join(home, 'swift-calls');
    writeFileSync(
      join(bin, 'swift'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cwd: process.cwd(), argv: args }) + '\\n');
const hold = process.env.SWIFT_BUILD_HOLD;
if (args[0] === 'build' && hold) {
  fs.writeFileSync(hold + '.started', '');
  while (!fs.existsSync(hold + '.release')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
if (args[0] === 'build') process.exit(Number(process.env.SWIFT_BUILD_EXIT ?? 0));
const rebuilds = !args.includes('--skip-build');
process.exit(process.env.SWIFT_WARNING && rebuilds && args.includes('-warnings-as-errors') ? 1 : 0);
`,
      { mode: 0o755 },
    );
    const swiftCalls = () => {
      const lines = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
      rmSync(calls, { force: true });
      return lines.map((line) => JSON.parse(line));
    };
    const pkg = join(app, 'apple');
    mkdirSync(join(pkg, 'Tests', 'KitTests'), { recursive: true });
    writeFileSync(join(pkg, 'Package.swift'), 'let package = Package(targets: [.testTarget(name: "KitTests")])\n');
    writeFileSync(join(pkg, 'Tests', 'KitTests', 'KitTests.swift'), 'import XCTest\n');

    const fromRoot = await start(['--list', '--json']).done;
    expect(JSON.parse(fromRoot.stdout).kinds.map((each: { kind: string }) => each.kind)).toEqual(['js']);
    const listed = await start(['--list', '--json'], {}, pkg).done;
    expect(JSON.parse(listed.stdout).kinds).toContainEqual(
      expect.objectContaining({
        kind: 'macos',
        command: ['swift', 'test'],
        build: ['swift', 'build', '--build-tests'],
        cwd: pkg,
        needs: ['build-slot', 'test-slot'],
        runnable: true,
      }),
    );

    const hold = join(home, 'swift-build');
    const running = start(
      ['macos', '--', '--filter', 'KitTests'],
      { STIM_TEST_WORKERS: '2', SWIFT_BUILD_HOLD: hold },
      pkg,
    );
    await vi.waitFor(() => expect(existsSync(`${hold}.started`)).toBe(true), { timeout: 20_000 });
    expect(listBuildSlots().filter((slot) => slot.alive)).toHaveLength(1);
    expect(liveSlots()).toEqual([]);
    writeFileSync(`${hold}.release`, '');
    const run = await running.done;
    expect(run.code).toBe(0);
    expect(swiftCalls()).toEqual([
      { cwd: pkg, argv: ['build', '--build-tests', '--jobs', '2'] },
      { cwd: pkg, argv: ['test', '--jobs', '2', '--parallel', '--num-workers', '2', '--filter', 'KitTests'] },
    ]);

    const failed = await start(['macos'], { SWIFT_BUILD_EXIT: '3' }, pkg).done;
    expect(failed.code).toBe(3);
    expect(swiftCalls()).toEqual([expect.objectContaining({ argv: expect.arrayContaining(['build']) })]);
    expect(liveSlots()).toEqual([]);

    const warned = await start(['macos', '--', '-Xswiftc', '-warnings-as-errors'], { SWIFT_WARNING: '1' }, pkg).done;
    expect(warned.code).toBe(1);
    expect(swiftCalls().map((call) => call.argv[0])).toEqual(['build', 'test']);

    writeFileSync(join(pkg, '.stim.json'), JSON.stringify({ test: { macos: { command: [] } } }));
    const empty = await start(['--list', '--json'], {}, pkg).done;
    expect(JSON.parse(empty.stdout).kinds).toContainEqual(
      expect.objectContaining({ kind: 'macos', origin: 'detected' }),
    );

    const command = ['swift', 'test', '-Xswiftc', '-warnings-as-errors', '--no-parallel'];
    writeFileSync(join(pkg, '.stim.json'), JSON.stringify({ test: { macos: { command } } }));
    const pinned = await start(['macos'], { STIM_TEST_WORKERS: '2' }, pkg).done;
    expect(pinned.code).toBe(0);
    expect(swiftCalls()).toEqual([
      { cwd: pkg, argv: ['test', '--jobs', '2', '-Xswiftc', '-warnings-as-errors', '--no-parallel'] },
    ]);
  }, 60_000);

  test('--list --json prints the detected kinds and runs nothing', async () => {
    writeFileSync(join(app, 'package.json'), JSON.stringify({ scripts: { test: 'jest && detox test' } }));
    const { code, stdout } = await start(['--list', '--json']).done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      kinds: [
        {
          kind: 'js',
          origin: 'detected',
          command: ['npm', 'run', 'test'],
          cwd: app,
          script: 'jest && detox test',
          runner: null,
          build: null,
          needs: ['test-slot'],
          runnable: true,
          missing: null,
          scriptRuns: ['e2e-ios', 'e2e-android'],
        },
      ],
      skipped: [],
    });
    rmSync(join(app, 'package.json'));
    const none = await start(['--list', '--json']).done;
    expect(JSON.parse(none.stdout)).toEqual({ kinds: [], skipped: [] });
  }, 60_000);

  test('node --test gets its concurrency before the test files', async () => {
    writeFileSync(
      join(app, 'a.test.mjs'),
      "import test from 'node:test'; test('a', () => console.log('execArgv', JSON.stringify(process.execArgv)));",
    );
    const { code, stdout, stderr } = await start(['--', process.execPath, '--test', 'a.test.mjs']).done;
    expect(code).toBe(0);
    expect(stdout).toContain(`--test-concurrency=${/test\s+(\d+) workers \(/.exec(stderr)?.[1]}`);
  }, 60_000);

  test('the plain form runs the test script from its package directory when started in a subdirectory', async () => {
    const pnpm = join(bin, 'pnpm');
    writeFileSync(
      pnpm,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }));\n',
    );
    chmodSync(pnpm, 0o755);
    rmSync(join(app, 'package-lock.json'));
    writeFileSync(join(app, 'pnpm-lock.yaml'), '');
    mkdirSync(join(app, 'src'));
    const { code, stdout, stderr } = await start([], {}, join(app, 'src')).done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toEqual({
      cwd: app,
      argv: ['run', 'test', `--maxWorkers=${announced(stderr)}`],
    });
  }, 60_000);

  test('a signal to a nested stim alone stops its runner and leaves the outer run going', async () => {
    const hold = join(home, 'nest');
    const run = start(['--', 'jest'], { FAKE_HOLD: hold, FAKE_NESTED_HOLD: cli });
    await vi.waitFor(() => expect(existsSync(`${hold}-inner.started`)).toBe(true), { timeout: 30_000 });
    const innerRunner = runnerPid(`${hold}-inner`);
    process.kill(Number(readFileSync(`${hold}.inner-stim`, 'utf8')), 'SIGTERM');
    await vi.waitFor(() => expect(existsSync(`${hold}.inner-exit`)).toBe(true), { timeout: 30_000 });
    expect(readFileSync(`${hold}.inner-exit`, 'utf8')).toBe('143');
    expect(alive(innerRunner)).toBe(false);
    expect(alive(runnerPid(hold))).toBe(true);
    expect(liveSlots()).toHaveLength(1);
    writeFileSync(`${hold}.go`, '');
    expect((await run.done).code).toBe(0);
    expect(liveSlots()).toEqual([]);
  }, 120_000);

  test('stim test -- npm test is the script form and gets the count too', async () => {
    const { code, stdout, stderr } = await start(['--', 'npm', 'test']).done;
    expect(code).toBe(0);
    expect(ran(stdout).argv).toEqual(['--ci', `--maxWorkers=${announced(stderr)}`]);
  }, 60_000);

  test.each([
    {
      identity: 'different' as const,
      stopped: false,
      why: 'signals nothing when the leader pid names another process',
    },
    { identity: null, stopped: true, why: 'stops the group while the leader is still the recorded process' },
  ])(
    'leftover cleanup $why',
    async ({ identity, stopped }) => {
      const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      const pid = child.pid ?? 0;
      onTestFinished(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {}
      });
      const captured = captureProcessIdentity(pid);
      expect(captured.ok).toBe(true);
      if (identity) vi.mocked(inspectProcessIdentity).mockReturnValue(identity);
      onTestFinished(() => vi.mocked(inspectProcessIdentity).mockRestore());
      const record = { pid, processToken: captured.ok ? captured.token : null };
      expect(await stopGroupLeftovers(record, 5_000)).toBe(stopped);
      expect(alive(pid)).toBe(!stopped);
    },
    60_000,
  );

  test('a cancel signal reaches no group while the leader pid names another process, even before the leader is reaped', async () => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const pid = child.pid ?? 0;
    onTestFinished(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
    });
    const captured = captureProcessIdentity(pid);
    vi.mocked(inspectProcessIdentity).mockReturnValue('different');
    onTestFinished(() => vi.mocked(inspectProcessIdentity).mockRestore());
    expect(signalLedGroup({ pid, processToken: captured.ok ? captured.token : null }, 'SIGKILL', true)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alive(pid)).toBe(true);
  }, 60_000);

  test('leftovers of a leader that exited before its identity was captured are still stopped', async () => {
    const child = spawn('sh', ['-c', 'sleep 600 >/dev/null & echo $!'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pid = child.pid ?? 0;
    onTestFinished(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
    });
    let out = '';
    child.stdout?.on('data', (chunk) => (out += chunk));
    await new Promise((resolve) => child.once('close', resolve));
    const captured = captureProcessIdentity(pid);
    expect(captured.ok).toBe(false);
    const sleeper = Number(out.trim());
    expect(sleeper).toBeGreaterThan(1);
    expect(alive(sleeper)).toBe(true);
    expect(await stopGroupLeftovers({ pid, processToken: null }, 5_000)).toBe(true);
    expect(alive(sleeper)).toBe(false);
  }, 60_000);

  test('offload TestRuns cancellation kills a POSIX descendant that ignores SIGTERM after the worker exits on SIGTERM', async () => {
    const pidFile = join(home, 'posix-descendant.pid');
    const fakeWorker = join(home, 'posix-sigterm-worker.cjs');
    writeFileSync(
      fakeWorker,
      [
        `const { spawn } = require('node:child_process');`,
        `const { writeFileSync } = require('node:fs');`,
        `process.stdin.resume();`,
        `process.stdin.on('end', () => {`,
        `  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });`,
        `  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        `  process.on('SIGTERM', () => process.exit(0));`,
        `  setInterval(() => {}, 1000);`,
        `});`,
      ].join('\n'),
    );
    const workerRoot = join(home, 'worker-root-posix-cancel');
    mkdirSync(workerRoot, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { workerRoot, maxLoadPerCore: 1000 } }));
    let onExit: ((event: TestExitEvent) => void) | null = null;
    const nextExit = () =>
      new Promise<TestExitEvent>((resolve) => {
        onExit = resolve;
      });
    const host = new BuildHost({ worker: '', env: process.env, limits: { minFreeBytes: 0, killGraceMs: 250 } });
    const session = host.session('laptop', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
    session.sync({ repo: 'app', files: [], done: true });
    const runs = new TestRuns({
      host,
      session,
      client: 'laptop',
      worker: [fakeWorker],
      send: (event) => {
        if (event.event === 'test.exit') {
          onExit?.(event);
          onExit = null;
        }
      },
    });
    const exitDone = nextExit();
    const started = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in started).toBe(true);
    if (!('result' in started)) return;
    const waitUntil = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 25));
    expect(existsSync(pidFile)).toBe(true);
    const descPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(descPid).toBeGreaterThan(1);
    onTestFinished(() => {
      try {
        process.kill(descPid, 'SIGKILL');
      } catch {}
    });
    expect(alive(descPid)).toBe(true);

    expect('result' in runs.cancel({ job: started.result.job })).toBe(true);
    const cancelledExit = await exitDone;
    expect(cancelledExit.error?.code).toBe('cancelled');
    expect(alive(descPid)).toBe(false);
    expect(listTestSlots()).toEqual([]);

    const retryDone = nextExit();
    const retry = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in retry).toBe(true);
    if ('result' in retry) runs.cancel({ job: retry.result.job });
    await retryDone;
    expect(listTestSlots()).toEqual([]);
  }, 60_000);
});

describe.skipIf(process.platform !== 'win32')('stim test on Windows', () => {
  const pidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test('drains a detached background descendant before releasing the test slot', async () => {
    const pidFile = join(home, 'background.pid');
    const launcher = join(app, 'launcher.cjs');
    writeFileSync(
      launcher,
      [
        `const { spawn } = require('node:child_process');`,
        `const { writeFileSync } = require('node:fs');`,
        `const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));`,
        `bg.unref();`,
        `process.exit(0);`,
      ].join('\n'),
    );
    const run = start(['--', process.execPath, launcher]);
    const done = await run.done;
    expect(done.code).toBe(0);
    const bgPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(bgPid).toBeGreaterThan(1);
    expect(pidAlive(bgPid)).toBe(false);
    expect(listTestSlots()).toEqual([]);
  }, 60_000);

  test('offload TestRuns drains a detached background descendant before releasing slot and repo claims', async () => {
    const pidFile = join(home, 'offload-bg.pid');
    const fakeWorker = join(home, 'fake-worker.cjs');
    writeFileSync(
      fakeWorker,
      [
        `const { spawn } = require('node:child_process');`,
        `const { writeFileSync } = require('node:fs');`,
        `process.stdin.resume();`,
        `process.stdin.on('end', () => {`,
        `  const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });`,
        `  writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));`,
        `  bg.unref();`,
        `  process.stdout.write(JSON.stringify({ type: 'result', ok: true, code: 0, signal: null }) + '\\n');`,
        `  process.exit(0);`,
        `});`,
      ].join('\n'),
    );
    const workerRoot = join(home, 'worker-root');
    mkdirSync(workerRoot, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { workerRoot, maxLoadPerCore: 1000 } }));
    const exits: TestExitEvent[] = [];
    let onExit: ((event: TestExitEvent) => void) | null = null;
    const nextExit = () =>
      new Promise<TestExitEvent>((resolve) => {
        onExit = resolve;
      });
    const host = new BuildHost({ worker: '', env: process.env, limits: { minFreeBytes: 0 } });
    const session = host.session('laptop', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
    session.sync({ repo: 'app', files: [], done: true });
    const runs = new TestRuns({
      host,
      session,
      client: 'laptop',
      worker: [fakeWorker],
      send: (event) => {
        if (event.event === 'test.exit') {
          exits.push(event);
          onExit?.(event);
          onExit = null;
        }
      },
    });
    const firstDone = nextExit();
    const started = await runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in started).toBe(true);
    expect(await firstDone).toMatchObject({ event: 'test.exit', code: 0, started: true });
    const bgPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(bgPid).toBeGreaterThan(1);
    expect(pidAlive(bgPid)).toBe(false);
    expect(listTestSlots()).toEqual([]);
    const secondDone = nextExit();
    const second = await runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in second).toBe(true);
    expect(await secondDone).toMatchObject({ event: 'test.exit', code: 0, started: true });
    expect(exits).toHaveLength(2);
    expect(listTestSlots()).toEqual([]);
  }, 60_000);

  test('offload TestRuns cancellation drains a detached background descendant and releases slot and repo claims', async () => {
    const pidFile = join(home, 'cancel-bg.pid');
    const fakeWorker = join(home, 'cancel-worker.cjs');
    writeFileSync(
      fakeWorker,
      [
        `const { spawn } = require('node:child_process');`,
        `const { writeFileSync } = require('node:fs');`,
        `process.stdin.resume();`,
        `process.stdin.on('end', () => {`,
        `  const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });`,
        `  writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));`,
        `  bg.unref();`,
        `  setInterval(() => {}, 1000);`,
        `});`,
      ].join('\n'),
    );
    const workerRoot = join(home, 'worker-root-cancel');
    mkdirSync(workerRoot, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { workerRoot, maxLoadPerCore: 1000 } }));
    let onExit: ((event: TestExitEvent) => void) | null = null;
    const nextExit = () =>
      new Promise<TestExitEvent>((resolve) => {
        onExit = resolve;
      });
    const host = new BuildHost({ worker: '', env: process.env, limits: { minFreeBytes: 0 } });
    const session = host.session('laptop', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
    session.sync({ repo: 'app', files: [], done: true });
    const runs = new TestRuns({
      host,
      session,
      client: 'laptop',
      worker: [fakeWorker],
      send: (event) => {
        if (event.event === 'test.exit') {
          onExit?.(event);
          onExit = null;
        }
      },
    });
    const exitDone = nextExit();
    const started = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in started).toBe(true);
    if (!('result' in started)) return;
    const waitUntil = Date.now() + 20_000;
    while (!existsSync(pidFile) && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(pidFile)).toBe(true);
    const bgPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(bgPid).toBeGreaterThan(1);
    expect(pidAlive(bgPid)).toBe(true);

    expect('result' in runs.cancel({ job: started.result.job })).toBe(true);
    const cancelledExit = await exitDone;
    expect(cancelledExit.error?.code).toBe('cancelled');
    expect(pidAlive(bgPid)).toBe(false);
    expect(listTestSlots()).toEqual([]);

    const followUpDone = nextExit();
    const followUp = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in followUp).toBe(true);
    if ('result' in followUp) runs.cancel({ job: followUp.result.job });
    await followUpDone;
    expect(listTestSlots()).toEqual([]);
  }, 60_000);

  test('windows-report.ps1 leaves StartedPath absent on pre-launch failure and offload releases claims after worker failure', async () => {
    const helper = fileURLToPath(new URL('../../helper/windows-report.ps1', import.meta.url));
    const entry = fileURLToPath(new URL('../../dist/windows-report.mjs', import.meta.url));
    const markerDir = mkdtempSync(join(home, 'prelaunch-'));
    const startedPath = join(markerDir, 'started');
    const drainedPath = join(markerDir, 'drained');
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
    let failed = false;
    try {
      execFileSync(
        join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          helper,
          '-NodePath',
          join(markerDir, 'missing-node.exe'),
          '-EntryPath',
          entry,
          '-StartedPath',
          startedPath,
          '-DrainedPath',
          drainedPath,
        ],
        { stdio: 'ignore', windowsHide: true },
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(existsSync(startedPath)).toBe(false);
    expect(existsSync(drainedPath)).toBe(false);

    const workerRoot = join(home, 'worker-root-fail');
    mkdirSync(workerRoot, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { workerRoot, maxLoadPerCore: 1000 } }));
    let onExit: ((event: TestExitEvent) => void) | null = null;
    const nextExit = () =>
      new Promise<TestExitEvent>((resolve) => {
        onExit = resolve;
      });
    const host = new BuildHost({ worker: '', env: process.env, limits: { minFreeBytes: 0 } });
    const session = host.session('laptop', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
    session.sync({ repo: 'app', files: [], done: true });
    const runs = new TestRuns({
      host,
      session,
      client: 'laptop',
      worker: [join(home, 'does-not-exist-worker.cjs')],
      send: (event) => {
        if (event.event === 'test.exit') {
          onExit?.(event);
          onExit = null;
        }
      },
    });
    const firstDone = nextExit();
    const started = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in started).toBe(true);
    const exit = await firstDone;
    expect(exit.error?.code).toBe('worker-exited');
    expect(listTestSlots()).toEqual([]);

    const retryDone = nextExit();
    const retry = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in retry).toBe(true);
    await retryDone;
    expect(listTestSlots()).toEqual([]);
  }, 60_000);

  test('offload TestRuns SIGKILL escalation drains detached descendants and releases claims while the server lives', async () => {
    const pidFile = join(home, 'escalate-bg.pid');
    const fakeWorker = join(home, 'escalate-worker.cjs');
    writeFileSync(
      fakeWorker,
      [
        `const { spawn } = require('node:child_process');`,
        `const { writeFileSync } = require('node:fs');`,
        `process.stdin.resume();`,
        `process.stdin.on('end', () => {`,
        `  const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });`,
        `  writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));`,
        `  bg.unref();`,
        `  setInterval(() => {}, 1000);`,
        `});`,
      ].join('\n'),
    );
    const workerRoot = join(home, 'worker-root-escalate');
    mkdirSync(workerRoot, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { workerRoot, maxLoadPerCore: 1000 } }));
    let onExit: ((event: TestExitEvent) => void) | null = null;
    const nextExit = () =>
      new Promise<TestExitEvent>((resolve) => {
        onExit = resolve;
      });
    // Tiny killGraceMs forces handle-bound SIGKILL escalation against the PowerShell helper before
    // its 50ms cancel poll and drain loop can write DrainedPath.
    const host = new BuildHost({ worker: '', env: process.env, limits: { minFreeBytes: 0, killGraceMs: 10 } });
    const session = host.session('laptop', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
    session.sync({ repo: 'app', files: [], done: true });
    const runs = new TestRuns({
      host,
      session,
      client: 'laptop',
      worker: [fakeWorker],
      send: (event) => {
        if (event.event === 'test.exit') {
          onExit?.(event);
          onExit = null;
        }
      },
    });
    const exitDone = nextExit();
    const started = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in started).toBe(true);
    if (!('result' in started)) return;
    const waitUntil = Date.now() + 20_000;
    while (!existsSync(pidFile) && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(pidFile)).toBe(true);
    const bgPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(bgPid).toBeGreaterThan(1);
    expect(pidAlive(bgPid)).toBe(true);

    expect('result' in runs.cancel({ job: started.result.job })).toBe(true);
    const cancelledExit = await exitDone;
    expect(cancelledExit.error?.code).toBe('cancelled');
    expect(pidAlive(bgPid)).toBe(false);
    expect(listTestSlots()).toEqual([]);

    const followUpDone = nextExit();
    const followUp = runs.start({
      repo: 'app',
      dir: '',
      argv: ['node', '-v'],
      script: null,
      manager: 'npm',
      extra: [],
    });
    expect('result' in followUp).toBe(true);
    if ('result' in followUp) runs.cancel({ job: followUp.result.job });
    await followUpDone;
    expect(listTestSlots()).toEqual([]);
  }, 60_000);
});
