import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { WebSocketServer } from 'ws';
import { JobFrameReader, jobFrame } from '@stim-cli/core/noise-session';
import { PEER } from '@stim-cli/core/protocol';
import { buildMachinesFile, type MachineCredential } from '@stim-cli/core/state';
import { releaseBuildSlot, tryAcquireBuildSlot } from '../engine/build-slots.ts';
import { releaseTestSlot, testSlotPlace, tryAcquireTestSlot, type TestSlotHandle } from '../engine/test-slots.ts';
import { serveOffloadJob } from '../job/offload/serve.ts';
import { runRemoteTest } from '../offload/test-client.ts';
import { testContext } from './_context.ts';
import { acceptNoiseConnections, FAKE_SERVER_PUBLIC } from './_noise-server.ts';

const ports = new Map<string, number>();

vi.mock('../offload/build-machines.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../offload/build-machines.ts')>()),
  resolveEndpoint: ({ machine }: MachineCredential) => ({
    url: `ws://127.0.0.1:${ports.get(machine)}`,
    servername: `${machine}.example.ts.net`,
    host: `${machine}.example.ts.net`,
  }),
}));

let scratch: string;
let held: TestSlotHandle | null;
const servers: WebSocketServer[] = [];
const jobs: Promise<number>[] = [];

/**
 * A worker that serves real `offload-test` jobs from this process's Stim home. `offer` replaces its test offers and
 * `area` answers each `area.wait` itself; `minFreeBytes` is the free disk its jobs need; `run` is what its runs do.
 */
async function worker(
  machine: string,
  offer?: object,
  { area, minFreeBytes = 0, run = '' }: { area?: () => Promise<object>; minFreeBytes?: number; run?: string } = {},
): Promise<void> {
  const script = join(scratch, 'worker.mjs');
  writeFileSync(script, `${run}\nconsole.log(JSON.stringify({ type: 'result', ok: true, code: 0 }));`);
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  servers.push(server);
  const { port }: Pick<AddressInfo, 'port'> = JSON.parse(JSON.stringify(server.address()));
  ports.set(machine, port);
  acceptNoiseConnections(server, (socket) => {
    const input = new PassThrough();
    socket.on('close', () => input.end());
    socket.on('message', (data: Buffer, binary: boolean) => {
      if (binary) return void input.write(jobFrame(data, true));
      const { id, method, params } = JSON.parse(String(data));
      const reply = (result: object) => socket.send(JSON.stringify({ id, result }));
      if (method === 'hello') return reply({ capabilities: ['test'], peer: PEER });
      if (method === 'test.offer' && offer) return reply(offer);
      if (method === 'area.wait' && area) return void area().then(reply);
      if (method !== 'job.start') return void input.write(jobFrame(data, false));
      const output = new PassThrough();
      const reader = new JobFrameReader();
      output.on('data', (chunk: Buffer) => {
        for (const frame of reader.push(chunk)) socket.send(frame.data, { binary: frame.binary });
      });
      const spec = {
        client: 'laptop',
        approval: 'laptop-tests',
        repo: params.repo,
        clientName: 'Laptop',
        limits: { minFreeBytes, killGraceMs: 60_000 },
      };
      jobs.push(serveOffloadJob('offload-test', spec, input, output, new AbortController().signal, [script]));
      reply({ job: 'job-1' });
    });
  });
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-remote-wait-')));
  const home = join(scratch, 'home');
  mkdirSync(home);
  vi.stubEnv('STIM_HOME', home);
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      concurrency: { maxBuilds: 1, maxTests: 1 },
      server: { maxLoadPerCore: 1000, workerRoot: join(scratch, 'areas') },
      remote: { machines: ['full', 'mini'] },
    }),
  );
  const machines = ['full', 'mini'].map((machine) => ({
    machine,
    transport: 'tailscale',
    address: `${machine}.example.ts.net`,
    serverKey: FAKE_SERVER_PUBLIC,
    deviceId: 'd1',
    state: 'approved',
    requestedAt: '2026-12-24T00:00:00.000Z',
  }));
  writeFileSync(buildMachinesFile(), JSON.stringify({ version: 2, machines }));
  held = null;
});

afterEach(async () => {
  releaseTestSlot(held);
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all(jobs.splice(0));
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function remoteTest(
  name: string,
  selected: string,
  waits: { slot: boolean; ceilingMs?: number },
  build: { slot?: 'build' } = {},
) {
  const dir = join(scratch, name);
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'package.json'), '{}');
  const notes: string[] = [];
  const run = { argv: ['jest'], dir, script: null, manager: 'npm' as const, extra: [], ...build };
  const outcome = runRemoteTest(
    testContext(),
    selected,
    null,
    run,
    { ceilingMs: undefined, ...waits },
    (text) => notes.push(text),
    null,
  );
  return { notes, outcome };
}

test('runs on a named machine wait for its busy test slot and take it in arrival order', async () => {
  await worker('mini');
  held = tryAcquireTestSlot({ max: 1 });
  const ended: string[] = [];
  const first = remoteTest('first', 'mini', { slot: true });
  await vi.waitUntil(() => first.notes.some((note) => note.includes('queue position 1 of 1')), 20_000);
  const second = remoteTest('second', 'mini', { slot: true });
  await vi.waitUntil(() => second.notes.some((note) => note.includes('queue position 2 of 2')), 20_000);
  expect(ended).toEqual([]);

  releaseTestSlot(held);
  const outcomes = await Promise.all(
    [first, second].map(async ({ outcome }, index) => {
      const result = await outcome;
      ended.push(index === 0 ? 'first' : 'second');
      return result;
    }),
  );

  expect(outcomes).toEqual([
    expect.objectContaining({ exit: 0, machine: 'mini' }),
    expect.objectContaining({ exit: 0, machine: 'mini' }),
  ]);
  expect(ended).toEqual(['first', 'second']);
}, 60_000);

test.each([
  ['with --no-wait', { slot: true, ceilingMs: 0 }],
  ['when it may run here instead', { slot: false }],
])('a run %s does not wait for a busy slot', async (_, waits) => {
  await worker('mini');
  held = tryAcquireTestSlot({ max: 1 });

  expect(await remoteTest('app', 'mini', waits).outcome).toEqual({
    failure: 'mini: all 1 test slots busy',
    busy: true,
  });
});

test('a run gives up on a busy slot after --wait, and says it was busy', async () => {
  await worker('mini');
  held = tryAcquireTestSlot({ max: 1 });

  expect(await remoteTest('app', 'mini', { slot: true, ceilingMs: 500 }).outcome).toMatchObject({
    failure: expect.stringMatching(/^mini: waited .* for a test slot, queue position 1 of 1/),
    busy: true,
  });
});

test('a run that may run here leaves a freed slot to the older run that waits for it', async () => {
  await worker('mini');
  const older = testSlotPlace('older');
  try {
    expect(older.poll()).toBeNull();

    expect(await remoteTest('app', 'mini', { slot: false }).outcome).toMatchObject({
      failure: expect.stringContaining('a test slot, queue position 2 of 2'),
      busy: true,
    });
  } finally {
    older.close();
  }
});

test('an answer that comes after --wait ran out starts nothing', async () => {
  let asked = 0;
  await worker('mini', undefined, {
    area: async () => {
      if (asked++ === 0) return { waiting: 'a test slot' };
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { waiting: null };
    },
  });

  expect(await remoteTest('app', 'mini', { slot: true, ceilingMs: 600 }).outcome).toMatchObject({
    failure: expect.stringMatching(/^mini: waited .* for a test slot$/),
    busy: true,
  });
});

test.each([
  ['a missing tool on a busy checkout', { area: 'busy', declined: 'cargo not on PATH' }, 'cargo not on PATH'],
  ['a disk that filled before the upload', { area: 'cold', declined: null }, 'declines the upload'],
  ['a disk that filled during the upload', { area: 'cold', declined: null }, 'declines the test run'],
])('%s refuses the run at once and does not count as busy', async (_, offer, reason) => {
  if (reason === 'declines the upload') mkdirSync(join(scratch, 'areas'));
  await worker('mini', offer, { minFreeBytes: Number.MAX_SAFE_INTEGER });

  const outcome = await remoteTest('app', 'mini', { slot: true }).outcome;

  expect(outcome).toMatchObject({ failure: expect.stringContaining(reason) });
  expect(outcome).not.toHaveProperty('busy');
});

test('remote-only takes a machine with a free slot before it waits for a busy one', async () => {
  await worker('full', { area: 'cold', waits: true, declined: 'all 1 test slots busy' });
  await worker('mini');

  expect(await remoteTest('app', 'remote-only', { slot: true }).outcome).toMatchObject({ exit: 0, machine: 'mini' });
});

test('a build waits for a build slot there, not for a test slot', async () => {
  await worker('mini');
  held = tryAcquireTestSlot({ max: 1 });
  const slot = tryAcquireBuildSlot({ max: 1 });
  const build = remoteTest('app', 'mini', { slot: true }, { slot: 'build' });
  await vi.waitUntil(() => build.notes.some((note) => note.includes('a build slot, queue position 1 of 1')), 20_000);

  releaseBuildSlot(slot);

  expect(await build.outcome).toMatchObject({ exit: 0, machine: 'mini' });
}, 60_000);

test('a machine disabled for builds takes a build only when it is named', async () => {
  await worker('mini');
  const config = join(scratch, 'home', 'config.json');
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...settings, remote: { machines: ['mini'], buildPoolDisabled: ['mini'] } }));

  expect(await remoteTest('app', 'remote-only', { slot: true }, { slot: 'build' }).outcome).toMatchObject({
    failure: expect.stringContaining('enabled for builds'),
  });
  expect(await remoteTest('named', 'mini', { slot: true }, { slot: 'build' }).outcome).toMatchObject({ exit: 0 });
});

test('a worker that knows only test slots is refused for a build', async () => {
  await worker('mini', { area: 'cold', waits: true, declined: 'all 1 test slots busy' });

  expect(await remoteTest('app', 'mini', { slot: true }, { slot: 'build' }).outcome).toEqual({
    failure: 'mini: its Stim cannot take a stim build; update Stim there',
  });
});

test.skipIf(process.platform === 'win32')(
  'a build whose connection dropped keeps its slot until its process exits',
  async () => {
    const file = (name: string) => join(scratch, name);
    await worker('mini', undefined, {
      run: `import { existsSync, writeFileSync } from 'node:fs';
process.on('SIGTERM', () => writeFileSync(${JSON.stringify(file('stopping'))}, ''));
writeFileSync(${JSON.stringify(file('started'))}, '');
while (!existsSync(${JSON.stringify(file('go'))})) await new Promise((resolve) => setTimeout(resolve, 20));`,
    });
    const next = (name: string) => remoteTest(name, 'mini', { slot: true, ceilingMs: 0 }, { slot: 'build' }).outcome;
    const dropped = next('first');
    await vi.waitUntil(() => existsSync(file('started')), 20_000);

    for (const server of servers) for (const client of server.clients) client.terminate();
    expect(await dropped).toMatchObject({ exit: 1 });
    await vi.waitUntil(() => existsSync(file('stopping')), 20_000);

    expect(await next('second')).toMatchObject({ failure: expect.stringContaining('1 build slot'), busy: true });
    writeFileSync(file('go'), '');
    await Promise.all(jobs);
    expect(await next('third')).toMatchObject({ exit: 0 });
  },
  60_000,
);
