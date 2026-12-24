import { spawnSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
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
    mkdirSync(storage, { recursive: true });
    expect(spawnSync('mkfifo', [marker]).status).toBe(0);
    mkdirSync(join(root, 'home'), { recursive: true });
    writeFileSync(join(root, 'home', 'config.json'), JSON.stringify({ storage: { dir: disk } }));

    const port = await start();
    for (let i = 0; i < 20; i++) {
      const { status, body } = await get(port);
      expect(status).toBe(200);
      expect(body).toMatchObject({
        startup: { state: 'ready' },
        storage: { dir: disk, problem: expect.any(String) },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // Ending the held read of the marker, as an answered dialog does, lets the check that is out finish.
    await vi.waitFor(() => {
      const writer = openSync(marker, constants.O_WRONLY | constants.O_NONBLOCK);
      writeSync(writer, '{}');
      closeSync(writer);
    }, 5000);
    await vi.waitFor(
      async () => expect((await get(port)).body).toMatchObject({ storage: { dir: disk, problem: null } }),
      { timeout: 10_000, interval: 50 },
    );
  },
  30_000,
);
