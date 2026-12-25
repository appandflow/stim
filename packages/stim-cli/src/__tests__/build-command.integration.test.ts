import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { machineCapacity } from '@stim-cli/core/state';
import { acquireBuildSlot, listBuildSlots, releaseBuildSlot } from '../engine/build-slots.ts';
import { allowsBuildSccache } from '../engine/test-run.ts';
import { upsertProject } from '../workspace/config.ts';
import { updateWorkspaceState } from '../workspace/workspace-state.ts';
import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import { liveWaiters } from '../engine/wait-queue.ts';

const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));

let home: string;
let app: string;
let bin: string;

/** A build that prints its environment, then runs until `<hold>.go` exists, with a child in its process group. */
const BUILD = `#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { CARGO_BUILD_JOBS: jobs, HOLD: hold, NESTED: nested, BUILD_EXIT: exit } = process.env;
console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), jobs }));
if (nested) {
  const inner = spawnSync(process.execPath, [nested, 'build', '--no-wait', '--', process.argv[1]], { env: { ...process.env, NESTED: '' }, stdio: 'inherit' });
  process.exit(inner.status ?? 1);
}
if (hold) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(hold + '.child', String(child.pid));
  setInterval(() => existsSync(hold + '.go') && (child.kill(), process.exit(0)), 20);
} else process.exit(Number(exit ?? 0));
`;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-build-command-')));
  app = join(home, 'app');
  bin = join(home, 'bin');
  mkdirSync(join(app, 'crates', 'core'), { recursive: true });
  mkdirSync(bin);
  for (const name of ['cargo', 'make-app']) writeFileSync(join(bin, name), BUILD, { mode: 0o755 });
  writeFileSync(join(app, 'Cargo.toml'), '[workspace]\n');
  vi.stubEnv('STIM_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function start(args: string[], env: NodeJS.ProcessEnv = {}, cwd = app) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.STIM_BUILD_RUN;
  delete childEnv.CARGO_BUILD_JOBS;
  Object.assign(childEnv, {
    STIM_HOME: home,
    STIM_DAEMON: 'off',
    STIM_MAX_BUILDS: '1',
    RUSTC_WRAPPER: '',
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    ...env,
  });
  const child = spawn(process.execPath, [cli, 'build', ...args], { cwd, env: childEnv });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once('close', (code) => resolve({ code, stdout, stderr })),
  );
  return { child, done };
}

const held = () => listBuildSlots().filter((slot) => slot.alive || slot.unresolved);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === 'win32')('stim build', () => {
  test('runs a command with a job count and returns its exit status, and keeps a count the caller set, also over a service of the workspace', async () => {
    const failed = await start(['--', 'make-app', '--release'], { BUILD_EXIT: '3' }).done;
    expect(failed.code).toBe(3);
    expect(JSON.parse(failed.stdout)).toEqual({
      cwd: app,
      argv: ['--release'],
      jobs: expect.stringMatching(/^[1-9]\d*$/),
    });
    expect(held()).toEqual([]);

    upsertProject(app, {});
    ensureWorkspaceStorage(app);
    const db = { kind: 'commands', cwd: app, env: { CARGO_BUILD_JOBS: '5' }, ports: {}, dependsOn: [] } as const;
    const stopped = { ...db, start: ['db', 'up'], stop: ['db', 'down'], state: 'stopped', at: '2026-01-01T00:00:00Z' };
    updateWorkspaceState(app, (state) => ({ ...state, services: { db: stopped } }));
    const set = await start(['--', 'make-app'], { CARGO_BUILD_JOBS: '77' }).done;
    expect(JSON.parse(set.stdout).jobs).toBe('77');
    expect(set.stderr).toMatch(/running make-app\n/);
  }, 60_000);

  test('stim build rust runs cargo build in the nearest package with the words after --', async () => {
    const { code, stdout } = await start(['rust', '--', '--release'], {}, join(app, 'crates', 'core')).done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ cwd: app, argv: ['build', '--release'] });
  }, 60_000);

  test('--remote refuses a placement that runs no command, and remote runs here when no machine takes the build', async () => {
    const refused = await start(['--remote', 'eas', '--', 'make-app']).done;
    expect(refused).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('STIM_BAD_ARG') });
    const only = await start(['--remote', 'remote-only', '--', 'make-app']).done;
    expect(only).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('STIM_OFFLOAD_REFUSED') });
    const here = await start(['--remote', 'remote', '--', 'make-app']).done;
    expect(here).toMatchObject({ code: 0, stderr: expect.stringContaining('running here') });
    expect(JSON.parse(here.stdout)).toMatchObject({ cwd: app });
    const noCargo = await start(['--remote', 'remote', 'rust'], { PATH: join(home, 'empty') }).done;
    expect(noCargo).toMatchObject({ code: 1, stderr: expect.stringContaining('cargo not on PATH') });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ remote: { buildPoolDisabled: ['local'] } }));
    const disabled = await start(['--remote', 'remote', '--', 'make-app']).done;
    expect(disabled).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('STIM_OFFLOAD_REFUSED') });
  }, 60_000);

  test('a second build waits for the slot unless --no-wait refuses, and a nested one runs under its parent', async () => {
    const hold = join(home, 'first');
    const first = start(['--', 'make-app'], { HOLD: hold });
    await vi.waitUntil(() => existsSync(`${hold}.child`), 20_000);
    expect(held()).toMatchObject([{ projectRoot: app }]);
    expect(machineCapacity().builds).toBe(1);

    const refused = await start(['--no-wait', '--', 'make-app']).done;
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('STIM_AT_CAPACITY');

    const second = start(['--', 'make-app'], { NESTED: cli });
    await vi.waitUntil(() => liveWaiters('build').length === 1, 20_000);
    expect(second.child.exitCode).toBeNull();
    writeFileSync(`${hold}.go`, '');
    expect((await first.done).code).toBe(0);
    const nested = await second.done;
    expect(nested.code).toBe(0);
    expect(nested.stdout.trim().split('\n')).toHaveLength(2);
    expect(held()).toEqual([]);
  }, 60_000);

  test('a build started by any holder of a build slot runs under that slot', async () => {
    vi.stubEnv('STIM_BUILD_RUN', undefined);
    const slot = await acquireBuildSlot({ max: 1, root: app });
    expect(machineCapacity().builds).toBe(0);
    const { STIM_BUILD_RUN } = process.env;
    expect(await start(['--no-wait', '--', 'make-app']).done).toMatchObject({ code: 1 });
    expect(await start(['--no-wait', '--', 'make-app'], { STIM_BUILD_RUN }).done).toMatchObject({ code: 0 });
    await expect(acquireBuildSlot({ max: 1, ceilingMs: 0 })).rejects.toMatchObject({ code: 'STIM_AT_CAPACITY' });

    releaseBuildSlot(slot);
    const other = await acquireBuildSlot({ max: 1, root: app });
    expect(await start(['--no-wait', '--', 'make-app'], { STIM_BUILD_RUN }).done).toMatchObject({ code: 1 });
    releaseBuildSlot(other);
  }, 60_000);

  test('a cancelled build stops the processes the command started and frees the slot', async () => {
    const hold = join(home, 'cancelled');
    const run = start(['--', 'make-app'], { HOLD: hold });
    await vi.waitUntil(() => existsSync(`${hold}.child`) && readFileSync(`${hold}.child`, 'utf8'), 20_000);
    const child = Number(readFileSync(`${hold}.child`, 'utf8'));
    expect(alive(child)).toBe(true);

    run.child.kill('SIGTERM');

    expect((await run.done).code).toBe(143);
    expect(alive(child)).toBe(false);
    expect(held()).toEqual([]);
  }, 60_000);
});

test.each([
  ['cargo', ['cargo', '+nightly', 'build'], true],
  ['cargo with a config that may set a wrapper', ['cargo', 'build', '--config', 'x.toml'], false],
  ['a script, which may enter a package with its own wrapper', ['./build.sh'], false],
])('the compiler cache for %s', (_, argv, allowed) => {
  expect(allowsBuildSccache(argv)).toBe(allowed);
});
