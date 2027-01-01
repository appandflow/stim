import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOG_ROTATE_BYTES, rotatedLogPath } from '@stim-cli/core';
import { isJsonObject, metroExitFile, readNdjsonGenerations } from '@stim-cli/core/state';
import { inspectProcessIdentity, waitForProcessExit } from '@stim-cli/core/process-identity';
import { processGroupAlive, readClaimSet } from '@stim-cli/core/ownership-claim';
import { upsertProject } from '../workspace/config.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';
import {
  adoptMetroChildren,
  closeMetroChildren,
  ensureMetro,
  metroTick,
  openMetroChildren,
  stopManagedMetro,
} from '../stimd/metro/children.ts';
import { requestDevServerStop } from '../stimd/metro/stop-cause.ts';
import { METRO_RUN_ACCEPT, readOutputTail, truncateOutputLine } from '../stimd/metro/child-server.ts';
import { spawnEntry } from '../spawn-entry.ts';

const SERVER = `
const http = require('node:http');
const { spawn } = require('node:child_process');
const port = Number(process.argv[2]);
http.createServer((req, res) => res.end('packager-status:running')).listen(port, '127.0.0.1');
console.log('server listening');
process.on('SIGUSR2', () => {
  for (let i = 0; i < 50; i++) console.log('line ' + i);
  spawn(process.execPath, ['-e', "setTimeout(() => console.log('after the leader'), 300)"], { stdio: ['ignore', 'inherit', 'inherit'] });
  process.exit(7);
});
`;

/** A stimd stand-in: starts the workspace's dev server through stimd's Metro code, prints the answer, and waits. */
const STIMD = (root: string, port: number) => `
const { openMetroChildren, ensureMetro } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'stimd', 'metro', 'children.ts')).href)});
openMetroChildren();
process.stdout.write(JSON.stringify(await ensureMetro({ root: ${JSON.stringify(root)}, port: ${port} }, () => {})) + '\\n');
setInterval(() => {}, 1000);
`;

let home: string;
let root: string;
const spawned: ChildProcess[] = [];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-metro-helper-')));
  vi.stubEnv('STIM_HOME', home);
  root = join(home, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'server.cjs'), SERVER);
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ metro: { command: ['node', 'server.cjs', '{port}'] } }));
});

afterEach(async () => {
  for (const child of spawned.splice(0))
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** Starts the dev server from a stimd stand-in, then kills that stimd with SIGKILL, as a crash would. */
async function startThenCrashStimd(port: number): Promise<{ pid: number }> {
  upsertProject(root, { metroPort: port });
  const stimd = spawn(process.execPath, ['--input-type=module', '-e', STIMD(root, port)], {
    env: { ...process.env, STIM_HOME: home },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  spawned.push(stimd);
  const [line] = (await once(stimd.stdout!, 'data')) as [Buffer];
  const answer = JSON.parse(line.toString()) as { op: string; pid: number };
  expect(answer).toMatchObject({ op: 'metro', state: 'started' });
  stimd.kill('SIGKILL');
  await once(stimd, 'exit');
  return answer;
}

function identityOf(value: unknown): { pid: number; processToken: string } {
  assert(isJsonObject(value) && typeof value.pid === 'number' && typeof value.processToken === 'string');
  return { pid: value.pid, processToken: value.processToken };
}

const claims = () => readClaimSet(join(workspaceDir(root), 'metro.claim'));

/** Stops the workspace's dev server the way `stim stop` asks stimd to, and checks that nothing of it is left. */
async function stopLikeStimStop(): Promise<void> {
  const supervisor = identityOf(readWorkspaceState(root)?.supervisor);
  const helper = identityOf(claims().live[0]?.details.helper);
  expect(inspectProcessIdentity(helper)).toBe('same');
  requestDevServerStop(root, supervisor.processToken, { by: 'stim stop' });
  expect(await stopManagedMetro({ root, ...supervisor }, () => {})).toMatchObject({ state: 'stopped' });
  expect(inspectProcessIdentity(helper)).toBe('gone');
  expect(processGroupAlive(supervisor.pid)).toBe(false);
  expect(readWorkspaceState(root)?.devServerStop).toMatchObject({ reason: 'requested', by: 'stim stop' });
  expect(claims().live).toEqual([]);
  expect(existsSync(metroExitFile(root))).toBe(false);
}

const records = () =>
  readNdjsonGenerations(join(workspaceLogsDir(root), 'metro.ndjson')).filter((record) => record.src === 'metro');

describe.skipIf(process.platform === 'win32')('the dev-server helper', () => {
  test('a dev server adopted after a stimd crash keeps its complete output and its exit code, across a rotation', async () => {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    const filler = `${JSON.stringify({ ts: 1, src: 'metro', msg: 'x'.repeat(1000) })}\n`;
    writeFileSync(
      join(workspaceLogsDir(root), 'metro.ndjson'),
      filler.repeat(Math.ceil(LOG_ROTATE_BYTES / filler.length)),
    );
    const { pid } = await startThenCrashStimd(8291);
    openMetroChildren();
    try {
      adoptMetroChildren(() => {});
      process.kill(pid, 'SIGUSR2');
      await vi.waitFor(() => expect(existsSync(metroExitFile(root))).toBe(true), { timeout: 10_000 });
      await metroTick('on', () => {});
      const lines = records().map((record) => String(record.msg));
      for (let i = 0; i < 50; i++) expect(lines.filter((msg) => msg === `line ${i}`)).toHaveLength(1);
      expect(lines).toContain('after the leader');
      expect(records().filter((record) => record.event === 'supervisor_stopped')).toMatchObject([
        { level: 'error', stop: { reason: 'server-exited', code: 7 } },
      ]);
      expect(readWorkspaceState(root)?.devServerStop).toMatchObject({ reason: 'server-exited', code: 7 });
      expect(existsSync(metroExitFile(root))).toBe(false);
      const file = join(workspaceLogsDir(root), 'metro.ndjson');
      for (const generation of [`${file}.1`, file])
        for (const line of readFileSync(generation, 'utf8').split('\n').filter(Boolean))
          expect(() => JSON.parse(line)).not.toThrow();
      expect(records().filter((record) => record.event === 'supervisor_started')).toHaveLength(1);
      expect(readFileSync(file, 'utf8')).toContain('line 0');
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('an exit recorded while no stimd ran is settled by the next one', async () => {
    const { pid } = await startThenCrashStimd(8292);
    process.kill(pid, 'SIGUSR2');
    await vi.waitFor(() => expect(existsSync(metroExitFile(root))).toBe(true), { timeout: 10_000 });
    expect(readClaimSet(join(workspaceDir(root), 'metro.claim')).live).toEqual([]);
    openMetroChildren();
    try {
      adoptMetroChildren(() => {});
      expect(records().filter((record) => record.event === 'supervisor_stopped')).toMatchObject([
        { stop: { reason: 'server-exited', code: 7 } },
      ]);
      expect(readWorkspaceState(root)?.supervisor).toBeUndefined();
      expect(existsSync(metroExitFile(root))).toBe(false);
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('stim stop ends a dev server through the helper this stimd started', async () => {
    upsertProject(root, { metroPort: 8294 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8294 }, () => {})).toMatchObject({ op: 'metro', state: 'started' });
      await stopLikeStimStop();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('stim stop ends a dev server through a helper an earlier stimd started', async () => {
    await startThenCrashStimd(8295);
    openMetroChildren();
    try {
      adoptMetroChildren(() => {});
      expect(claims().live).toMatchObject([{ owner: { pid: process.pid } }]);
      await stopLikeStimStop();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('a start right after a crash records the exit before it starts the dev server again', async () => {
    const { pid } = await startThenCrashStimd(8296);
    openMetroChildren();
    try {
      adoptMetroChildren(() => {});
      process.kill(pid, 'SIGUSR2');
      await vi.waitFor(() => expect(existsSync(metroExitFile(root))).toBe(true), { timeout: 10_000 });
      expect(await ensureMetro({ root, port: 8296 }, () => {})).toMatchObject({ op: 'metro', state: 'started' });
      expect(records().filter((record) => record.event === 'supervisor_stopped')).toMatchObject([
        { stop: { reason: 'server-exited', code: 7 } },
      ]);
      await stopLikeStimStop();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('a stop ends a dev server whose leader exits on SIGTERM while a group member lingers', async () => {
    writeFileSync(
      join(root, 'linger.cjs'),
      `const http = require('node:http');
const { spawn } = require('node:child_process');
http.createServer((req, res) => res.end('packager-status:running')).listen(Number(process.argv[2]), '127.0.0.1');
process.on('SIGTERM', () => {
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 700)'], { stdio: 'ignore' });
  process.exit(0);
});`,
    );
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ metro: { command: ['node', 'linger.cjs', '{port}'] } }));
    upsertProject(root, { metroPort: 8300 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8300 }, () => {})).toMatchObject({ op: 'metro', state: 'started' });
      const supervisor = identityOf(readWorkspaceState(root)?.supervisor);
      expect(await stopManagedMetro({ root, ...supervisor }, () => {})).toMatchObject({ state: 'stopped' });
      expect(processGroupAlive(supervisor.pid)).toBe(false);
      expect(claims().live).toEqual([]);
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('a group member that ignores SIGTERM is killed by its pid after the grace period', async () => {
    const pidFile = join(root, 'member.pid');
    writeFileSync(
      join(root, 'stubborn.cjs'),
      `const http = require('node:http');
const { spawn } = require('node:child_process');
http.createServer((req, res) => res.end('packager-status:running')).listen(Number(process.argv[2]), '127.0.0.1');
spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(pidFile)}) + ", String(process.pid)); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
process.on('SIGTERM', () => process.exit(0));`,
    );
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ metro: { command: ['node', 'stubborn.cjs', '{port}'] } }));
    upsertProject(root, { metroPort: 8301 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8301 }, () => {})).toMatchObject({ op: 'metro', state: 'started' });
      const supervisor = identityOf(readWorkspaceState(root)?.supervisor);
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });
      const member = Number(readFileSync(pidFile, 'utf8'));
      expect(processGroupAlive(supervisor.pid)).toBe(true);
      expect(await stopManagedMetro({ root, ...supervisor }, () => {})).toMatchObject({ state: 'stopped' });
      expect(processGroupAlive(supervisor.pid)).toBe(false);
      expect(() => process.kill(member, 0)).toThrow(/ESRCH/);
      expect(claims().live).toEqual([]);
    } finally {
      await closeMetroChildren();
    }
  }, 40_000);

  test('a command that cannot start frees the claim', async () => {
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ metro: { command: ['stim-missing-5571', '{port}'] } }));
    upsertProject(root, { metroPort: 8297 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8297 }, () => {})).toMatchObject({
        op: 'error',
        code: 'metro-start',
        message: expect.stringContaining('ENOENT'),
      });
      expect(claims().live).toEqual([]);
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test("Expo's tunnel URL is recorded once, after stimd records the dev server, however often Expo prints it", async () => {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    const print =
      "console.log('Waiting on exp://abc123.exp.direct'); console.log('Waiting on exp://abc123.exp.direct'); setTimeout(() => {}, 1500)";
    const helper = spawn(
      process.execPath,
      [spawnEntry('metro-run'), root, 'expo-child', '--tunnel', '--', process.execPath, '-e', print],
      { cwd: root, env: { ...process.env, STIM_HOME: home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    spawned.push(helper);
    const [message] = await once(helper, 'message');
    const registered = identityOf(message);
    await new Promise((done) => setTimeout(done, 600));
    expect(records().filter((record) => record.event === 'expo_tunnel_ready')).toEqual([]);
    writeWorkspaceState(root, {
      supervisor: { ...registered, port: 8298, mode: 'expo-child', startedAt: new Date().toISOString() },
    });
    helper.send(METRO_RUN_ACCEPT);
    const [code] = (await once(helper, 'exit')) as [number];
    expect(code).toBe(0);
    expect(records().filter((record) => record.event === 'expo_tunnel_ready')).toMatchObject([
      { msg: 'Expo tunnel ready: https://abc123.exp.direct' },
    ]);
    expect(readWorkspaceState(root)?.metroTunnel).toEqual({ kind: 'expo', url: 'https://abc123.exp.direct' });
    expect(JSON.parse(readFileSync(metroExitFile(root), 'utf8'))).toMatchObject({ code: 0, signal: null });
  }, 30_000);

  test('raw stdout and stderr logs rotate at LOG_ROTATE_BYTES into .1 files and keep the newest output in the current file', async () => {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    const script = `
async function flood(stream, first, latest, target) {
  const chunk = 'x'.repeat(65535) + '\\n';
  await new Promise((done) => stream.write(first + '\\n', done));
  for (let written = 0; written < target; written += chunk.length) {
    if (!stream.write(chunk)) await new Promise((done) => stream.once('drain', done));
  }
  await new Promise((done) => stream.write(latest + '\\n', done));
}
const target = ${LOG_ROTATE_BYTES + 256 * 1024};
Promise.all([
  flood(process.stdout, 'first stdout', 'latest stdout', target),
  flood(process.stderr, 'first stderr', 'latest stderr', target),
]);
`;
    const helper = spawn(
      process.execPath,
      [spawnEntry('metro-run'), root, 'command-child', '--', process.execPath, '-e', script],
      { cwd: root, env: { ...process.env, STIM_HOME: home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    spawned.push(helper);
    await once(helper, 'message');
    helper.send(METRO_RUN_ACCEPT);
    const [code] = await once(helper, 'exit');
    expect(code).toBe(0);
    for (const stream of ['stdout', 'stderr']) {
      const file = join(workspaceLogsDir(root), `metro.${stream}.log`);
      const rotated = rotatedLogPath(file);
      expect(existsSync(rotated)).toBe(true);
      expect(statSync(file).size).toBeLessThan(LOG_ROTATE_BYTES);
      expect(statSync(rotated).size).toBeGreaterThanOrEqual(LOG_ROTATE_BYTES);
      expect(statSync(rotated).size).toBeLessThan(LOG_ROTATE_BYTES + 256 * 1024);
      expect(readFileSync(file, 'utf8')).toContain(`latest ${stream}`);
      expect(readFileSync(rotated, 'utf8')).toContain(`first ${stream}`);
    }
  }, 30_000);

  test('starting a new helper removes stale .1 logs so readOutputTail does not leak an earlier run', async () => {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    for (const stream of ['stdout', 'stderr']) {
      const file = join(workspaceLogsDir(root), `metro.${stream}.log`);
      writeFileSync(rotatedLogPath(file), `stale ${stream} line\n`);
      writeFileSync(file, `old ${stream} line\n`);
    }
    const helper = spawn(
      process.execPath,
      [spawnEntry('metro-run'), root, 'command-child', '--', process.execPath, '-e', 'setTimeout(() => {}, 300)'],
      { cwd: root, env: { ...process.env, STIM_HOME: home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    spawned.push(helper);
    await once(helper, 'message');
    helper.send(METRO_RUN_ACCEPT);
    const [code] = await once(helper, 'exit');
    expect(code).toBe(0);
    for (const stream of ['stdout', 'stderr']) {
      const file = join(workspaceLogsDir(root), `metro.${stream}.log`);
      expect(existsSync(rotatedLogPath(file))).toBe(false);
      expect(readOutputTail(file, 5)).toEqual([]);
    }
  }, 30_000);

  test('a failed raw log rotation keeps appending subsequent output to the log file', async () => {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    const stderrFile = join(workspaceLogsDir(root), 'metro.stderr.log');
    mkdirSync(rotatedLogPath(stderrFile));
    const script = `
async function run() {
  const chunk = 'x'.repeat(65535) + '\\n';
  await new Promise((done) => process.stderr.write('first stderr\\n', done));
  for (let written = 0; written < ${LOG_ROTATE_BYTES + 256 * 1024}; written += chunk.length) {
    if (!process.stderr.write(chunk)) await new Promise((done) => process.stderr.once('drain', done));
  }
  await new Promise((done) => process.stderr.write('latest stderr\\n', done));
}
run();
`;
    const helper = spawn(
      process.execPath,
      [spawnEntry('metro-run'), root, 'command-child', '--', process.execPath, '-e', script],
      { cwd: root, env: { ...process.env, STIM_HOME: home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    spawned.push(helper);
    await once(helper, 'message');
    helper.send(METRO_RUN_ACCEPT);
    const [code] = await once(helper, 'exit');
    expect(code).toBe(0);
    expect(statSync(stderrFile).size).toBeGreaterThan(LOG_ROTATE_BYTES);
    const text = readFileSync(stderrFile, 'utf8');
    expect(text).toContain('first stderr');
    expect(text).toContain('latest stderr');
  }, 30_000);

  test('awaitReady reads the exit error from metro.stderr.log.1 when the final stderr write rotates it', async () => {
    writeFileSync(
      join(root, 'noisy-fail.cjs'),
      `async function run() {
  const finalLine = 'fatal after rotation\\n';
  const chunk = 'x'.repeat(65535) + '\\n';
  let written = 0;
  const beforeFinal = ${LOG_ROTATE_BYTES} - finalLine.length;
  while (written + chunk.length <= beforeFinal) {
    if (!process.stderr.write(chunk)) await new Promise((done) => process.stderr.once('drain', done));
    written += chunk.length;
  }
  if (written < beforeFinal) {
    await new Promise((done) => process.stderr.write('x'.repeat(beforeFinal - written - 1) + '\\n', done));
  }
  await new Promise((done) => process.stderr.write(finalLine, done));
  process.exit(1);
}
run();
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'noisy-fail.cjs', '{port}'] } }),
    );
    upsertProject(root, { metroPort: 8303 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8303 }, () => {})).toEqual({
        op: 'error',
        code: 'metro-exited',
        message: 'fatal after rotation',
      });
      expect(statSync(join(workspaceLogsDir(root), 'metro.stderr.log')).size).toBe(0);
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('awaitReady truncates an over-1-MiB stderr exit line while keeping the raw log line whole', async () => {
    const longError = `Error: ${'e'.repeat(1536 * 1024)}`;
    writeFileSync(
      join(root, 'huge-line-fail.cjs'),
      `process.stderr.write('Error: ' + 'e'.repeat(${1536 * 1024}) + '\\n', () => process.exit(1));\n`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'huge-line-fail.cjs', '{port}'] } }),
    );
    upsertProject(root, { metroPort: 8304 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8304 }, () => {})).toEqual({
        op: 'error',
        code: 'metro-exited',
        message: truncateOutputLine(longError),
      });
      expect(readOutputTail(join(workspaceLogsDir(root), 'metro.stderr.log'), 1)).toEqual([longError]);
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('aborting one caller while another waits for the same starting child keeps it alive for the waiter', async () => {
    const port = 8305;
    writeFileSync(
      join(root, 'slow-start.cjs'),
      `const http = require('node:http');
const port = Number(process.argv[2]);
setTimeout(() => {
  http.createServer((_req, res) => res.end('packager-status:running')).listen(port, '127.0.0.1');
}, 1200);
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'slow-start.cjs', '{port}'] } }),
    );
    upsertProject(root, { metroPort: port });
    openMetroChildren();
    try {
      const firstController = new AbortController();
      const first = ensureMetro({ root, port }, () => {}, undefined, firstController.signal);
      await vi.waitFor(() => expect(typeof readWorkspaceState(root)?.supervisor?.pid).toBe('number'), {
        timeout: 5_000,
      });
      const initialPid = readWorkspaceState(root)?.supervisor?.pid;
      const second = ensureMetro({ root, port }, () => {});
      await new Promise((done) => setTimeout(done, 150));
      firstController.abort();

      expect(await first).toMatchObject({ op: 'error', code: 'cancelled' });
      expect(await second).toMatchObject({ op: 'metro', state: 'started', port, pid: initialPid });
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('aborting all queued callers waiting on an unready child stops it instead of stranding it', async () => {
    const port = 8307;
    writeFileSync(join(root, 'never-ready-queued.cjs'), 'setInterval(() => {}, 1000);\n');
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'never-ready-queued.cjs', '{port}'] } }),
    );
    upsertProject(root, { metroPort: port });
    openMetroChildren();
    try {
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = ensureMetro({ root, port }, () => {}, undefined, firstController.signal);
      await vi.waitFor(() => expect(typeof readWorkspaceState(root)?.supervisor?.pid).toBe('number'), {
        timeout: 5_000,
      });
      const second = ensureMetro({ root, port }, () => {}, undefined, secondController.signal);
      await new Promise((done) => setTimeout(done, 100));
      secondController.abort();
      firstController.abort();

      expect(await first).toMatchObject({ op: 'error', code: 'cancelled' });
      expect(await second).toMatchObject({ op: 'error', code: 'cancelled' });
      expect(readWorkspaceState(root)?.supervisor).toBeUndefined();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('aborting the only caller waiting for a starting child stops it', async () => {
    const port = 8306;
    writeFileSync(join(root, 'never-ready.cjs'), `setInterval(() => {}, 1000);\n`);
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'never-ready.cjs', '{port}'] } }),
    );
    upsertProject(root, { metroPort: port });
    openMetroChildren();
    try {
      const controller = new AbortController();
      const pending = ensureMetro({ root, port }, () => {}, undefined, controller.signal);
      await new Promise((done) => setTimeout(done, 250));
      controller.abort();

      expect(await pending).toMatchObject({ op: 'error', code: 'cancelled' });
      expect(readWorkspaceState(root)?.supervisor).toBeUndefined();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('stopManagedMetro aborts a queued ensure on an unready child instead of waiting for readiness', async () => {
    const port = 8308;
    writeFileSync(join(root, 'never-ready-stop.cjs'), 'setInterval(() => {}, 1000);\n');
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'never-ready-stop.cjs', '{port}'] } }),
    );
    upsertProject(root, { metroPort: port });
    openMetroChildren();
    try {
      const first = ensureMetro({ root, port }, () => {});
      await vi.waitFor(() => expect(typeof readWorkspaceState(root)?.supervisor?.pid).toBe('number'), {
        timeout: 5_000,
      });
      const supervisor = identityOf(readWorkspaceState(root)?.supervisor);
      const second = ensureMetro({ root, port }, () => {});
      await new Promise((done) => setTimeout(done, 100));
      const startedStop = Date.now();
      const stopped = await stopManagedMetro({ root, ...supervisor }, () => {});

      expect(Date.now() - startedStop).toBeLessThan(10_000);
      expect(stopped).toMatchObject({ op: 'metro.stopped', state: 'stopped' });
      expect(await first).toMatchObject({ op: 'error', code: 'metro-stopping' });
      expect(await second).toMatchObject({ op: 'error', code: 'metro-stopping' });
      expect(readWorkspaceState(root)?.supervisor).toBeUndefined();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('ensureMetro with attachOnly does not spawn a new dev server when none runs', async () => {
    const port = 8309;
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', '-e', 'setInterval(() => {}, 1000)'] } }),
    );
    upsertProject(root, { metroPort: port });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port, attachOnly: true }, () => {})).toMatchObject({
        op: 'error',
        code: 'metro-exited',
      });
      expect(readWorkspaceState(root)?.supervisor).toBeUndefined();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('a stop that finds the dev server already exited records its exit, not a stop', async () => {
    upsertProject(root, { metroPort: 8299 });
    openMetroChildren();
    try {
      expect(await ensureMetro({ root, port: 8299 }, () => {})).toMatchObject({ op: 'metro', state: 'started' });
      const supervisor = identityOf(readWorkspaceState(root)?.supervisor);
      process.kill(supervisor.pid, 'SIGUSR2');
      await vi.waitFor(() => expect(inspectProcessIdentity(supervisor)).not.toBe('same'), { timeout: 10_000 });
      expect(await stopManagedMetro({ root, ...supervisor }, () => {})).toMatchObject({ state: 'stopped' });
      expect(records().filter((record) => record.event === 'supervisor_stopped')).toMatchObject([
        { level: 'error', stop: { reason: 'server-exited', code: 7 } },
      ]);
      expect(readWorkspaceState(root)?.devServerStop).toMatchObject({ reason: 'server-exited', code: 7 });
      expect(claims().live).toEqual([]);
      expect(existsSync(metroExitFile(root))).toBe(false);
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('a stopped dev server leaves no helper behind', async () => {
    const { pid } = await startThenCrashStimd(8293);
    openMetroChildren();
    const helper = identityOf(claims().live[0]?.details.helper);
    expect(inspectProcessIdentity(helper)).toBe('same');
    adoptMetroChildren(() => {});
    process.kill(pid, 'SIGTERM');
    expect(await waitForProcessExit(helper, 10_000)).toBe(true);
    await metroTick('on', () => {});
    expect(records().filter((record) => record.event === 'supervisor_stopped')).toMatchObject([
      { stop: { reason: 'server-exited', signal: 'SIGTERM' } },
    ]);
    await closeMetroChildren();
  }, 30_000);

  test('a plugin dev server runs with its env, answers its own probe, survives a second ensure and an adoption, restarts as recorded, and stops', async () => {
    const plugin = join(home, 'plugin');
    mkdirSync(plugin);
    writeFileSync(
      join(plugin, 'package.json'),
      JSON.stringify({
        name: 'fixture-dev-server',
        stimPlugin: {
          kinds: { project: 3 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: ['fixture.marker'],
            devServer: {
              command: [process.execPath, 'plugin-server.cjs', '{port}'],
              env: { FIXTURE_URL: '{devServerUrl}' },
              ready: { path: '/ready' },
            },
          },
        },
      }),
    );
    writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: [plugin] }));
    writeFileSync(join(root, 'fixture.marker'), '');
    rmSync(join(root, '.stim.json'));
    writeFileSync(
      join(root, 'plugin-server.cjs'),
      `const http = require('node:http');
const server = http.createServer((req, res) => {
  if (req.url === '/quit') {
    res.end('bye');
    server.close();
    server.closeAllConnections();
    setInterval(() => {}, 1000);
    return;
  }
  res.statusCode = req.url === '/ready' ? 200 : 404;
  res.end(req.url === '/ready' ? process.env.FIXTURE_URL : 'not found');
}).listen(Number(process.argv[2]), '127.0.0.1');`,
    );
    await startThenCrashStimd(8302);
    expect(readWorkspaceState(root)?.supervisor).toMatchObject({ mode: 'command-child', probe: { path: '/ready' } });
    expect(claims().live[0]?.details).toMatchObject({
      server: {
        plugin: 'fixture-dev-server',
        command: [process.execPath, 'plugin-server.cjs', '8302'],
        env: { FIXTURE_URL: 'http://localhost:8302' },
        probe: { path: '/ready' },
      },
    });
    expect(await (await fetch('http://127.0.0.1:8302/ready')).text()).toBe('http://localhost:8302');
    openMetroChildren();
    try {
      adoptMetroChildren(() => {});
      const supervisor = identityOf(readWorkspaceState(root)?.supervisor);
      expect(await ensureMetro({ root, port: 8302 }, () => {})).toMatchObject({ op: 'metro', pid: supervisor.pid });
      expect(identityOf(readWorkspaceState(root)?.supervisor)).toEqual(supervisor);
      const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'));
      manifest.stimPlugin.project.devServer.ready.path = '/changed';
      writeFileSync(join(plugin, 'package.json'), JSON.stringify(manifest));
      await fetch('http://127.0.0.1:8302/quit');
      expect(await ensureMetro({ root, port: 8302 }, () => {})).toMatchObject({ op: 'metro', state: 'started' });
      expect(identityOf(readWorkspaceState(root)?.supervisor).pid).not.toBe(supervisor.pid);
      expect(readWorkspaceState(root)?.supervisor).toMatchObject({ probe: { path: '/ready' } });
      expect(await (await fetch('http://127.0.0.1:8302/ready')).text()).toBe('http://localhost:8302');
      await stopLikeStimStop();
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);
});
