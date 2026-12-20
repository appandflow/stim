import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { CipherState, NoiseTransport } from '@stim-cli/core/noise';
import { NoiseSocket, type RawSocket } from '@stim-cli/core/noise-session';
import { stimBuildId } from '@stim-cli/core/state';

const mocks = vi.hoisted(() => {
  const spawn = vi.fn<(...args: unknown[]) => unknown>();
  const state: { spawn: typeof spawn; rmFailDir: string | null } = { spawn, rmFailDir: null };
  return state;
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: unknown[]) => mocks.spawn(...args) };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: (path: Parameters<typeof actual.rmSync>[0], options?: Parameters<typeof actual.rmSync>[1]) => {
      if (mocks.rmFailDir !== null && String(path) === mocks.rmFailDir) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return actual.rmSync(path, options);
    },
  };
});

import { DEFAULT_BUILD_LIMITS } from '../src/build.ts';
import { OffloadJobs } from '../src/offload-jobs.ts';

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  exited = false;
  killedSignals: Array<string | undefined> = [];

  constructor() {
    super();
    this.stdin.on('finish', () => this.finish(0));
  }

  kill(signal?: string): boolean {
    this.killedSignals.push(signal);
    this.finish(0);
    return true;
  }

  private finish(code: number): void {
    if (this.exited) return;
    this.exited = true;
    queueMicrotask(() => this.emit('close', code));
  }
}

function openSocket(): NoiseSocket {
  const raw = new EventEmitter();
  let readyState = 1;
  const socket: RawSocket = {
    get readyState() {
      return readyState;
    },
    bufferedAmount: 0,
    send() {},
    close() {
      readyState = 3;
    },
    terminate() {
      readyState = 3;
    },
    on(event, listener) {
      return raw.on(event, listener);
    },
    off(event, listener) {
      return raw.off(event, listener);
    },
  };
  const key = Buffer.alloc(32, 1);
  return new NoiseSocket(
    socket,
    new NoiseTransport({
      send: new CipherState(key),
      receive: new CipherState(key),
      maxSendBytes: 1024,
      maxReceiveBytes: 1024,
    }),
    key,
  );
}

const CLIENT = { id: 'client-1', name: 'Laptop' };
const PACKAGE = { name: 'stim.tgz', size: 4, sha256: 'a'.repeat(64) };

let home: string;
let engineRoot: string;
let ownBuild: string;
let counts: number[];
let spawned: FakeChild[];
let jobs: OffloadJobs;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-offload-jobs-'));
  engineRoot = join(home, 'engine');
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_ENGINE_ROOT', engineRoot);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { acceptClientBuilds: true } }));
  const distDir = join(home, 'own', 'dist');
  mkdirSync(distDir, { recursive: true });
  const stimCli = join(distDir, 'cli.mjs');
  writeFileSync(stimCli, '// fake cli fixture\n');
  const id = stimBuildId(distDir, engineRoot);
  if (!id) throw new Error('Failed to compute build id for fixture CLI');
  ownBuild = id;
  counts = [];
  spawned = [];
  mocks.rmFailDir = null;
  mocks.spawn.mockReset();
  mocks.spawn.mockImplementation(() => {
    const child = new FakeChild();
    spawned.push(child);
    return child;
  });
  jobs = new OffloadJobs({
    stimCli,
    machine: 'worker',
    env: () => ({ ...process.env, STIM_HOME: home, STIM_ENGINE_ROOT: engineRoot }),
    limits: DEFAULT_BUILD_LIMITS,
    admit: () => null,
    idle: () => {},
    counted: (count) => counts.push(count),
  });
});

afterEach(async () => {
  mocks.rmFailDir = null;
  await jobs.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function uploadDirs(): string[] {
  if (!existsSync(engineRoot)) return [];
  return readdirSync(engineRoot).filter((entry) => entry.startsWith('.tmp-'));
}

describe('OffloadJobs upload cleanup on socket attach', () => {
  test('starting an installed job on a socket with a pending upload removes the temp upload dir and keeps counted at 1', async () => {
    const socket = openSocket();
    const prepared = await jobs.start(CLIENT, socket, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: 'a'.repeat(12),
      repo: 'app',
      package: PACKAGE,
    });
    expect(prepared).toMatchObject({ result: { upload: expect.any(String) } });
    if (!('result' in prepared) || !('upload' in prepared.result)) throw new Error('Expected upload preparation');
    const uploadDir = join(engineRoot, `.tmp-${process.pid}-upload-${prepared.result.upload}`);
    expect(existsSync(uploadDir)).toBe(true);
    expect(counts.at(-1)).toBe(1);

    const started = await jobs.start(CLIENT, socket, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: ownBuild,
      repo: 'app',
    });
    expect(started).toMatchObject({ result: { job: expect.any(String) } });
    expect({
      owns: jobs.owns(socket),
      uploadExists: existsSync(uploadDir),
      uploadDirs: uploadDirs(),
      receive: jobs.receive(socket, Buffer.from('x')),
      counted: counts.at(-1),
    }).toEqual({
      owns: true,
      uploadExists: false,
      uploadDirs: [],
      receive: false,
      counted: 1,
    });

    jobs.disconnected(socket, 1000);
    await jobs.close();
    expect(spawned[0]?.exited).toBe(true);
    expect(counts.at(-1)).toBe(0);
  });

  test('attaching to an existing job on a socket with a pending upload removes the temp upload dir and keeps counted at 1', async () => {
    const first = openSocket();
    const started = await jobs.start(CLIENT, first, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: ownBuild,
      repo: 'app',
    });
    expect(started).toMatchObject({ result: { job: expect.any(String) } });
    if (!('result' in started) || !('job' in started.result)) throw new Error('Expected running job');
    const jobId = started.result.job;
    expect(counts.at(-1)).toBe(1);

    jobs.disconnected(first, 1006);
    expect(jobs.running()).toBe(1);
    expect(counts.at(-1)).toBe(1);

    const second = openSocket();
    const prepared = await jobs.start(CLIENT, second, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: 'b'.repeat(12),
      repo: 'app',
      package: PACKAGE,
    });
    expect(prepared).toMatchObject({ result: { upload: expect.any(String) } });
    if (!('result' in prepared) || !('upload' in prepared.result)) throw new Error('Expected upload preparation');
    const uploadDir = join(engineRoot, `.tmp-${process.pid}-upload-${prepared.result.upload}`);
    expect(existsSync(uploadDir)).toBe(true);
    expect(counts.at(-1)).toBe(2);

    const attached = await jobs.start(CLIENT, second, { attach: jobId });
    expect(attached).toEqual({ result: { job: jobId } });
    expect({
      owns: jobs.owns(second),
      uploadExists: existsSync(uploadDir),
      uploadDirs: uploadDirs(),
      receive: jobs.receive(second, Buffer.from('x')),
      counted: counts.at(-1),
    }).toEqual({
      owns: true,
      uploadExists: false,
      uploadDirs: [],
      receive: false,
      counted: 1,
    });

    jobs.disconnected(second, 1000);
    await jobs.close();
    expect(spawned[0]?.exited).toBe(true);
    expect(counts.at(-1)).toBe(0);
  });

  test('a failed temp upload directory removal does not break job attachment, accounting, or disconnect cleanup', async () => {
    const first = openSocket();
    const preparedStart = await jobs.start(CLIENT, first, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: 'c'.repeat(12),
      repo: 'app',
      package: PACKAGE,
    });
    if (!('result' in preparedStart) || !('upload' in preparedStart.result)) {
      throw new Error('Expected upload preparation');
    }
    mocks.rmFailDir = join(engineRoot, `.tmp-${process.pid}-upload-${preparedStart.result.upload}`);

    const started = await jobs.start(CLIENT, first, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: ownBuild,
      repo: 'app',
    });
    expect(started).toMatchObject({ result: { job: expect.any(String) } });
    if (!('result' in started) || !('job' in started.result)) throw new Error('Expected running job');
    const jobId = started.result.job;
    expect(jobs.owns(first)).toBe(true);
    expect(jobs.receive(first, Buffer.from('x'))).toBe(false);
    expect(counts.at(-1)).toBe(1);

    const second = openSocket();
    const preparedAttach = await jobs.start(CLIENT, second, {
      kind: 'offload-build',
      stim: '2.0.0',
      build: 'd'.repeat(12),
      repo: 'app',
      package: PACKAGE,
    });
    if (!('result' in preparedAttach) || !('upload' in preparedAttach.result)) {
      throw new Error('Expected upload preparation');
    }
    mocks.rmFailDir = join(engineRoot, `.tmp-${process.pid}-upload-${preparedAttach.result.upload}`);

    const attached = await jobs.start(CLIENT, second, { attach: jobId });
    expect(attached).toEqual({ result: { job: jobId } });
    expect(jobs.owns(first)).toBe(false);
    expect(jobs.owns(second)).toBe(true);
    expect(counts.at(-1)).toBe(1);

    jobs.disconnected(second, 1000);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    await Promise.resolve();
    expect(spawned[0]?.stdin.writableEnded).toBe(true);
    expect(spawned[0]?.exited).toBe(true);
    expect(counts.at(-1)).toBe(0);
  });
});
