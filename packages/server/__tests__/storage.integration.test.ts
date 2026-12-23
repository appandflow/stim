import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BuildWorkerRoot } from '../src/build.ts';
import { root, start } from './server-harness.ts';

const get = async (port: number) => {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  const body: unknown = await response.json();
  return { status: response.status, body };
};

// A FIFO without a writer holds a read as macOS holds one of a volume until a person answers its dialog.
test.skipIf(process.platform === 'win32')(
  'the server is ready and answers while reads of the storage directory never return, then uses it again',
  async () => {
    const disk = join(root, 'disk');
    const storage = join(disk, 'stim-storage');
    const marker = join(storage, 'stim-storage.json');
    mkdirSync(join(storage, 'build-worker'), { recursive: true });
    expect(spawnSync('mkfifo', [marker]).status).toBe(0);
    mkdirSync(join(root, 'home'), { recursive: true });
    writeFileSync(join(root, 'home', 'config.json'), JSON.stringify({ storage: { dir: disk } }));

    const port = await start({ buildLimits: { daemonSweepMs: 20 } });
    for (let i = 0; i < 20; i++) {
      const { status, body } = await get(port);
      expect(status).toBe(200);
      expect(body).toMatchObject({
        startup: { state: 'ready' },
        workerRoot: null,
        storage: { dir: disk, problem: expect.any(String) },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // Ending the held read of the marker, as an answered dialog does, lets the check that is out finish.
    writeFileSync(marker, '{}');
    await vi.waitFor(
      async () => expect((await get(port)).body).toMatchObject({ storage: { dir: disk, problem: null } }),
      { timeout: 10_000, interval: 50 },
    );
  },
  30_000,
);

test.skipIf(process.platform === 'win32')(
  'the worker root takes no build and reads nothing while the storage directory does not answer',
  async () => {
    const disk = join(root, 'disk');
    const storage = join(disk, 'stim-storage');
    const marker = join(storage, 'stim-storage.json');
    const handoffs = join(storage, 'build-worker', 'client', 'handoffs');
    const handoff = join(handoffs, `${'a'.repeat(64)}.json`);
    mkdirSync(handoffs, { recursive: true });
    expect(spawnSync('mkfifo', [marker, handoff]).status).toBe(0);
    mkdirSync(join(root, 'home'), { recursive: true });
    writeFileSync(join(root, 'home', 'config.json'), JSON.stringify({ storage: { dir: disk } }));

    const builds = new BuildWorkerRoot({ jobs: () => [], stopJobs: async () => {} });
    try {
      expect(builds.drained).toContain('storage directory that does not answer');
      builds.maintainAreas();
      expect(builds.takeBundle('a'.repeat(64), '', () => true)).toContain('does not answer');

      rmSync(handoff);
      writeFileSync(marker, '{}');
      await vi.waitFor(() => expect(builds.drained).toBeNull(), { timeout: 10_000, interval: 20 });
    } finally {
      await builds.close();
    }
  },
);
