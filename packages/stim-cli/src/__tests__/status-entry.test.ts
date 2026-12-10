import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stimBuildId } from '@stim-cli/core/state';
import { main } from '../cli/status-entry.ts';

const cli = vi.hoisted(() => {
  Reflect.set(globalThis, Symbol.for('stim.main'), true);
  return { main: vi.fn<(argv: string[], ctx: object) => Promise<void>>(async () => {}) };
});
const entry = vi.hoisted(() => ({ path: '' }));
vi.mock('../../bin/node-check.ts', () => cli);
vi.mock('node:url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:url')>();
  return {
    ...actual,
    fileURLToPath: (url: string | URL) =>
      entry.path && String(url).endsWith('/status-entry.ts') ? entry.path : actual.fileURLToPath(url),
  };
});

let home: string;
let server: Server | null = null;
let requests: Record<string, unknown>[];
let stdout: string[];

/** A stimd that answers its first frame with `hello`, unless `first` replaces it, and `status` with `answer`. */
function stimd(answer: Record<string, unknown>, first: Record<string, unknown> = { op: 'hello' }): Promise<void> {
  const socket =
    process.platform === 'win32' ? `\\\\.\\pipe\\stim-status-entry-${process.pid}` : join(home, 'stimd.sock');
  writeFileSync(join(home, 'run', 'stimd.json'), JSON.stringify({ socket }));
  server = createServer((connection) => {
    let buffer = '';
    connection.on('data', (chunk) => {
      buffer += String(chunk);
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        requests.push(message);
        if (message.kind) connection.write(`${JSON.stringify(first)}\n`);
        else connection.end(`${JSON.stringify(answer)}\n`);
      }
    });
  });
  return new Promise((done) => server?.listen(socket, done));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-status-entry-'));
  mkdirSync(join(home, 'run'));
  process.env.STIM_HOME = home;
  requests = [];
  stdout = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
});

afterEach(async () => {
  await new Promise((done) => (server ? server.close(done) : done(undefined)));
  server = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  entry.path = '';
  cli.main.mockClear();
  delete process.env.STIM_HOME;
  rmSync(home, { recursive: true, force: true });
});

const printed = () => JSON.parse(stdout.join(''));

test('--json prints the snapshot stimd answers for this directory, with its age, and loads no CLI', async () => {
  await stimd({ op: 'status', ageMs: 4200, status: { environments: [], daemon: { running: true } } });
  await main(['node', 'stim', 'status', '--json']);
  expect(printed()).toEqual({ environments: [], daemon: { running: true }, ageMs: 4200 });
  expect(requests).toEqual([
    { kind: 'cli', build: expect.stringMatching(/^[0-9a-f]{12}$/), version: expect.any(String) },
    { op: 'status', params: { cwd: process.cwd(), fresh: false, env: expect.any(Object) } },
  ]);
  expect(cli.main).not.toHaveBeenCalled();
});

test('--json runs the CLI while stimd has no snapshot for this directory', async () => {
  await stimd({ op: 'status', ageMs: null, booting: true });
  await main(['node', 'stim', 'status', '--json']);
  expect(stdout).toEqual([]);
  expect(cli.main).toHaveBeenCalledWith(['node', 'stim', 'status', '--json'], {});
});

test('--fresh asks stimd to read the state first and prints what it read', async () => {
  await stimd({ op: 'status', ageMs: 0, status: { environments: [] } });
  await main(['node', 'stim', 'status', '--json', '--fresh']);
  expect(printed()).toEqual({ environments: [], ageMs: 0 });
  expect(requests[1]).toMatchObject({ op: 'status', params: { cwd: process.cwd(), fresh: true } });
  expect(cli.main).not.toHaveBeenCalled();
});

test('--current narrows the snapshot to the current workspace, and runs the CLI when none is current', async () => {
  const status = {
    environments: [{ path: '/a' }, { path: '/b', current: true }],
    archived: [{ id: 'old' }],
    unprovisionedWorktrees: [{ path: '/c' }],
    daemon: { running: true },
  };
  await stimd({ op: 'status', ageMs: 7, status });
  await main(['node', 'stim', 'status', '--json', '--current']);
  expect(printed()).toEqual({
    environments: [{ path: '/b', current: true }],
    unprovisionedWorktrees: [],
    daemon: { running: true },
    ageMs: 7,
  });
  expect(cli.main).not.toHaveBeenCalled();
  await new Promise((done) => server?.close(done));
  stdout = [];
  await stimd({ op: 'status', ageMs: 7, status: { ...status, environments: [{ path: '/a' }] } });
  await main(['node', 'stim', 'status', '--json', '--current']);
  expect(stdout).toEqual([]);
  expect(cli.main).toHaveBeenCalledWith(['node', 'stim', 'status', '--json', '--current'], {});
});

test.each([
  ['the human form', ['status'], { op: 'status', ageMs: 1, status: {} }],
  ['--watch', ['status', '--json', '--watch'], { op: 'status', ageMs: 1, status: {} }],
  ['an option the entry does not know', ['status', '--json', '--help'], { op: 'status', ageMs: 1, status: {} }],
  ['a stimd that could not read the state', ['status', '--json'], { op: 'status', error: 'simctl hung' }],
])('%s runs the status command of the CLI', async (_name, args, answer) => {
  await stimd(answer);
  await main(['node', 'stim', ...args]);
  expect(stdout).toEqual([]);
  expect(cli.main).toHaveBeenCalledWith(['node', 'stim', ...args], {});
});

test.each([
  ['STIM_BUILD_CACHE', 'relative/cache'],
  ['STIM_AGENT_DEVICE_BIN', 'relative/agent-device'],
])('--json runs the CLI when %s is relative', async (name, value) => {
  await stimd({ op: 'status', ageMs: 1, status: {} });
  vi.stubEnv(name, value);
  await main(['node', 'stim', 'status', '--json']);
  expect(requests).toEqual([]);
  expect(cli.main).toHaveBeenCalledTimes(1);
});

test('--json runs the CLI when no stimd runs or a stimd of another build refuses this one', async () => {
  await main(['node', 'stim', 'status', '--json']);
  expect(cli.main).toHaveBeenCalledTimes(1);
  await stimd({ op: 'status', ageMs: 1, status: {} }, { op: 'engine-changed', build: 'aaaaaaaaaaaa' });
  await main(['node', 'stim', 'status', '--json']);
  expect(cli.main).toHaveBeenCalledTimes(2);
  expect(stdout).toEqual([]);
});

test('--json sends the same build id as stimBuildId for a manifest-less tree and a sealed tree', async () => {
  const engine = join(home, 'engine');
  mkdirSync(engine);
  vi.stubEnv('STIM_ENGINE_ROOT', engine);

  const tree = join(home, 'tree');
  const dist = join(tree, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(dist, 'status.mjs'), 'export {};\n');
  entry.path = join(dist, 'status.mjs');
  await stimd({ op: 'status', ageMs: 1, status: { environments: [] } });

  const hashed = stimBuildId(dist, engine);
  await main(['node', 'stim', 'status', '--json']);
  expect(requests[0]).toMatchObject({ kind: 'cli', build: hashed });

  const recorded = '0123456789ab';
  const sealed = join(engine, recorded);
  mkdirSync(join(sealed, 'dist'), { recursive: true });
  writeFileSync(join(sealed, 'dist', 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(sealed, 'dist', 'status.mjs'), 'export {};\n');
  writeFileSync(
    join(sealed, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: recorded, version: '1.0.0', engines: '>=22.12.0', schema: 1 }),
  );
  entry.path = join(sealed, 'dist', 'status.mjs');
  requests = [];
  stdout = [];
  await main(['node', 'stim', 'status', '--json']);
  expect(requests[0]).toMatchObject({ kind: 'cli', build: recorded });
  expect(requests[0]).toMatchObject({ kind: 'cli', build: stimBuildId(join(sealed, 'dist'), engine) });
});

test('--json hashes dist when a tree sits outside STIM_ENGINE_ROOT or is symlinked there', async () => {
  const engine = join(home, 'engine');
  mkdirSync(engine);
  vi.stubEnv('STIM_ENGINE_ROOT', engine);

  const recorded = '0123456789ab';
  const outside = join(home, 'outside', recorded);
  const dist = join(outside, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(dist, 'status.mjs'), 'export {};\n');
  writeFileSync(
    join(outside, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: recorded, version: '1.0.0', engines: '>=22.12.0', schema: 1 }),
  );
  entry.path = join(dist, 'status.mjs');
  await stimd({ op: 'status', ageMs: 1, status: { environments: [] } });

  const before = stimBuildId(dist, engine);
  expect(before).not.toBe(recorded);
  await main(['node', 'stim', 'status', '--json']);
  expect(requests[0]).toMatchObject({ kind: 'cli', build: before });

  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 2;\n');
  const after = stimBuildId(dist, engine);
  expect(after).not.toBe(before);
  requests = [];
  stdout = [];
  await main(['node', 'stim', 'status', '--json']);
  expect(requests[0]).toMatchObject({ kind: 'cli', build: after });

  const linked = join(engine, recorded);
  symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  entry.path = join(linked, 'dist', 'status.mjs');
  requests = [];
  stdout = [];
  await main(['node', 'stim', 'status', '--json']);
  expect(after).not.toBe(recorded);
  expect(requests[0]).toMatchObject({ kind: 'cli', build: after });
});
