import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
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
