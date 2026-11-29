import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { connect, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { withAmbientContext } from '@stim-cli/core';
import { readClaimSet } from '@stim-cli/core/ownership-claim';
import {
  daemonSnapshotFile,
  isJsonObject,
  maintenanceDir,
  readGcLog,
  stimdClaimRoot,
  stimdSocket,
} from '@stim-cli/core/state';
import { createStim } from '../api.ts';
import { maintenanceStatus } from '../stimd/passes/status.ts';
import { runGc } from '../commands/gc.ts';
import { runGcThroughStimd, stimdBuildId } from '../daemon/client.ts';
import { inspectProcessIdentity } from '../process-identity.ts';
import { killStimdUnder } from '../../../../vitest.kill-run-processes.ts';
import { testContext } from './_context.ts';
import { pendingItemTrash, stageItemTrash } from '../workspace/item-trash.ts';

const opened = vi.hoisted(() => new Set<Socket>());
const refusal = vi.hoisted(() => ({ after: -1, refused: false }));
vi.mock('node:net', async (original) => {
  const actual = await original<typeof import('node:net')>();
  return {
    ...actual,
    connect: (...args: Parameters<typeof actual.connect>) => {
      const refuse = refusal.after === 0;
      if (refusal.after >= 0) refusal.after--;
      if (refuse) refusal.refused = true;
      const socket = refuse ? actual.connect({ path: `${String(args[0])}.missing` }) : actual.connect(...args);
      opened.add(socket);
      socket.once('close', () => opened.delete(socket));
      return socket;
    },
  };
});

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-gc-stimd-')));
});
afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(refusal, { after: -1, refused: false });
  killStimdUnder(scratch);
  rmSync(scratch, { recursive: true, force: true });
});

/** A home with daemon.mode off and one registered cache, and a PATH whose `du` is `du` when given. */
function fixture(du?: string) {
  const root = join(scratch, 'app');
  const home = join(scratch, 'home');
  const cache = join(home, 'cache');
  const bin = join(scratch, 'bin');
  mkdirSync(root);
  mkdirSync(cache, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ daemon: { mode: 'off' } }));
  mkdirSync(join(home, 'maintenance'));
  writeFileSync(join(home, 'maintenance', 'disk-reserve'), Buffer.alloc(1024 * 1024));
  writeFileSync(
    join(home, 'caches.json'),
    JSON.stringify({ version: 1, caches: [{ name: 'fixture', dir: cache, prune: 'entries' }] }),
  );
  writeFileSync(join(cache, 'artifact'), 'cached');
  if (du) {
    writeFileSync(join(bin, 'du'), `#!/bin/sh\n${du}\n`);
    chmodSync(join(bin, 'du'), 0o755);
  }
  vi.stubEnv('STIM_HOME', home);
  const env = {
    ...process.env,
    HOME: scratch,
    STIM_HOME: home,
    STIM_ENGINE_ROOT: join(home, 'engine'),
    PATH: [bin, process.env.PATH].join(delimiter),
  };
  return { root, home, cache, env };
}

const stimdOwner = () => readClaimSet(stimdClaimRoot()).live[0]?.owner;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Starts an acting gc at critical on stimd whose size walk records its pid and waits until `go` exists, through the
 * API's `collectGarbage` when `report` is set, whose 60 s report budget then runs out when `expire` is called.
 */
async function heldGc(controller: AbortController, report = false, single = false, mode: 'off' | 'on' = 'off') {
  const marker = join(scratch, 'du.pid');
  const go = join(scratch, 'go');
  const item = fixture(`echo $$ > '${marker}'\nwhile [ ! -f '${go}' ]; do sleep 0.1; done\nexec /usr/bin/du "$@"`);
  if (mode === 'on') writeFileSync(join(item.home, 'config.json'), JSON.stringify({ daemon: { mode: 'on' } }));
  const env = mode === 'on' ? { ...item.env, CI: undefined, STIM_DAEMON: 'on' } : item.env;
  const operation = testContext({
    home: item.home,
    projectRoot: item.root,
    cwd: item.root,
    env,
    signal: controller.signal,
  });
  const realSetTimeout = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  const budget = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...rest) => {
    if (!report || ms !== 60_000 || expire) return realSetTimeout(callback, ms, ...rest);
    expire = () => callback();
    return realSetTimeout(() => {}, 2 ** 30);
  });
  const client = createStim({ projectRoot: item.root, home: item.home, env });
  const gc = single
    ? client.deleteGarbageItem({ item: { kind: 'cache', dir: item.cache }, signal: controller.signal })
    : report
      ? client.collectGarbage({ pressure: 'critical', signal: controller.signal })
      : withAmbientContext(operation, () =>
          runGcThroughStimd({ level: 'critical', client: 'manual' }, operation, () => {}),
        );
  void gc.catch(() => {});
  await vi
    .waitFor(
      () => {
        if (!existsSync(marker)) throw new Error('the pass has not reached its size walk');
      },
      { timeout: 20_000, interval: 100 },
    )
    .finally(() => budget.mockRestore());
  return { item, gc, go, expire, du: Number(readFileSync(marker, 'utf8')) };
}

describe.skipIf(process.platform === 'win32')('gc on stimd', () => {
  test('an off-mode drain retains a second directory handoff queued while its remover is held', async () => {
    const item = fixture("printf '1\\t.\\n'");
    const payload = join(item.cache, 'artifact');
    rmSync(payload);
    mkdirSync(payload);
    writeFileSync(join(payload, 'data'), 'first');
    const marker = join(scratch, 'rm.pid');
    const go = join(scratch, 'rm.go');
    const rm = join(scratch, 'bin', 'rm');
    writeFileSync(
      rm,
      `#!/bin/sh\necho $$ > '${marker}'\nwhile [ ! -f '${go}' ]; do sleep 0.1; done\nexec /bin/rm "$@"\n`,
    );
    chmodSync(rm, 0o755);
    const client = createStim({ projectRoot: item.root, home: item.home, env: item.env });
    let second: ReturnType<typeof client.deleteGarbageItem> | undefined;
    const writes = vi.spyOn(Socket.prototype, 'write');
    try {
      const first = await client.deleteGarbageItem({ item: { kind: 'cache', dir: item.cache } });
      expect(first.results).toMatchObject([{ status: 'pending' }]);
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 20_000 });
      mkdirSync(payload);
      writeFileSync(join(payload, 'data'), 'second');
      writes.mockClear();
      second = client.deleteGarbageItem({ item: { kind: 'cache', dir: item.cache } });
      void second.catch(() => {});
      await vi.waitFor(() =>
        expect(writes.mock.calls.some(([chunk]) => typeof chunk === 'string' && chunk.includes('"op":"gc.run"'))).toBe(
          true,
        ),
      );
      writes.mockRestore();
      writeFileSync(go, 'go');
      expect((await second).results).toMatchObject([{ status: 'pending' }]);
      await vi.waitFor(
        async () => {
          expect(await pendingItemTrash()).toEqual({ count: 0, bytes: 0 });
          expect(stimdOwner()).toBeUndefined();
        },
        { timeout: 20_000, interval: 100 },
      );
    } finally {
      writes.mockRestore();
      writeFileSync(go, 'go');
      await second;
    }
  }, 45_000);
  test.each(['new handoff', 'restart recovery', 'shutdown'] as const)(
    'an off-mode %s drain survives the requester and owns its remover until completion',
    async (mode) => {
      const item = fixture("printf '1\\t.\\n'");
      rmSync(join(item.cache, 'artifact'));
      mkdirSync(join(item.cache, 'artifact'));
      writeFileSync(join(item.cache, 'artifact', 'data'), 'cached');
      const marker = join(scratch, 'rm.pid');
      const go = join(scratch, 'rm.go');
      const rm = join(scratch, 'bin', 'rm');
      writeFileSync(
        rm,
        `#!/bin/sh\necho $$ > '${marker}'\nwhile [ ! -f '${go}' ]; do sleep 0.1; done\nexec /bin/rm "$@"\n`,
      );
      chmodSync(rm, 0o755);
      const client = createStim({ projectRoot: item.root, home: item.home, env: item.env });
      const stop = new AbortController();
      let request: Promise<unknown> | undefined;
      try {
        let result: unknown;
        if (mode === 'restart recovery') {
          result = {
            staged: await stageItemTrash(join(item.cache, 'artifact'), 1024, { kind: 'cache', id: item.cache }),
          };
          request = client.deleteGarbageItem({ item: { kind: 'archive', id: 'missing' } }).catch(() => undefined);
        } else {
          result = await client.deleteGarbageItem({
            item: { kind: 'cache', dir: item.cache },
            signal: stop.signal,
          });
        }
        expect(result).toMatchObject(
          mode === 'restart recovery' ? { staged: true } : { results: [{ status: 'pending', bytes: 1024 }] },
        );
        await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 20_000 });
        stop.abort();
        const owner = stimdOwner();
        const remover = Number(readFileSync(marker, 'utf8'));
        expect(owner).toBeDefined();
        expect(alive(remover)).toBe(true);
        expect(await pendingItemTrash()).toEqual({ count: 1, bytes: 1024 });
        expect(readGcLog().filter((record) => 'status' in record && record.status === 'done')).toEqual([]);
        expect(existsSync(join(item.cache, 'artifact'))).toBe(false);
        if (mode === 'shutdown') {
          if (!owner) throw new Error('the owned daemon disappeared before shutdown');
          process.kill(owner.pid, 'SIGTERM');
        } else writeFileSync(go, 'go');
        await request;
        await vi.waitFor(
          async () => {
            expect(await pendingItemTrash()).toEqual(
              mode === 'shutdown' ? { count: 1, bytes: 1024 } : { count: 0, bytes: 0 },
            );
            expect(stimdOwner()).toBeUndefined();
            expect(alive(remover)).toBe(false);
          },
          { timeout: 20_000, interval: 100 },
        );
      } finally {
        writeFileSync(go, 'go');
        await request;
      }
    },
    45_000,
  );
  test('the first off-mode GC reports live queue state without a completed daemon snapshot', async () => {
    const { item, gc, go } = await heldGc(new AbortController());
    rmSync(daemonSnapshotFile(), { force: true });
    expect(maintenanceStatus()).toMatchObject({ running: { trigger: 'manual' }, queued: 0 });
    expect(maintenanceStatus()).not.toHaveProperty('claim');
    writeFileSync(
      daemonSnapshotFile(),
      JSON.stringify({
        version: 1,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        tickAt: new Date().toISOString(),
        intervalMs: 60_000,
        history: { source: 'fallback', reason: 'fixture history' },
      }),
    );
    expect(maintenanceStatus()).toMatchObject({
      running: { trigger: 'manual' },
      queued: 0,
      history: { source: 'fallback', reason: 'fixture history' },
    });
    const operation = testContext({ home: item.home, projectRoot: item.root, cwd: item.root, env: item.env });
    const queued = withAmbientContext(operation, () =>
      runGcThroughStimd({ item: { kind: 'cache', dir: item.cache }, client: 'desktop' }, operation),
    );
    await vi.waitFor(() => expect(maintenanceStatus().queued).toBe(1), { timeout: 10_000 });
    writeFileSync(go, '');
    await Promise.all([gc, queued]);
    await vi.waitFor(() => expect(maintenanceStatus()).toMatchObject({ running: null, queued: 0 }), {
      timeout: 10_000,
    });
  }, 45_000);

  test.each(['off', 'report'] as const)(
    'an explicit item runs on stimd with daemon mode %s',
    async (mode) => {
      const item = fixture();
      writeFileSync(join(item.home, 'config.json'), JSON.stringify({ daemon: { mode } }));
      const result = await createStim({ projectRoot: item.root, home: item.home, env: item.env }).deleteGarbageItem({
        item: { kind: 'cache', dir: item.cache },
      });
      expect(result.exitCode).toBe(0);
      expect(result.results).toMatchObject([{ kind: 'cache', status: 'done', id: item.cache }]);
      expect(existsSync(join(item.cache, 'artifact'))).toBe(false);
      if (mode === 'off')
        await vi.waitFor(
          () => {
            if (stimdOwner()) throw new Error('the stimd still holds the home');
          },
          { timeout: 20_000, interval: 200 },
        );
    },
    45_000,
  );

  test('headroom in off mode starts no daemon and leaves its cache alone', async () => {
    const item = fixture();
    const operation = testContext({ home: item.home, cwd: item.root, env: { ...item.env, STIM_DAEMON: 'off' } });
    const result = await runGcThroughStimd(
      {
        headroom: {
          device: statSync(item.home).dev,
          freeMb: 1e12,
          protectedRoot: item.root,
          deadline: Date.now() + 60_000,
        },
      },
      operation,
      operation.signal,
    );
    expect(result).toEqual({ headroom: true });
    expect(stimdOwner()).toBeUndefined();
    expect(readFileSync(join(item.cache, 'artifact'), 'utf8')).toBe('cached');
  });

  test('headroom on a report-mode owner remains nonacting', async () => {
    const item = fixture();
    writeFileSync(join(item.home, 'config.json'), JSON.stringify({ daemon: { mode: 'report' } }));
    const operation = testContext({
      home: item.home,
      cwd: item.root,
      env: { ...item.env, CI: undefined, STIM_DAEMON: 'report' },
    });
    const result = await runGcThroughStimd(
      {
        headroom: {
          device: statSync(item.home).dev,
          freeMb: 1e12,
          protectedRoot: item.root,
          deadline: Date.now() + 60_000,
        },
      },
      operation,
      operation.signal,
    );
    expect(result).toEqual({ headroom: true });
    expect(stimdOwner()?.pid).toEqual(expect.any(Number));
    expect(stimdOwner()?.pid).not.toBe(process.pid);
    expect(readFileSync(join(item.cache, 'artifact'), 'utf8')).toBe('cached');
  }, 30_000);

  test('an expired queued headroom request leaves the running GC and owner healthy', async () => {
    const { item, gc, go } = await heldGc(new AbortController(), false, false, 'on');
    const operation = testContext({
      home: item.home,
      cwd: item.root,
      env: { ...item.env, CI: undefined, STIM_DAEMON: 'on' },
    });
    await expect(
      runGcThroughStimd(
        {
          headroom: {
            device: statSync(item.home).dev,
            freeMb: 1e12,
            protectedRoot: item.root,
            deadline: Date.now() + 100,
          },
        },
        operation,
        operation.signal,
      ),
    ).rejects.toThrow(/abort/i);
    expect(existsSync(join(item.cache, 'artifact'))).toBe(true);
    writeFileSync(go, 'continue');
    await gc;
    expect(existsSync(join(item.cache, 'artifact'))).toBe(false);
    await expect(
      runGcThroughStimd(
        {
          headroom: {
            device: statSync(item.home).dev,
            freeMb: 0,
            protectedRoot: item.root,
            deadline: Date.now() + 60_000,
          },
        },
        operation,
        operation.signal,
      ),
    ).resolves.toEqual({ headroom: true });
  }, 30_000);

  test('an acting gc starts a stimd under daemon.mode off, which runs the pass and exits after it', async () => {
    const item = fixture();
    let owner: ReturnType<typeof stimdOwner>;
    const result = await createStim({
      projectRoot: item.root,
      home: item.home,
      env: item.env,
      onProgress: () => {
        owner ??= stimdOwner();
      },
    }).collectGarbage({ pressure: 'critical' });
    expect(result.report).toMatchObject({ mode: 'delete', level: 'critical' });
    expect(result.report).not.toHaveProperty('joined');
    expect(existsSync(join(item.cache, 'artifact'))).toBe(false);
    if (!owner) throw new Error('No stimd held the home while the pass ran');
    expect(owner.pid).not.toBe(process.pid);
    const ran = owner;
    await vi.waitFor(
      () => {
        if (inspectProcessIdentity(ran) === 'same') throw new Error('the stimd still runs');
      },
      { timeout: 20_000, interval: 200 },
    );
  }, 45_000);

  test("an acting gc --json prints one payload on stdout and the stimd pass's progress on stderr", async () => {
    const item = fixture();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const operation = testContext({
      home: item.home,
      projectRoot: item.root,
      cwd: item.root,
      env: item.env,
      output: (stream, text) => void (stream === 'stdout' ? stdout : stderr).push(text),
    });
    const log = vi.spyOn(console, 'log').mockImplementation((...args) => void stdout.push(args.join(' ')));
    const error = vi.spyOn(console, 'error').mockImplementation((...args) => void stderr.push(args.join(' ')));
    try {
      await withAmbientContext(operation, () => runGc({ pressure: 'critical', json: true }, { operation }));
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({ mode: 'delete', level: 'critical' });
    expect(stderr.join('')).toMatch(/^ {2}measure /m);
  }, 45_000);

  test('stimd sends a pass no progress lines when the client did not ask for them', async () => {
    const item = fixture();
    writeFileSync(join(item.home, 'config.json'), JSON.stringify({ daemon: { mode: 'on' } }));
    const env = { ...item.env, CI: undefined, STIM_DAEMON: 'on' };
    await createStim({ projectRoot: item.root, home: item.home, env }).collectGarbage({ pressure: 'normal' });
    const ops: unknown[] = [];
    await vi.waitFor(
      async () => {
        const socket = connect(stimdSocket(item.home));
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => void (buffer += chunk));
        socket.on('error', () => {});
        socket.write(
          [
            { kind: 'cli', build: stimdBuildId() },
            { op: 'gc.run', params: { level: 'critical', client: 'manual', cwd: item.root } },
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        await once(socket, 'close');
        ops.length = 0;
        for (const line of buffer.split('\n').filter(Boolean)) {
          const message: unknown = JSON.parse(line);
          ops.push(isJsonObject(message) ? message.op : undefined);
        }
        if (!ops.includes('gc.done')) throw new Error(`stimd answered ${JSON.stringify(ops)}`);
      },
      { timeout: 20_000, interval: 250 },
    );
    expect(ops).not.toContain('gc.output');
  }, 45_000);

  test('a refused GC connection after hello restores the reserve before any pass starts', async () => {
    const item = fixture();
    writeFileSync(join(item.home, 'config.json'), JSON.stringify({ daemon: { mode: 'on' } }));
    await createStim({ projectRoot: item.root, home: item.home, env: item.env }).collectGarbage({ pressure: 'normal' });
    const operation = testContext({ home: item.home, projectRoot: item.root, cwd: item.root, env: item.env });
    refusal.after = 2;
    await expect(
      withAmbientContext(operation, () =>
        runGcThroughStimd({ level: 'critical', client: 'manual' }, operation, () => {}),
      ),
    ).rejects.toMatchObject({ code: 'STIM_DAEMON_UNAVAILABLE' });
    expect(refusal.refused).toBe(true);
    expect(readFileSync(join(maintenanceDir(), 'disk-reserve')).length).toBe(1024 * 1024);
    expect(readFileSync(join(item.cache, 'artifact'), 'utf8')).toBe('cached');
  }, 45_000);

  test("a pass's native child stops when its only requester leaves", async () => {
    const controller = new AbortController();
    const { item, gc, du } = await heldGc(controller);
    try {
      controller.abort();
      await expect(gc).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(
        () => {
          if (alive(du)) throw new Error('the size walk still runs');
        },
        { timeout: 20_000, interval: 100 },
      );
      expect(readFileSync(join(item.cache, 'artifact'), 'utf8')).toBe('cached');
    } finally {
      if (alive(du)) process.kill(du, 'SIGKILL');
    }
  }, 45_000);

  test.each(['cancel', 'timeout'] as const)(
    'an item %s stops its native read and retains the cache',
    async (reason) => {
      const controller = new AbortController();
      const { item, gc, expire, du } = await heldGc(controller, reason === 'timeout', true);
      try {
        if (reason === 'timeout') {
          if (!expire) throw new Error('the item set no report budget');
          expire();
        } else controller.abort();
        await expect(gc).rejects.toMatchObject(
          reason === 'timeout' ? { code: 'STIM_REPORT_TIMEOUT' } : { code: 'STIM_CANCELLED' },
        );
        await vi.waitFor(
          () => {
            if (alive(du) || stimdOwner())
              throw new Error(`the item still runs: du=${alive(du)}, owner=${stimdOwner()?.pid ?? 'none'}`);
          },
          { timeout: 20_000, interval: 100 },
        );
        expect(readFileSync(join(item.cache, 'artifact'), 'utf8')).toBe('cached');
      } finally {
        if (alive(du)) process.kill(du, 'SIGKILL');
      }
    },
    45_000,
  );

  test('a collectGarbage report that ran out of budget leaves the stimd it started and its pass running once the caller closes its sockets', async () => {
    const controller = new AbortController();
    const { item, gc, go, expire, du } = await heldGc(controller, true);
    try {
      if (!expire) throw new Error('collectGarbage set no report budget');
      expire();
      await expect(gc).rejects.toMatchObject({ code: 'STIM_REPORT_TIMEOUT' });
      expect(existsSync(join(maintenanceDir(), 'disk-reserve'))).toBe(false);
      for (const socket of opened) {
        await Promise.race([once(socket, 'close'), new Promise((done) => setTimeout(done, 1000))]);
        socket.destroy();
      }
      writeFileSync(go, '');
      await vi.waitFor(
        () => {
          if (existsSync(join(item.cache, 'artifact'))) throw new Error('the pass has not deleted the cache');
          expect(readFileSync(join(maintenanceDir(), 'disk-reserve')).length).toBe(1024 * 1024);
        },
        { timeout: 20_000, interval: 200 },
      );
    } finally {
      if (alive(du)) process.kill(du, 'SIGKILL');
    }
  }, 45_000);

  test('a stimd killed during the pass fails gc with the remedy to run it again', async () => {
    const marker = join(scratch, 'du.pid');
    const item = fixture(`echo $$ > '${marker}'\nexec sleep 600`);
    const operation = testContext({ home: item.home, projectRoot: item.root, cwd: item.root, env: item.env });
    const stdout: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args) => void stdout.push(args.join(' ')));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let du: number | undefined;
    try {
      const gc = withAmbientContext(operation, () => runGc({ pressure: 'critical', json: true }, { operation }));
      await vi.waitFor(
        () => {
          if (!existsSync(marker)) throw new Error('the pass has not reached its size walk');
        },
        { timeout: 20_000, interval: 100 },
      );
      du = Number(readFileSync(marker, 'utf8'));
      const owner = stimdOwner();
      if (!owner) throw new Error('No stimd holds the home');
      process.kill(owner.pid, 'SIGKILL');
      await gc;
    } finally {
      log.mockRestore();
      error.mockRestore();
      if (du) process.kill(du, 'SIGKILL');
    }
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(JSON.parse(stdout[0] ?? '')).toMatchObject({
      code: 'STIM_DAEMON_UNAVAILABLE',
      message: expect.stringContaining('stopped while this command was running'),
      remedy: expect.stringContaining('Run the command again'),
    });
    expect(readFileSync(join(item.cache, 'artifact'), 'utf8')).toBe('cached');
  }, 45_000);
});
