import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readClaimSet } from '@stim-cli/core/ownership-claim';
import { stimBuildId, stimdRunDir, stimdSocket } from '@stim-cli/core/state';
import { machineCopy } from './fixtures/machine-copy.ts';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(PACKAGE, 'dist', 'cli.mjs');

let dir: string;
let home: string;
let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];

const recordPid = (): number | null => {
  try {
    return JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8')).pid;
  } catch {
    return null;
  }
};
const logged = (): { event: string; msg: string; pid?: number; level: string; runId?: string }[] => {
  const file = join(home, 'daemon', 'daemon.ndjson');
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
};
const boots = (): { pid: number; abnormal?: true; reason?: string; cause?: string }[] => {
  try {
    return JSON.parse(readFileSync(join(home, 'run', 'stimd-boots.json'), 'utf8')).boots;
  } catch {
    return [];
  }
};

/** Starts a stimd of this build; `extra` env can make it throw once it runs. */
function start(extra: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn(process.execPath, [cli, '__stimd', '--mode', 'report'], {
    env: { ...env, ...extra },
    stdio: 'ignore',
  });
  children.push(child);
  return child;
}
const bound = (child: ChildProcess) => vi.waitFor(() => expect(recordPid()).toBe(child.pid), { timeout: 20_000 });
const exited = async (child: ChildProcess): Promise<number | null> => {
  if (child.exitCode !== null) return child.exitCode;
  const [code] = await once(child, 'exit');
  return typeof code === 'number' ? code : null;
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-exit-records-')));
  home = join(dir, 'home');
  mkdirSync(home);
  writeFileSync(
    join(dir, 'throw.mjs'),
    `setTimeout(() => {
  if (process.env.STIM_TEST_THROW === 'rejection') Promise.reject(new Error('rejected for the test'));
  else if (process.env.STIM_TEST_THROW === 'refusal')
    throw Object.assign(new Error('refused for the test'), { code: 'socket-refused', remedy: 'none' });
  else throw new Error('thrown for the test');
}, 1500);\n`,
  );
  writeFileSync(
    join(dir, 'wedge.mjs'),
    `import { constants, existsSync, openSync, read, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
const trigger = process.env.STIM_TEST_WEDGE;
const watch = isMainThread && setInterval(() => {
  let pid = 0;
  try {
    pid = JSON.parse(readFileSync(join(process.env.STIM_HOME, 'run', 'stimd.json'), 'utf8')).pid;
  } catch {}
  if (pid !== process.pid || !existsSync(trigger)) return;
  clearInterval(watch);
  const fifo = trigger + '.' + process.pid;
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const fd = openSync(fifo, constants.O_RDWR);
  for (let i = 0; i < Number(process.env.UV_THREADPOOL_SIZE || 4); i++) read(fd, Buffer.alloc(1), 0, 1, null, () => {});
}, 100);
if (watch) watch.unref();\n`,
  );
  writeFileSync(
    join(dir, 'hang.mjs'),
    `import { open } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isMainThread } from 'node:worker_threads';
if (isMainThread && process.argv[2] === '__stimd') {
  const fifo = process.env.STIM_TEST_HANG;
  execFileSync('/usr/bin/mkfifo', [fifo]);
  open(fifo, 'r', () => {});
}\n`,
  );
  env = {
    ...process.env,
    HOME: dir,
    STIM_HOME: home,
    STIM_ENGINE_ROOT: join(dir, 'engine'),
    STIM_DAEMON: 'report',
  };
  delete env.INVOCATION_ID;
});

/** The stimd launchd jobs of `home` that `launchctl` lists. */
function launchdJobs(): string[] {
  if (process.platform !== 'darwin') return [];
  const prefix = `dev.stim.stimd.${createHash('sha256').update(stimdRunDir(home)).digest('hex').slice(0, 12)}.`;
  const listed = spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout;
  return listed.split('\n').filter((line) => line.includes(prefix));
}

/** A tick request, which makes a stimd with a corrupt config fail its tick. */
function tick(child: ChildProcess): void {
  const socket = connect(JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8')).socket);
  socket.on('error', () => {});
  const build = JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8')).build;
  socket.write(`${JSON.stringify({ kind: 'cli', build })}\n${JSON.stringify({ op: 'tick' })}\n`);
  child.once('exit', () => socket.destroy());
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  }
  const leaked = launchdJobs();
  rmSync(dir, { recursive: true, force: true });
  if (leaked.length > 0) throw new Error(`left launchd jobs behind: ${leaked.join('; ')}`);
});

describe.skipIf(process.platform === 'win32')('every stimd exit leaves a record', () => {
  test('a successor logs and counts a predecessor that was killed, and a clean exit leaves no such record', async () => {
    const first = start();
    await bound(first);
    first.kill('SIGKILL');
    await exited(first);
    const second = start();
    await bound(second);
    expect(logged().filter((entry) => entry.event === 'stimd_predecessor_lost')).toMatchObject([
      { level: 'error', pid: first.pid },
    ]);
    expect(boots().filter((boot) => boot.abnormal)).toMatchObject([{ pid: first.pid }]);
    second.kill('SIGTERM');
    expect(await exited(second)).toBe(0);
    const third = start();
    await bound(third);
    await vi.waitFor(() =>
      expect(logged().filter((entry) => entry.event === 'daemon_started' && entry.pid === third.pid)).toHaveLength(1),
    );
    const started = logged().find((entry) => entry.event === 'daemon_started' && entry.pid === third.pid);
    expect(started).toMatchObject({ pid: third.pid, ppid: process.pid, launcher: 'direct' });
    expect(started).toHaveProperty('previousRunId', expect.any(String));
    expect(logged().filter((entry) => entry.event === 'stimd_predecessor_lost')).toHaveLength(1);
  }, 60_000);

  test('SIGHUP ends a detached stimd as SIGTERM does: logged, claims released', async () => {
    const child = start();
    await bound(child);
    child.kill('SIGHUP');
    expect(await exited(child)).toBe(0);
    expect(logged().find((entry) => entry.event === 'daemon_exited')?.msg).toContain('SIGHUP');
    expect(readClaimSet(join(home, 'run', 'stimd')).live).toEqual([]);
    expect(boots().some((boot) => boot.abnormal)).toBe(false);
  }, 60_000);

  test.each(['exception', 'rejection'])(
    'an uncaught %s reaches daemon.ndjson with its stack and counts',
    async (kind) => {
      const child = start({ NODE_OPTIONS: `--import=${join(dir, 'throw.mjs')}`, STIM_TEST_THROW: kind });
      expect(await exited(child)).toBe(1);
      const entry = logged().find((line) => line.event === 'daemon_exited' && line.level === 'error');
      expect(entry?.msg).toContain(kind === 'rejection' ? 'rejected for the test' : 'thrown for the test');
      expect(entry?.msg).toContain('at ');
      expect(boots().filter((boot) => boot.abnormal)).toMatchObject([{ pid: child.pid }]);
    },
    60_000,
  );

  test('the next stim serve starts a working daemon after a net thread crash keeps both claims', async () => {
    const trigger = join(dir, 'crash-net');
    const preload = join(dir, 'crash-net.mjs');
    writeFileSync(trigger, '');
    writeFileSync(
      preload,
      `import { watch } from 'node:fs';
import { workerData } from 'node:worker_threads';
if (workerData?.net) watch(${JSON.stringify(trigger)}, { persistent: false }, () => {
  throw new Error('net thread crashed for the test');
});
`,
    );
    const serve = (extra: NodeJS.ProcessEnv = {}) => {
      const child = spawn(process.execPath, [cli, 'serve', '--port', '0', '--loopback-only'], {
        env: { ...env, TMPDIR: dir, ...extra },
        stdio: 'ignore',
      });
      children.push(child);
      return child;
    };
    const listening = (count: number) =>
      vi.waitFor(() => expect(logged().filter((entry) => entry.event === 'net_started')).toHaveLength(count), {
        timeout: 20_000,
      });
    const first = serve({ NODE_OPTIONS: `--import=${preload}` });
    await bound(first);
    await listening(1);
    writeFileSync(trigger, 'crash');
    expect(await exited(first)).toBe(1);
    expect(logged()).toContainEqual(
      expect.objectContaining({ event: 'net_failed', msg: 'net thread crashed for the test' }),
    );
    const claims = () => ['run/stimd', 'daemon/claim'].map((path) => readClaimSet(join(home, path)));
    for (const claim of claims()) {
      expect(claim.dead).toMatchObject([{ owner: { pid: first.pid } }]);
      expect(claim.unresolved).toEqual([]);
    }

    const next = serve();
    await bound(next);
    await listening(2);
    const listed = spawnSync(process.execPath, [cli, 'share', 'list', '--json'], {
      env: { ...env, TMPDIR: dir },
      encoding: 'utf8',
      timeout: 20_000,
    });
    if (listed.status !== 0) throw new Error(listed.stderr || String(listed.error ?? listed.status));
    expect(JSON.parse(listed.stdout)).toEqual({ shares: [] });
    for (const claim of claims()) {
      expect(claim.live).toMatchObject([{ owner: { pid: next.pid } }]);
      expect(claim.dead).toEqual([]);
    }
    next.kill('SIGTERM');
    expect(await exited(next)).toBe(0);
  }, 60_000);

  test('three abnormal exits with a clean exit between them hold stimd, and status shows the hold', async () => {
    const crash = { NODE_OPTIONS: `--import=${join(dir, 'throw.mjs')}` };
    expect(await exited(start(crash))).toBe(1);
    expect(await exited(start(crash))).toBe(1);
    const clean = start();
    await bound(clean);
    clean.kill('SIGTERM');
    expect(await exited(clean)).toBe(0);
    expect(await exited(start(crash))).toBe(1);

    const held = start();
    expect(await exited(held)).toBe(0);
    expect(logged().some((entry) => entry.event === 'engine_crash_hold')).toBe(true);
    expect(recordPid()).not.toBe(held.pid);

    const status = spawnSync(process.execPath, [cli, 'status', '--json'], { env, encoding: 'utf8' });
    const { daemon } = JSON.parse(status.stdout);
    expect(daemon.crashHold).toMatchObject({ count: 3 });
    expect(daemon.crashHold.remedy).toContain('stim doctor --fix');
    expect(daemon.abnormalExits).toHaveLength(3);
  }, 120_000);

  test('a startup failure after the claim is taken counts as an abnormal boot', async () => {
    mkdirSync(join(home, 'run', 'stimd.json'), { recursive: true });
    const child = start();
    expect(await exited(child)).toBe(1);
    expect(boots().filter((boot) => boot.abnormal)).toMatchObject([{ pid: child.pid }]);
    expect(boots()[0]).toMatchObject({ cause: 'home' });
    expect(boots()[0]?.reason).toContain('cannot listen');
  }, 60_000);

  test('a handover whose successor cannot start logs successor_missing and leaves the marker a client starts a stimd for', async () => {
    const dist = join(machineCopy(PACKAGE, join(dir, 'prefix')), 'dist');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const tool of ['launchctl', 'systemd-run']) {
      writeFileSync(join(bin, tool), '#!/bin/sh\nexit 1\n');
      chmodSync(join(bin, tool), 0o755);
    }
    const old = spawn(process.execPath, [join(dist, 'cli.mjs'), '__stimd', '--mode', 'report'], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}` },
      stdio: 'ignore',
    });
    children.push(old);
    await bound(old);
    const next = `${dist}.next`;
    cpSync(dist, next, { recursive: true });
    appendFileSync(join(next, 'cli.mjs'), "\nthrow new Error('broken update');\n");
    const after = stimBuildId(next, join(dir, 'engine'));
    expect(after).toBeTruthy();
    renameSync(dist, `${dist}.old`);
    renameSync(next, dist);
    const poke = connect(JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8')).socket);
    poke.on('error', () => {});
    poke.write(`${JSON.stringify({ kind: 'cli', build: after })}\n`);
    await vi.waitFor(() => expect(logged().map((entry) => entry.event)).toContain('successor_missing'), {
      timeout: 40_000,
    });
    poke.destroy();
    expect(await exited(old)).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'run', 'successor-missing.json'), 'utf8'))).toMatchObject({
      pid: old.pid,
      reason: expect.stringContaining('did not bind'),
    });
  }, 90_000);

  test.each(['a signal', 'an engine switch'])(
    'a stimd whose main thread has a filesystem call that never returns exits after %s',
    async (cause) => {
      const dist = join(machineCopy(PACKAGE, join(dir, 'prefix')), 'dist');
      const child = spawn(process.execPath, [join(dist, 'cli.mjs'), '__stimd', '--mode', 'report'], {
        env: {
          ...env,
          NODE_OPTIONS: `--import=${join(dir, 'hang.mjs')}`,
          STIM_TEST_HANG: join(dir, 'hang.fifo'),
          UV_THREADPOOL_SIZE: '8',
        },
        stdio: 'ignore',
      });
      children.push(child);
      await bound(child);
      if (cause === 'a signal') child.kill('SIGTERM');
      else {
        const { socket } = JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8'));
        rmSync(dist, { recursive: true, force: true });
        const poke = connect(socket);
        poke.on('error', () => {});
        poke.write(`${JSON.stringify({ kind: 'cli', build: 'bbbbbbbbbbbb', version: '9.9.8' })}\n`);
        await vi.waitUntil(() => logged().some((entry) => entry.event === 'successor_missing'), { timeout: 40_000 });
        poke.destroy();
      }
      await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 15_000 });
      expect(logged().map((entry) => entry.event)).toContain('daemon_exited');
      expect(logged().map((entry) => entry.event)).not.toContain('daemon_shutdown_timeout');
      expect(readClaimSet(join(home, 'run', 'stimd')).live).toEqual([]);
      expect(boots().some((boot) => boot.abnormal)).toBe(false);
    },
    90_000,
  );

  test('a stimd whose build left the disk leaves the home to the next client build once idle', async () => {
    const dist = join(machineCopy(PACKAGE, join(dir, 'prefix')), 'dist');
    const old = spawn(process.execPath, [join(dist, 'cli.mjs'), '__stimd', '--mode', 'report'], {
      env,
      stdio: 'ignore',
    });
    children.push(old);
    await bound(old);
    const socket = JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8')).socket;
    const refusal = await new Promise<string>((done) => {
      const ask = connect(socket);
      let text = '';
      ask.setEncoding('utf8');
      ask.on('data', (chunk: string) => (text += chunk));
      ask.on('close', () => done(text));
      ask.on('error', () => done(text));
      ask.write(`${JSON.stringify({ kind: 'cli', build: 'cccccccccccc', version: '9.9.9' })}\n`);
    });
    expect(JSON.parse(refusal.split('\n')[0] ?? '{}')).toMatchObject({
      op: 'engine-changed',
      cli: join(dist, 'cli.mjs'),
    });
    rmSync(dist, { recursive: true, force: true });
    const poke = connect(JSON.parse(readFileSync(join(home, 'run', 'stimd.json'), 'utf8')).socket);
    poke.on('error', () => {});
    poke.write(`${JSON.stringify({ kind: 'cli', build: 'bbbbbbbbbbbb', version: '9.9.8' })}\n`);
    await vi.waitFor(() => expect(logged().map((entry) => entry.event)).toContain('successor_missing'), {
      timeout: 40_000,
    });
    poke.destroy();
    expect(await exited(old)).toBe(0);
    expect(logged().find((entry) => entry.event === 'successor_missing')).toMatchObject({
      level: 'info',
      msg: expect.stringContaining('no stimd of 9.9.8 (bbbbbbbbbbbb)'),
    });
    expect(JSON.parse(readFileSync(join(home, 'run', 'successor-missing.json'), 'utf8'))).toMatchObject({
      pid: old.pid,
      reason: expect.stringContaining('no longer on disk'),
    });
  }, 90_000);

  test.skipIf(process.platform !== 'darwin')(
    'a stimd whose thread pool takes no work starts a successor and SIGKILLs itself, and the next wedge within the hour only logs',
    async () => {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(bin, 'launchctl'), 0o755);
      const trigger = join(dir, 'wedge');
      const wedging = {
        PATH: `${bin}:${process.env.PATH}`,
        NODE_OPTIONS: `--import=${join(dir, 'wedge.mjs')}`,
        STIM_TEST_WEDGE: trigger,
        STIM_POOL_CHECK_MS: '100',
        UV_THREADPOOL_SIZE: '4',
      };
      const eventsOf = (pid: number | undefined) => {
        const run = logged().find((entry) => entry.event === 'daemon_started' && entry.pid === pid)?.runId;
        return logged()
          .filter((entry) => run && entry.runId === run)
          .map((entry) => entry.event);
      };
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const first = start(wedging);
      await bound(first);
      writeFileSync(trigger, '');
      await exited(first);
      expect(first.signalCode).toBe('SIGKILL');
      rmSync(trigger);
      expect(eventsOf(first.pid)).toEqual(expect.arrayContaining(['daemon_pool_stuck', 'daemon_pool_restart']));
      expect(logged().find((entry) => entry.event === 'daemon_pool_stuck')).toMatchObject({ completed: 0 });
      expect(boots().find((boot) => boot.pid === first.pid)).toMatchObject({
        abnormal: true,
        cause: 'unknown',
        reason: expect.stringContaining('wedged libuv thread pool'),
      });
      let successor = 0;
      try {
        await vi.waitFor(
          () => {
            successor = recordPid() ?? 0;
            expect(successor).not.toBe(first.pid);
            expect(successor).toBeGreaterThan(0);
          },
          { timeout: 20_000 },
        );
        expect(alive(first.pid ?? 0)).toBe(false);
      } finally {
        if (successor > 0 && alive(successor)) process.kill(successor, 'SIGKILL');
      }
      await vi.waitFor(() => expect(alive(successor)).toBe(false));
      const third = start(wedging);
      await bound(third);
      writeFileSync(trigger, '');
      await vi.waitFor(() => expect(eventsOf(third.pid)).toContain('daemon_pool_restart_held'), { timeout: 20_000 });
      expect(logged().find((entry) => entry.event === 'daemon_pool_restart_held')).toMatchObject({
        previous: first.pid,
      });
      expect(third.exitCode).toBeNull();
      expect(third.signalCode).toBeNull();
      expect(recordPid()).toBe(third.pid);
    },
    90_000,
  );

  test('a stimd killed with no record counts only as an unknown cause: three kills hold nothing, five hold with a remedy that blames no build, and an attached stimd is never refused', async () => {
    const kill = async () => {
      const child = start();
      await bound(child);
      child.kill('SIGKILL');
      await exited(child);
    };
    for (let each = 0; each < 3; each++) await kill();
    const fourth = start();
    await bound(fourth);
    expect(logged().some((entry) => entry.event === 'engine_crash_hold')).toBe(false);
    fourth.kill('SIGKILL');
    await exited(fourth);
    const fifth = start();
    await bound(fifth);
    fifth.kill('SIGKILL');
    await exited(fifth);
    expect(boots().filter((boot) => boot.cause === 'unknown')).toHaveLength(4);

    const held = start();
    expect(await exited(held)).toBe(0);
    const hold = logged().find((entry) => entry.event === 'engine_crash_hold');
    expect(hold?.msg).toContain('killed or ran out of memory 5 times');
    expect(hold?.msg).toContain('cause unknown');
    expect(hold?.msg).not.toMatch(/reinstall|downgrade/);

    const attached = spawn(process.execPath, [cli, '__stimd', '--attached', '--no-handover'], {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    children.push(attached);
    await bound(attached);
    await vi.waitFor(() =>
      expect(logged().some((entry) => entry.event === 'daemon_started' && entry.pid === attached.pid)).toBe(true),
    );
    attached.stdin?.end();
    expect(await exited(attached)).toBe(0);
  }, 120_000);

  test('a refusal is no crash: a socket another process answers on never holds stimd', async () => {
    mkdirSync(join(home, 'run'), { recursive: true });
    const occupant = createServer();
    const socketPath = stimdSocket(home);
    mkdirSync(join(socketPath, '..'), { recursive: true });
    await new Promise<void>((done) => occupant.listen(socketPath, done));
    try {
      for (let each = 0; each < 3; each++) expect(await exited(start())).toBe(1);
    } finally {
      occupant.close();
    }
    expect(boots().some((boot) => boot.abnormal)).toBe(false);
    expect(logged().filter((entry) => entry.event === 'startup_refused')).toHaveLength(3);
    const free = start();
    await bound(free);
    expect(logged().some((entry) => entry.event === 'engine_crash_hold')).toBe(false);
  }, 60_000);

  test('a tick that fails on a corrupt config.json exits 1, is a fault of the home, and does not blame the build', async () => {
    writeFileSync(join(home, 'config.json'), '{bad');
    const child = start();
    await bound(child);
    tick(child);
    expect(await exited(child)).toBe(1);
    expect(boots().filter((boot) => boot.abnormal)).toMatchObject([
      { pid: child.pid, cause: 'home', reason: expect.stringContaining('config.json') },
    ]);
  }, 60_000);

  test('an uncaught refusal is no crash: it is not recorded as an exit code, and the next stimd finds no lost predecessor', async () => {
    const refusal = { NODE_OPTIONS: `--import=${join(dir, 'throw.mjs')}`, STIM_TEST_THROW: 'refusal' };
    for (let each = 0; each < 3; each++) expect(await exited(start(refusal))).toBe(1);
    expect(boots().some((boot) => boot.abnormal)).toBe(false);
    const next = start();
    await bound(next);
    expect(logged().some((entry) => entry.event === 'stimd_predecessor_lost')).toBe(false);
    expect(logged().some((entry) => entry.event === 'engine_crash_hold')).toBe(false);
  }, 60_000);
});
