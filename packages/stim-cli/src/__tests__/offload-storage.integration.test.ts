import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { checkStorage } from '@stim-cli/core/state';
import { JobFrameReader, jobFrame } from '@stim-cli/core/noise-session';
import { FINGERPRINT_SCHEMA } from '../fingerprint/key.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { BuildHost } from '../job/offload/host.ts';
import { serveOffloadJob } from '../job/offload/serve.ts';
import { TestRuns } from '../job/offload/test-host.ts';

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-offload-storage-')));
  const home = join(scratch, 'home');
  mkdirSync(home);
  vi.stubEnv('STIM_HOME', home);
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      storage: { dir: join(scratch, 'disk') },
      server: { maxLoadPerCore: 1000, workerRoot: join(scratch, 'disk', 'stim-storage', 'build-worker') },
    }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

const requests = {
  'offload-build': {
    method: 'build.start',
    params: {
      repo: 'repo',
      project: '',
      platform: 'ios',
      runtime: 'iOS-27-0',
      stimBuild: 'b1',
      compat: 6,
      fingerprint: 'a'.repeat(64),
      fingerprintSources: [],
      fingerprintSchema: FINGERPRINT_SCHEMA,
      fingerprintEnv: { set: {}, absent: [] },
      fingerprintNative: 'tracked',
      fingerprintLayout: { projectPath: null, gradleRoot: null, module: null },
      fingerprintRuntime: { node: '22.22', evaluator: '0'.repeat(64), packages: {} },
    },
  },
  'offload-test': {
    method: 'test.start',
    params: { repo: 'repo', dir: '', argv: ['cargo', 'test'], extra: [], script: null, manager: 'npm' },
  },
} as const;

/** Serves an offer and a start as a new job process does, with a worker that only writes down what it was given. */
async function start(kind: keyof typeof requests) {
  const worker = join(scratch, 'worker.mjs');
  const given = join(scratch, 'given.json');
  writeFileSync(
    worker,
    `import { readFileSync, renameSync, writeFileSync } from 'node:fs';
if (process.argv[2]?.startsWith('offer')) {
  console.log('{}');
  process.exit();
}
const given = ${JSON.stringify(given)};
writeFileSync(given + '.tmp', readFileSync(0));
renameSync(given + '.tmp', given);`,
  );
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = new JobFrameReader();
  const answers = new Map<number, unknown>();
  output.on('data', (chunk: Buffer) => {
    for (const { data } of reader.push(chunk)) {
      const message = JSON.parse(String(data));
      if (typeof message.id === 'number') answers.set(message.id, message);
    }
  });
  const spec = { client: 'client', clientName: 'Client', limits: { minFreeBytes: 0 } };
  const served = serveOffloadJob(kind, spec, input, output, new AbortController().signal, [worker]);
  const ask = (id: number, method: string, params: object) =>
    input.write(jobFrame(Buffer.from(JSON.stringify({ id, method, params })), false));
  try {
    ask(0, kind === 'offload-build' ? 'build.offer' : 'test.offer', { repo: 'repo' });
    ask(1, 'build.sync', { repo: 'repo', files: [], done: true });
    ask(2, requests[kind].method, requests[kind].params);
    const answer = await vi.waitUntil(() => answers.get(2), 20_000);
    if (JSON.stringify(answer).includes('"job"')) await vi.waitUntil(() => existsSync(given), 20_000);
    return {
      offer: answers.get(0),
      answer,
      sccacheDir: existsSync(given) ? JSON.parse(readFileSync(given, 'utf8')).sccacheDir : null,
    };
  } finally {
    input.end();
    await served;
  }
}

const refused = (id: number) => ({
  id,
  error: { code: 'build-refused', message: expect.stringContaining('(storage.dir) is missing') },
});

test.each(['offload-build', 'offload-test'] as const)(
  'a cold %s job waits for the storage directory and gives its worker the cache in it, or refuses',
  async (kind) => {
    expect(await start(kind)).toMatchObject({
      ...(kind === 'offload-build' ? { offer: refused(0) } : {}),
      answer: refused(2),
      sccacheDir: null,
    });

    const root = join(scratch, 'disk', 'stim-storage');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'stim-storage.json'), '{}');
    await checkStorage({ fresh: true });
    expect(await start(kind)).toMatchObject({
      offer: { result: expect.not.objectContaining({ area: expect.anything() }) },
      answer: { id: 2, result: { job: expect.any(String) } },
      sccacheDir: join(root, 'cache', 'sccache.noindex'),
    });
    expect(existsSync(join(root, 'build-worker', 'client', 'repos'))).toBe(true);
    expect(existsSync(join(scratch, 'home', 'build-worker'))).toBe(false);
  },
  60_000,
);

test('an artifact lookup keeps the storage error, and a manifest reads the setting once however long it is', async () => {
  const host = new BuildHost({ worker: 'unused', env: process.env, limits: { minFreeBytes: 0 } });
  try {
    const query: Parameters<BuildHost['privateArtifact']>[2] = JSON.parse('{}');
    await expect(host.privateArtifact('client', 'repo', query, new AbortController().signal)).rejects.toMatchObject({
      code: 'STIM_STORAGE_UNAVAILABLE',
    });
    const root = join(scratch, 'disk', 'stim-storage');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'stim-storage.json'), '{}');
    await checkStorage({ fresh: true });
    const clientDir = vi.spyOn(host, 'clientDir');
    const send = () => {};
    const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send }, send);
    const files = Array.from({ length: 50 }, (_, i) => ({
      path: `f${i}`,
      sha256: i.toString(16).padStart(64, '0'),
      size: 1,
      kind: 'file',
    }));
    expect(session.sync({ repo: 'repo', files, done: true })).toMatchObject({ result: { missing: { length: 50 } } });
    expect(clientDir).toHaveBeenCalledTimes(1);
    session.close();
  } finally {
    await host.close();
  }
});

// A new storage.dir set after the job's own check has passed is the case this stands for.
test.each(['offload-build', 'offload-test'] as const)(
  'a %s job whose cache cannot be resolved ends before its worker starts, and leaves no claim',
  async (kind) => {
    const spawn = vi.fn<ReturnType<typeof getExecutor>['spawn']>(() => {
      throw new Error('a worker started');
    });
    setExecutor({ ...getExecutor(), spawn });
    const server = { maxLoadPerCore: 1000, workerRoot: join(scratch, 'worker') };
    writeFileSync(
      join(scratch, 'home', 'config.json'),
      JSON.stringify({ storage: { dir: join(scratch, 'disk') }, server }),
    );
    const host = new BuildHost({ worker: 'unused', env: process.env, limits: { minFreeBytes: 0 } });
    const send = () => {};
    const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send }, send);
    session.sync({ repo: 'repo', files: [], done: true });
    const tests = new TestRuns({ host, session, client: 'client', worker: ['unused'], send });
    const { params } = requests[kind];
    const run = async () => (kind === 'offload-build' ? session.start(params) : tests.start(params));
    try {
      for (let i = 0; i < 2; i++)
        expect(await run()).toMatchObject({
          error: { code: 'build-refused', message: expect.stringContaining('(storage.dir) is missing') },
        });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      resetExecutor();
      session.close();
      await host.close();
    }
  },
);
