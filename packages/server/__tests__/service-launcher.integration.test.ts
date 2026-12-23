import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchHealth } from '../src/service.ts';
import { renderLaunchScript } from '../src/service-plist.ts';

const LAUNCHER = fileURLToPath(new URL('../src/service-launcher.ts', import.meta.url));

// Real processes and FIFOs: opening a FIFO with no writer blocks in the kernel and ends on a signal, as an open that
// macOS holds for a Removable Volumes check does.
describe.skipIf(process.platform === 'win32')('a service whose Stim home does not answer reads', () => {
  let dir: string;
  let home: string;
  let port: number;
  let job: ChildProcess;

  const freePort = async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    server.close();
    return typeof address === 'object' && address ? address.port : 0;
  };
  const engine = (name: string) => join(home, 'engine', name);
  const put = (path: string, text: string) => {
    writeFileSync(`${path}.new`, text, { mode: 0o755 });
    renameSync(`${path}.new`, path);
  };
  const block = (path: string) => {
    rmSync(path, { force: true });
    execFileSync('mkfifo', [path]);
  };
  const shim = () => `#!/bin/sh\nexec '${process.execPath}' '${join(dir, 'server.mjs')}' "$@"\n`;
  const start = (restartMs = 600_000) => {
    const launch = join(dir, 'launch');
    writeFileSync(launch, renderLaunchScript(process.execPath, LAUNCHER, { probeMs: 1500, retryMs: 200, restartMs }), {
      mode: 0o755,
    });
    job = spawn(launch, [engine('bin/stimd'), '--service', '--port', String(port)], {
      env: {
        ...process.env,
        STIM_HOME: home,
        STIM_HOST_EXECUTABLE: '/x/Stim Host.app/Contents/MacOS/stim-host',
      },
      stdio: 'ignore',
    });
  };
  const state = async (wanted: string) => {
    for (;;) {
      const health = await fetchHealth(port);
      if (health?.startup?.state === wanted) return health;
      await new Promise((done) => setTimeout(done, 50));
    }
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'stim-launcher-'));
    home = join(dir, 'home');
    port = await freePort();
    mkdirSync(engine('bin'), { recursive: true });
    put(engine('current.json'), '{}');
    put(engine('bin/stimd'), shim());
    writeFileSync(
      join(dir, 'server.mjs'),
      `import { createServer } from 'node:http';
createServer((request, response) => response.end(JSON.stringify({ server: 'stim-server', version: '1.0.0', pid: process.pid, args: process.argv.slice(2), startup: { state: 'ready' } }))).listen(${port}, '127.0.0.1');`,
    );
  });
  afterEach(async () => {
    if (job.exitCode === null && job.signalCode === null) {
      job.kill('SIGTERM');
      await once(job, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['bin/stimd', 'current.json'])(
    'answers its port as degraded while the open of %s never returns, then becomes the server by itself',
    async (name) => {
      block(engine(name));
      start();
      const degraded = await state('degraded');
      expect(degraded.stimHome).toBe(home);
      expect(degraded.startup).toMatchObject({
        cause: 'home-unreadable',
        reason: expect.stringMatching(/macOS has not let Stim Host read .*Full Disk Access/),
      });
      const proxied = await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'x-forwarded-for': '100.64.0.2' } });
      expect(proxied.status).toBe(503);
      expect(await proxied.json()).toEqual({ startup: { state: 'degraded', cause: 'home-unreadable' } });

      put(engine(name), name === 'bin/stimd' ? shim() : '{}');
      expect(await state('ready')).toMatchObject({ pid: job.pid, args: ['--service', '--port', String(port)] });
    },
    30_000,
  );

  it('leaves its port to a stimd of the same home that can read it, and to no other home', async () => {
    block(engine('bin/stimd'));
    start();
    await state('degraded');
    const release = (stimHome: string) =>
      fetch(`http://127.0.0.1:${port}/yield`, { method: 'POST', headers: { 'x-stim-home': stimHome } });
    expect((await release('/another/home')).status).toBe(503);
    expect((await release(home)).status).toBe(200);
    const taker = createServer().listen(port, '127.0.0.1');
    await once(taker, 'listening');
    taker.close();
  }, 30_000);

  it('ends a blocked job after its restart time without starting the engine, so launchd starts a new Stim Host', async () => {
    block(engine('bin/stimd'));
    start(100);
    expect(await once(job, 'exit')).toEqual([0, null]);
  }, 30_000);
});
