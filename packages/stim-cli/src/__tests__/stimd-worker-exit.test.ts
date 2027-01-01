import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { startKitWorker } from '../kit-host.ts';
import { endStimdWorkers } from '../stimd/main.ts';
import { trackWorker } from '../stimd/workers.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-worker-exit-'));
  vi.stubEnv('STIM_HOME', home);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test('a worker started while the others end is ended too', async () => {
  const first = trackWorker(new Worker('setInterval(() => {}, 1000);', { eval: true }));
  await once(first, 'online');
  let late: Worker | undefined;
  let lateExited = false;
  first.once('exit', () => {
    late = trackWorker(new Worker('setInterval(() => {}, 1000);', { eval: true }));
    late.once('exit', () => (lateExited = true));
  });
  onTestFinished(() => late?.terminate().then(() => undefined));

  await endStimdWorkers();

  expect(late).toBeDefined();
  expect(lateExited).toBe(true);
});

test('a plugin worker that is still loading is ended with the stimd workers', async () => {
  const module = join(home, 'plugin.mjs');
  writeFileSync(module, 'await new Promise(() => setInterval(() => {}, 1000));');
  const started = startKitWorker({ href: pathToFileURL(module).href, factory: 'create', env: {} });

  await endStimdWorkers();

  await expect(started).resolves.toEqual({ unavailable: expect.stringContaining('the worker exited with code') });
});

test('a stimd whose worker thread cannot exit after its shutdown ends itself within 30 awake seconds', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const blocked = trackWorker(new Worker('setInterval(() => {}, 1000);', { eval: true }));
  await once(blocked, 'online');
  const { terminate } = blocked;
  blocked.terminate = () => new Promise<number>(() => {});
  onTestFinished(() => terminate.call(blocked).then(() => undefined));

  const ended = endStimdWorkers();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  await ended;

  expect(kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
  const records = readFileSync(join(home, 'daemon', 'daemon.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records).toContainEqual(
    expect.objectContaining({ event: 'daemon_shutdown_timeout', waiting: ['the worker threads'] }),
  );
});
