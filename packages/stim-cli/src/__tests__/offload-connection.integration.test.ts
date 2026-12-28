import type { PlacementCandidate } from '../placement-log.ts';
import { PEER, type BuildRefusalReason } from '@stim-cli/core/protocol';
import { PassThrough } from 'node:stream';
import { JobFrameReader, jobFrame } from '@stim-cli/core/noise-session';
import { serveOffloadJob } from '../job/offload/serve.ts';
import { FINGERPRINT_SCHEMA, fingerprintInputsRow } from '../fingerprint/key.ts';
import type { FingerprintInputs } from '../fingerprint/operation.ts';
import { STIM_VERSION } from '../stim-version.ts';
import { withAmbientContext } from '@stim-cli/core';
import { testContext } from './_context.ts';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { acceptNoiseConnections, FAKE_SERVER_PUBLIC } from './_noise-server.ts';
import type { BuildMachineCredential, MachineCapacity } from '@stim-cli/core/state';
import {
  chooseBuildMachine,
  closeOffload,
  offloadBuild,
  pickOffer,
  type BuildOffer,
  type BuildRequest,
} from '../offload/client.ts';
import { manifestDigest } from '../offload/manifest.ts';
import { nativeGradleTransfer } from '../integrations/native-gradle-inputs.ts';
import { fingerprintNativeInputs } from '../integrations/native-inputs.ts';
import type { BuildTarget } from '../engine/toolchain.ts';
import { requestNativeRunCancel, withNativeBuildRun } from '../engine/native-run.ts';
import { getExecutor } from '../exec.ts';
import { ClaimRefusedError } from '../ownership-claim.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';

const ports = new Map<string, number>();

vi.mock('../offload/build-machines.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../offload/build-machines.ts')>()),
  resolveEndpoint: (credential: BuildMachineCredential) => ({
    url: `ws://127.0.0.1:${ports.get(credential.machine)}`,
    servername: `${credential.machine}.example.ts.net`,
    host: `${credential.machine}.example.ts.net`,
  }),
}));

const TOOLCHAIN = {
  stimBuild: 'b1',
  compat: 1,
  arch: 'arm64',
  xcode: 'Xcode 27.0',
  simulatorSdk: '27.0',
  macosSdk: '27.0',
  cocoapods: '1.16.2',
  bundler: null,
  runtimes: ['iOS-27-0'],
  jdk: null,
  androidSdk: null,
};

const TARGET: BuildTarget = {
  platform: 'ios',
  local: { stimBuild: 'b1', compat: 1, arch: 'arm64', xcode: 'Xcode 27.0', simulatorSdk: '27.0', cocoapods: '1.16.2' },
  runtime: 'iOS-27-0',
  cocoapodsPinned: false,
};

const HERE: MachineCapacity = { cpus: 10, loadPerCore: 0.1, builds: 1, maxBuilds: 1, maxLoadPerCore: 2 };

interface FakeMachine {
  methods: string[];
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  closed: Promise<void>;
  closeCodes: number[];
  messageBytes: number[];
  release: () => void;
  stop: () => Promise<void>;
}

const FAILED = { ok: false, code: 'worker-failed', message: 'xcodebuild failed' };

/**
 * A remote machine that offers `offer` and answers `build.start` with `start`, then reports a failed build. With
 * `drop`, it drops the connection after the start instead, and answers `build.attach` with `attach`.
 */
async function fakeMachine(
  machine: string,
  offer: BuildOffer,
  start: { error: { code: string; message: string; reason?: BuildRefusalReason } } | { result: { job: string } },
  {
    jobWorker = undefined,
    drop = false,
    closeAfterStart = null,
    hello = () => ({ result: { capabilities: ['build'], peer: PEER } }),
    dropOnSync = false,
    syncReply = { result: { missing: [] } },
    attach = { result: { outcome: null } },
    artifact = null,
    pause = null,
    cachedFetch = 'hit',
    failure = FAILED,
    lostJob = null,
    jobStart = (params: Record<string, unknown>) => ({ result: { job: String(params.attach ?? 'job-1') } }),
    waiting = null,
  }: {
    waiting?: string | null;
    jobWorker?: string;
    drop?: boolean;
    closeAfterStart?: number | null;
    dropOnSync?: boolean;
    syncReply?: object;
    attach?: object;
    hello?: () => object;
    artifact?: {
      archive: Buffer;
      digest: string;
      fingerprint?: string;
      sourceDigest?: string;
      reused?: true;
    } | null;
    pause?: string | null;
    cachedFetch?: 'hit' | 'miss' | 'corrupt';
    failure?: typeof FAILED;
    lostJob?: 'once' | 'always' | null;
    jobStart?: (params: Record<string, unknown>) => object;
  } = {},
): Promise<FakeMachine> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  ports.set(machine, (server.address() as AddressInfo).port);
  const jobRuns: Promise<number>[] = [];
  const messageBytes: number[] = [];
  const methods: string[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const closeCodes: number[] = [];
  const pending: Array<() => void> = [];
  const deliver = (method: string, send: () => void) => {
    if (method === pause) pending.push(send);
    else send();
  };
  let starts = 0;
  let closed!: () => void;
  const done = new Promise<void>((resolve) => (closed = resolve));
  acceptNoiseConnections(server, (socket) => {
    socket.on('close', (code: number) => {
      closeCodes.push(code);
      closed();
    });
    const input = new PassThrough();
    if (jobWorker) {
      const output = new PassThrough();
      const reader = new JobFrameReader();
      output.on('data', (chunk: Buffer) => {
        for (const frame of reader.push(chunk)) socket.send(frame.data, { binary: frame.binary });
      });
      socket.once('close', () => input.end());
      jobRuns.push(
        serveOffloadJob(
          'offload-build',
          { client: 'fixture-client', clientName: 'Fixture', limits: { minFreeBytes: 0 } },
          input,
          output,
          new AbortController().signal,
          [jobWorker],
        ),
      );
    }
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      messageBytes.push(data.length);
      if (isBinary) {
        if (jobWorker) input.write(jobFrame(data, true));
        return;
      }
      const { id, method, params } = JSON.parse(String(data)) as {
        id: number;
        method: string;
        params: Record<string, unknown>;
      };
      requests.push({ method, params });
      methods.push(method);
      const reply = (body: object) => deliver(method, () => socket.send(JSON.stringify({ id, ...body })));
      if (method === 'hello') return reply(hello());
      if (method === 'job.start') return reply(jobStart(params));
      if (method === 'build.cancel') return;
      if (method === 'build.offer') return reply({ result: offer });
      if (jobWorker) return void input.write(jobFrame(data, false));
      if (method === 'build.fingerprint') return reply({ result: {} });
      if (method === 'area.wait') return reply({ result: { waiting } });
      if (method === 'build.sync') return dropOnSync ? socket.terminate() : reply(syncReply);
      const fail = (job: string) =>
        deliver(pause === 'build.start' || pause === 'build.attach' ? pause : 'build.progress', () =>
          socket.send(
            JSON.stringify({
              event: 'build.progress',
              job,
              outcome: artifact
                ? {
                    ok: true,
                    artifact: { name: 'Sample.app', size: artifact.archive.length, sha256: artifact.digest },
                    compilationCache: {},
                    ...(artifact.reused ? { reused: true } : {}),
                    fingerprint: artifact.fingerprint,
                    sourceDigest: artifact.sourceDigest,
                  }
                : failure,
            }),
          ),
        );
      if (method === 'build.cached-artifact') {
        if (!artifact || cachedFetch === 'miss') return reply({ result: null });
        const bytes = cachedFetch === 'corrupt' ? Buffer.alloc(artifact.archive.length) : artifact.archive;
        const cachedDigest = artifact.digest;
        deliver(method, () => {
          socket.send(Buffer.concat([Buffer.from(cachedDigest, 'hex'), bytes]));
          socket.send(JSON.stringify({ id, result: { ...offer.artifact } }));
        });
        return;
      }
      if (method === 'build.artifact' && artifact) {
        socket.send(Buffer.concat([Buffer.from(artifact.digest, 'hex'), artifact.archive]));
        return reply({ result: { size: artifact.archive.length, sha256: artifact.digest } });
      }
      if (method === 'build.start') {
        starts += 1;
        reply(start);
        if ('result' in start && closeAfterStart !== null) return socket.close(closeAfterStart, 'device revoked');
        const restarting = lostJob === 'always' || (lostJob === 'once' && starts === 1);
        if ('result' in start) return drop || restarting ? socket.terminate() : fail(start.result.job);
      }
      if (method === 'build.attach') {
        if (lostJob === 'always' || (lostJob === 'once' && starts === 1))
          return reply({
            error: { code: 'bad-request', message: 'No such build job for this device; it ended or was cancelled.' },
          });
        reply(attach);
        if ('result' in attach && 'result' in start) fail(start.result.job);
        return;
      }
      reply({ error: { code: 'unknown-method', message: `Unknown method ${method}.` } });
    });
  });
  return {
    methods,
    requests,
    closed: done,
    closeCodes,
    messageBytes,
    release: () => {
      pause = null;
      for (const send of pending.splice(0)) send();
      artifact = null;
    },
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(jobRuns);
    },
  };
}

const credential = (machine: string): BuildMachineCredential => ({
  machine,
  transport: 'tailscale',
  address: `${machine}.example.ts.net`,
  serverKey: FAKE_SERVER_PUBLIC,
  deviceId: 'd1',
  state: 'approved',
  requestedAt: '2026-09-28T00:00:00.000Z',
});

const offer = (loadPerCore: number): BuildOffer => ({
  toolchain: TOOLCHAIN,
  capacity: {
    running: 0,
    max: 1,
    diskFreeBytes: null,
    minDiskFreeBytes: 0,
    cpus: 10,
    loadPerCore,
    builds: 0,
    maxBuilds: 1,
    maxLoadPerCore: 2,
    declined: null,
  },
  warm: { checkout: false, dependencies: false, build: false },
});

let repo: string;
let home: string;
const machines: FakeMachine[] = [];

const replayInputs = async () => ({
  schema: FINGERPRINT_SCHEMA,
  sources: [],
  ignored: [],
  env: { set: {}, absent: [] },
  native: 'tracked' as const,
  layout: { projectPath: null, gradleRoot: null, module: null },
  runtime: { node: '22.22', evaluator: '0'.repeat(64), packages: {} },
});

beforeEach(() => {
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-offload-')));
  home = mkdtempSync(join(tmpdir(), 'stim-offload-home-'));
  vi.stubEnv('STIM_HOME', home);
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'package.json'), '{}');
});

afterEach(async () => {
  await Promise.all(machines.splice(0).map((machine) => machine.stop()));
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
  ports.clear();
});

async function run(names: string[], note: (line: string) => void, ceilingMs?: number) {
  const choice = await chooseBuildMachine({
    projectRoot: repo,
    target: TARGET,
    here: HERE,
    note: () => {},
    machines: names.map(credential),
  });
  if (typeof choice === 'string') throw new Error(choice);
  if (ceilingMs !== undefined) choice.waitLimit = { ceilingMs };
  return offloadBuild({
    choice,
    expectedFingerprint: 'f00d',
    fingerprintInputs: replayInputs,
    request: {
      platform: 'ios',
      runtime: 'iOS-27-0',
      configuration: null,
      scheme: null,
      iosProjectPath: 'ios',
      isExpo: false,
      optimizations: null,
    },
    stagingDir: join(repo, 'staging'),
    onPhase: () => {},
    onEnter: () => {},
    onRecord: () => {},
    note,
  });
}

test('a large replay starts through the exact-client job host with every Noise message within 64 KiB', async () => {
  const worker = join(home, 'worker.mjs');
  const observed = join(home, 'observed.json');
  writeFileSync(
    worker,
    `
import { writeFileSync } from 'node:fs';
let text = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) text += chunk;
writeFileSync(${JSON.stringify(observed)}, text);
console.log(JSON.stringify({ type: 'result', ok: false, code: 'fixture-built', message: 'build ran', fingerprintSettled: true }));
`,
  );
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { maxLoadPerCore: 100_000 } }));
  const paths = Array.from({ length: 1500 }, (_, i) => `native/input-${i}-${'x'.repeat(40)}.json`);
  mkdirSync(join(repo, 'native'));
  for (const path of paths) writeFileSync(join(repo, path), '{}');
  const inputs: FingerprintInputs = {
    ...(await replayInputs()),
    sources: paths.map((name) => ({ name, kind: 'file' as const, hash: 'a'.repeat(64) })),
    env: {
      set: Object.fromEntries(paths.map((_, i) => [`APP_VALUE_${i}`, '\u5e97'.repeat(20)])),
      absent: paths.map((_, i) => `APP_ABSENT_${i}_${'x'.repeat(40)}`),
    },
    fingerprintInputs: paths,
    podspecs: Object.fromEntries(
      ['ExpoModulesCore', 'hermes-engine', 'React-Core'].map((pod) => [
        pod,
        { neutral: `${'x'.repeat(30_000)}<stim-checkout>/node_modules`, paths: ['/Users/me/app'] },
      ]),
    ),
  };
  inputs.sources = [...inputs.sources, fingerprintInputsRow(paths)];
  const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'unused' } }, { jobWorker: worker });
  machines.push(machine);
  const choice = await chooseBuildMachine({
    projectRoot: repo,
    target: TARGET,
    here: HERE,
    note: () => {},
    machines: [credential('mini')],
  });
  if (typeof choice === 'string') throw new Error(choice);
  const result = await offloadBuild({
    choice,
    expectedFingerprint: 'a'.repeat(64),
    fingerprintInputs: async () => inputs,
    request: {
      platform: 'ios',
      runtime: 'iOS-27-0',
      configuration: null,
      scheme: null,
      iosProjectPath: 'ios',
      isExpo: false,
      optimizations: null,
    },
    stagingDir: join(repo, 'staging'),
    onPhase: () => {},
    onEnter: () => {},
    onRecord: () => {},
    note: () => {},
  });
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('build ran') });
  const job = JSON.parse(readFileSync(observed, 'utf8'));
  expect(job.expectedSources).toEqual(inputs.sources.map(({ name, kind, hash }) => ({ id: name, kind, hash })));
  expect(job.fingerprintEnv).toEqual(inputs.env);
  expect(job.fingerprintInputs).toEqual(paths);
  expect(job.fingerprintPodspecs).toEqual(inputs.podspecs);
  expect(job.manifest).toHaveLength(paths.length + 1);
  for (const params of [
    { fingerprintSources: job.expectedSources },
    { fingerprintEnv: { set: inputs.env.set, absent: [] } },
    { fingerprintEnv: { set: {}, absent: inputs.env.absent } },
    { fingerprintInputs: paths },
    { fingerprintPodspecs: inputs.podspecs },
  ])
    expect(Buffer.byteLength(JSON.stringify({ id: 1, method: 'build.start', params }))).toBeGreaterThan(64 * 1024);
  expect(machine.messageBytes.every((bytes) => bytes <= 64 * 1024)).toBe(true);
  expect(machine.methods.indexOf('build.fingerprint')).toBeGreaterThan(machine.methods.lastIndexOf('build.sync'));
  expect(machine.methods.lastIndexOf('build.fingerprint')).toBeLessThan(machine.methods.indexOf('build.start'));
  expect(job.compat).toBe(TARGET.local.compat);
}, 30_000);

test.each([
  { kind: 'remainder', large: '\u5e97'.repeat(24_000) },
  { kind: 'source', large: '\u5e97'.repeat(24_000) },
  { kind: 'environment', large: '\u5e97'.repeat(24_000) },
  { kind: 'environment', large: '"\\'.repeat(20_000) },
])('oversized $kind refuses before source sync with its JSON byte size and limit', async ({ kind, large }) => {
  const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'unused' } });
  machines.push(machine);
  const choice = await chooseBuildMachine({
    projectRoot: repo,
    target: TARGET,
    here: HERE,
    note: () => {},
    machines: [credential('mini')],
  });
  if (typeof choice === 'string') throw new Error(choice);
  const inputs = await replayInputs();
  const result = await offloadBuild({
    choice,
    expectedFingerprint: 'a'.repeat(64),
    fingerprintInputs: async () => ({
      ...inputs,
      ...(kind === 'source' ? { sources: [{ name: large, kind: 'file', hash: 'a'.repeat(64) }] } : {}),
      ...(kind === 'environment' ? { env: { set: { APP_VALUE: large }, absent: [] } } : {}),
    }),
    request: {
      platform: 'ios',
      runtime: 'iOS-27-0',
      configuration: null,
      scheme: kind === 'remainder' ? large : null,
      isExpo: false,
      optimizations: null,
    },
    stagingDir: join(repo, 'staging'),
    onPhase: () => {},
    onEnter: () => {},
    onRecord: () => {},
    note: () => {},
  });
  expect(result).toMatchObject({
    ok: false,
    reason: expect.stringMatching(/needs [0-9]+ bytes; the limit is 64 KiB \(65536 bytes\)/),
  });
  expect(machine.methods).not.toContain('build.sync');
  expect(machine.methods).not.toContain('build.start');
});

test('linked checkouts offer separate areas but one project id, while projects in one checkout reuse their area', async () => {
  execFileSync('git', ['add', 'package.json'], { cwd: repo });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    ],
    { cwd: repo },
  );
  const linked = join(home, 'linked');
  execFileSync('git', ['worktree', 'add', '--detach', linked, 'HEAD'], { cwd: repo, stdio: 'pipe' });
  const project = join(linked, 'app');
  mkdirSync(project);
  const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'unused' } });
  machines.push(machine);
  for (const projectRoot of [repo, linked, project, linked]) {
    const choice = await chooseBuildMachine({
      projectRoot,
      target: TARGET,
      here: HERE,
      note: () => {},
      machines: [credential('mini')],
    });
    assert(typeof choice !== 'string');
    choice.connection.close();
  }
  const areas = machine.requests.filter(({ method }) => method === 'build.offer').map(({ params }) => params.repo);
  expect(areas[0]).not.toBe(areas[1]);
  expect(areas.slice(1)).toEqual([areas[1], areas[1], areas[1]]);
  const projects = machine.requests
    .filter(({ method }) => method === 'build.offer')
    .map(({ params }) => JSON.stringify(params.warmth));
  expect(projects[0]).toMatch(/"project":"[0-9a-f]{16}"/);
  expect(projects[1]).toBe(projects[0]);
  expect(projects[2]).not.toBe(projects[0]);
});

test('worktrees of a bare repository share a project id, and two apps in them do not', async () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd, stdio: 'pipe' },
    );
  mkdirSync(join(repo, 'app'));
  writeFileSync(join(repo, 'app', 'package.json'), '{}');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  const bare = join(home, 'repo.git');
  git(home, 'clone', '-q', '--bare', repo, bare);
  const first = join(home, 'first');
  const second = join(home, 'second');
  git(bare, 'worktree', 'add', '--detach', first, 'HEAD');
  git(bare, 'worktree', 'add', '--detach', second, 'HEAD');
  const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'unused' } });
  machines.push(machine);
  for (const projectRoot of [first, second, join(first, 'app'), join(second, 'app')]) {
    const choice = await chooseBuildMachine({
      projectRoot,
      target: TARGET,
      here: HERE,
      note: () => {},
      machines: [credential('mini')],
    });
    assert(typeof choice !== 'string');
    choice.connection.close();
  }
  const projects = machine.requests
    .filter(({ method }) => method === 'build.offer')
    .map(({ params }) => JSON.stringify(params.warmth));
  expect(projects[1]).toBe(projects[0]);
  expect(projects[3]).toBe(projects[2]);
  expect(projects[2]).not.toBe(projects[0]);
});

describe('offloadBuild', () => {
  it.each(['build.sync', 'build.start', 'build.progress', 'build.attach', 'build.artifact'])(
    'cancels a stopped workspace while waiting for %s without fallback or further requests',
    async (pause) => {
      const archive = Buffer.from('partial artifact');
      const machine = await fakeMachine(
        'mini',
        offer(0.1),
        { result: { job: 'j1' } },
        {
          pause,
          drop: pause === 'build.attach',
          artifact:
            pause === 'build.artifact'
              ? { archive, digest: createHash('sha256').update(archive).digest('hex'), fingerprint: 'f00d' }
              : null,
        },
      );
      const backup = await fakeMachine('backup', offer(0.5), { result: { job: 'j2' } });
      machines.push(machine, backup);
      const controller = new AbortController();
      const context = testContext({ signal: controller.signal });
      await withAmbientContext(context, () =>
        withNativeBuildRun(
          context,
          repo,
          { command: 'ios', platform: 'ios' },
          async (claim) => {
            let finished: unknown;
            const operation = run(['mini', 'backup'], () => {}).then(
              (value) => {
                finished = { value };
                return finished;
              },
              (error: unknown) => {
                finished = { error };
                return finished;
              },
            );
            try {
              await vi.waitFor(
                () => expect(machine.methods).toContain(pause === 'build.progress' ? 'build.start' : pause),
                { timeout: 30_000 },
              );
              const before = [...machine.methods];
              requestNativeRunCancel(repo, claim.claimId);
              controller.abort('SIGINT');
              await vi.waitFor(() => expect(finished).toMatchObject({ error: { code: 'STIM_CANCELLED' } }));
              await vi.waitFor(() => expect(machine.closeCodes).toContain(1000));
              await backup.closed;
              expect(machine.methods).toEqual(before);
              expect(backup.methods).toEqual(['hello', 'job.start', 'build.offer']);
            } finally {
              machine.release();
              await operation;
            }
          },
          { write: () => {} },
        ),
      );
      await withNativeBuildRun(
        testContext(),
        repo,
        { command: 'ios', platform: 'ios' },
        async () =>
          expect(await run(['mini'], () => {})).toEqual({
            ok: false,
            machine: 'mini',
            reason: 'worker-failed: xcodebuild failed',
          }),
        { write: () => {} },
      );
    },
  );

  it.each(['capacity', 'draining', 'access', 'attached'] as const)(
    'carries a %s refusal from job.start into placement and from build.start into the outcome',
    async (reason) => {
      const error = { code: 'build-busy', message: 'Worker refused the build.', reason };
      machines.push(await fakeMachine('mini', offer(0.1), { error }, { jobStart: () => ({ error }) }));
      const candidates = vi.fn<(each: PlacementCandidate[]) => void>();
      const choice = await chooseBuildMachine({
        projectRoot: repo,
        target: TARGET,
        here: HERE,
        selected: 'mini',
        machines: [credential('mini')],
        note: () => {},
        onCandidates: candidates,
      });
      expect(choice).toContain('build-busy: Worker refused the build.');
      expect(candidates).toHaveBeenCalledWith([
        expect.objectContaining({ machine: 'mini', code: 'unreachable', refusalReason: reason }),
      ]);
      machines.push(await fakeMachine('mini', offer(0.1), { error }));
      expect(await run(['mini'], () => {})).toMatchObject({ ok: false, refusalReason: reason });
    },
  );

  it('carries a low-disk upload refusal into the failed outcome before starting a build', async () => {
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'unused' } },
      {
        syncReply: {
          error: { code: 'build-busy', message: 'This machine declines the upload: low disk.', reason: 'capacity' },
        },
      },
    );
    machines.push(machine);
    expect(await run(['mini'], () => {})).toMatchObject({
      ok: false,
      refusalReason: 'capacity',
      reason: expect.stringContaining('declines the upload'),
    });
    expect(machine.methods).not.toContain('build.start');
  });

  it('preserves an attached-command refusal when reconnecting to a running job', async () => {
    machines.push(
      await fakeMachine(
        'mini',
        offer(0.1),
        { result: { job: 'build-1' } },
        {
          drop: true,
          jobStart: (params) =>
            params.attach
              ? {
                  error: {
                    code: 'build-busy',
                    message: 'Run stim serve outside the agent command.',
                    reason: 'attached',
                  },
                }
              : { result: { job: 'job-1' } },
        },
      ),
    );
    expect(await run(['mini'], () => {})).toMatchObject({ ok: false, refusalReason: 'attached' });
  });

  it('keeps the removal command of a start refusal that names a claim', async () => {
    const claimPath = join(repo, 'home', 'engine', 'claims', 'b'.repeat(40), 'shared', `${'c'.repeat(36)}.claim`);
    const refused = new ClaimRefusedError({
      claimPath,
      root: claimPath,
      reason: 'it spawned the process that holds it and was killed before recording which one',
      label: 'offload engine',
    });
    machines.push(
      await fakeMachine('mini', offer(0.1), {
        error: { code: 'build-refused', message: `Cannot retain the selected engine: ${String(refused)}` },
      }),
    );
    expect(await run(['mini'], () => {})).toMatchObject({
      ok: false,
      reason: expect.stringContaining(refused.removeCommand),
    });
  });

  it('moves past a machine whose connection dies during the sync', async () => {
    const busy = await fakeMachine('busy', offer(0.1), { error: { code: 'build-busy', message: 'busy' } });
    const dead = await fakeMachine('dead', offer(0.3), { result: { job: 'j0' } }, { dropOnSync: true });
    const next = await fakeMachine('next', offer(0.5), { result: { job: 'j1' } });
    machines.push(busy, dead, next);
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target: TARGET,
      here: HERE,
      note: () => {},
      machines: [credential('busy'), credential('dead'), credential('next')],
    });
    if (typeof choice === 'string') throw new Error(choice);
    const placements: string[] = [];
    const outcome = await offloadBuild({
      choice,
      expectedFingerprint: 'f00d',
      fingerprintInputs: replayInputs,
      request: {
        platform: 'ios',
        runtime: 'iOS-27-0',
        configuration: null,
        scheme: null,
        iosProjectPath: 'ios',
        isExpo: false,
        optimizations: null,
      },
      stagingDir: join(repo, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: (line) => placements.push(line),
    });
    expect(outcome).toEqual({ ok: false, machine: 'next', reason: 'worker-failed: xcodebuild failed' });
    expect(placements).toEqual([
      'placement: dead (busy could not take the build: start: build-busy: busy)',
      expect.stringMatching(/^placement: next \(dead could not take the build: sync: /),
    ]);
  });

  it('does not start a second wait on the next machine once the wait on the first ran out', async () => {
    const waiting = 'a build slot';
    const first = await fakeMachine('first', { ...offer(0.1), area: 'cold' }, { result: { job: 'j0' } }, { waiting });
    const second = await fakeMachine('second', { ...offer(0.3), area: 'cold' }, { result: { job: 'j1' } }, { waiting });
    machines.push(first, second);

    expect(await run(['first', 'second'], () => {}, 400)).toMatchObject({
      ok: false,
      machine: 'first',
      reason: expect.stringMatching(/^waited .* for a build slot$/),
      refusalReason: 'capacity',
    });
    expect(second.methods).not.toContain('build.sync');
  });

  it('builds here when the machine does not hand the build back', async () => {
    const machine = await fakeMachine(
      'old',
      offer(0.1),
      { result: { job: 'j1' } },
      { drop: true, attach: { error: { code: 'unknown-method', message: 'Unknown method build.attach.' } } },
    );
    machines.push(machine);
    expect(await run(['old'], () => {})).toEqual({
      ok: false,
      machine: 'old',
      reason:
        'closed: the connection closed (1006); the machine did not hand the build back (unknown-method: Unknown method build.attach.)',
    });
  });

  it('starts the build again on its machine after that machine restarted and lost the job', async () => {
    const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'j1' } }, { lostJob: 'once' });
    machines.push(machine);
    const lines: string[] = [];
    expect(await run(['mini'], (line) => lines.push(line))).toEqual({
      ok: false,
      machine: 'mini',
      reason: 'worker-failed: xcodebuild failed',
    });
    expect(machine.methods.filter((method) => method === 'build.start')).toHaveLength(2);
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^offload: mini restarted and lost the build \(.*No such build job.*\); starting the build again there$/,
      ),
    );
  });

  it('waits for the machine to answer again before it starts the build there', async () => {
    let hellos = 0;
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      {
        lostJob: 'once',
        hello: () =>
          ++hellos === 3
            ? { error: { code: 'identity-unavailable', message: 'tailscale whois failed' } }
            : { result: { capabilities: ['build'], peer: PEER } },
      },
    );
    machines.push(machine);
    expect(await run(['mini'], () => {})).toEqual({
      ok: false,
      machine: 'mini',
      reason: 'worker-failed: xcodebuild failed',
    });
    expect(hellos).toBe(4);
    expect(machine.methods.filter((method) => method === 'build.start')).toHaveLength(2);
  });

  it('returns the app the second attempt built after the machine lost the first job', async () => {
    mkdirSync(join(repo, 'archive-source', 'Sample.app'), { recursive: true });
    writeFileSync(join(repo, 'archive-source', 'Sample.app', 'Info.plist'), 'plist');
    const archivePath = join(repo, 'artifact.tgz');
    execFileSync('tar', ['-czf', archivePath, '-C', join(repo, 'archive-source'), 'Sample.app']);
    const archive = readFileSync(archivePath);
    const digest = createHash('sha256').update(archive).digest('hex');
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      { lostJob: 'once', artifact: { archive, digest, fingerprint: 'f00d' } },
    );
    machines.push(machine);
    const outcome = await run(['mini'], () => {});
    expect(outcome).toMatchObject({ ok: true, machine: 'mini' });
    expect(machine.methods.filter((method) => method === 'build.start')).toHaveLength(2);
    expect(existsSync(join(repo, 'staging', 'Sample.app', 'Info.plist'))).toBe(true);
  });

  it('starts again on the same machine when its connection drops during sync, at most twice', async () => {
    const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'j1' } }, { dropOnSync: true });
    machines.push(machine);
    const lines: string[] = [];
    const outcome = await run(['mini'], (line) => lines.push(line));
    expect(outcome).toMatchObject({ ok: false, machine: 'mini', reason: expect.stringContaining('sync:') });
    expect(machine.methods.filter((method) => method === 'build.sync')).toHaveLength(3);
    expect(lines.filter((line) => line.includes('dropped the connection'))).toHaveLength(2);
  });

  it('gives up after two restarts of the same build and reports the lost job', async () => {
    const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'j1' } }, { lostJob: 'always' });
    machines.push(machine);
    const outcome = await run(['mini'], () => {});
    expect(outcome).toMatchObject({ ok: false, machine: 'mini', reason: expect.stringContaining('No such build job') });
    expect(machine.methods.filter((method) => method === 'build.start')).toHaveLength(3);
  });

  it('keeps reconnecting while the machine cannot identify this machine for a moment', async () => {
    let hellos = 0;
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      {
        drop: true,
        hello: () =>
          ++hellos === 2
            ? { error: { code: 'identity-unavailable', message: 'tailscale whois failed' } }
            : { result: { capabilities: ['build'], peer: PEER } },
      },
    );
    machines.push(machine);
    const lines: string[] = [];
    expect(await run(['mini'], (line) => lines.push(line))).toEqual({
      ok: false,
      machine: 'mini',
      reason: 'worker-failed: xcodebuild failed',
    });
    expect(lines.at(-1)).toBe('offload: reattached to the build on mini');
    expect(hellos).toBe(3);
  });

  it('stops reconnecting when the machine turns this machine away', async () => {
    let hellos = 0;
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      {
        drop: true,
        hello: () =>
          ++hellos === 1
            ? { result: { capabilities: ['build'], peer: PEER } }
            : { error: { code: 'unauthorized', message: 'This machine does not recognize this device token.' } },
      },
    );
    machines.push(machine);
    expect(await run(['mini'], () => {})).toEqual({
      ok: false,
      machine: 'mini',
      reason:
        'closed: the connection closed (1006); it turned this machine away (This machine does not recognize this device token.)',
    });
    expect(hellos).toBe(2);
  });
});

describe('macOS artifact transfer', () => {
  async function swiftpmTransfer(missing: string[] = []) {
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      {
        syncReply: { result: { missing } },
      },
    );
    machines.push(machine);
    const request: Extract<BuildRequest, { platform: 'macos' }> = {
      platform: 'macos',
      product: 'App',
      infoPlist: 'Info.plist',
      bundleId: 'dev.example.App',
      cacheArtifact: true,
      artifactInputs: { complete: true, ignored: [], outputs: [], localFiles: [], environment: [] },
    };
    const notes: string[] = [];
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target: {
        platform: 'macos',
        runsOnWorker: true,
        local: { stimBuild: 'b1', compat: 1, arch: 'arm64', xcode: 'Xcode 27.0', macosSdk: '27.0' },
      },
      selected: 'mini',
      here: HERE,
      machines: [credential('mini')],
      note: (line) => notes.push(line),
      swiftpmArtifact: request,
    });
    if (typeof choice === 'string') throw new Error(choice);
    const build = () =>
      offloadBuild({
        choice,
        request,
        stagingDir: join(home, 'staging'),
        onPhase: () => {},
        onEnter: () => {},
        onRecord: () => {},
        note: (line) => notes.push(line),
      });
    return { machine, choice, build, notes };
  }

  test('SwiftPM sync and peer lookup agree on ignored package files, including local dependencies', async () => {
    const binary = 'Libs/Kit.xcframework/macos-arm64/libKit.a';
    const inputs = [
      binary,
      'Sources/App/Generated.swift',
      'Sources/App/Media/copy.txt',
      'Local/Code/Generated.swift',
      'Local/Package.swift',
      'Local/Package@swift-6.1.swift',
      'Local/Code/include/Generated.h',
      'Local/Code/module.modulemap',
    ];
    const skipped = [
      'Sources/App/excluded.swift',
      'Sources/App/notes.txt',
      'Sources/App/Media/.env.local',
      'Sources/App/Media/DerivedData/cache',
      'Libs/Kit.xcframework/.build/product',
      'remote/archive/Download.zip',
      'other/private.txt',
      'Local/Code/private.txt',
      'Local/Other/Package.swift',
      'Local/Other/Unrelated.h',
    ];
    writeFileSync(join(repo, '.gitignore'), 'Libs/\nSources/\nLocal/\nremote/\nother/\n');
    for (const path of [...inputs, ...skipped]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), path === binary ? Buffer.alloc(150_000, 7) : path);
    }
    const executor = getExecutor();
    const original = executor.runFileAsync.bind(executor);
    const describe = vi.spyOn(executor, 'runFileAsync').mockImplementation((file, args, options) => {
      if (file !== 'swift') return original(file, args, options);
      const local = join(repo, 'Local');
      return Promise.resolve(
        JSON.stringify(
          options.cwd === local
            ? { dependencies: [], targets: [{ type: 'library', path: 'Code', sources: ['Generated.swift'] }] }
            : {
                dependencies: [
                  { type: 'fileSystem', path: local },
                  { type: 'fileSystem', path: home },
                ],
                targets: [
                  { type: 'binary', path: 'Libs/Kit.xcframework' },
                  { type: 'binary', path: 'remote/archive/Download.zip' },
                  {
                    type: 'executable',
                    path: 'Sources/App',
                    sources: ['Generated.swift'],
                    resources: [{ path: join(repo, 'Sources/App/Media') }],
                  },
                ],
              },
        ),
      );
    });
    onTestFinished(() => describe.mockRestore());
    const digest = createHash('sha256')
      .update(readFileSync(join(repo, binary)))
      .digest('hex');
    const { machine, build } = await swiftpmTransfer([digest]);
    await build();
    const files = machine.requests.find((entry) => entry.method === 'build.sync')?.params.files;
    if (!Array.isArray(files)) throw new Error('Expected a SwiftPM source manifest.');
    expect(files.map((file) => file.path).toSorted()).toEqual(['.gitignore', 'package.json', ...inputs].toSorted());
    const fingerprint = manifestDigest(files);
    expect(machine.requests.find((entry) => entry.method === 'build.offer')?.params.swiftpmArtifact).toMatchObject({
      sourceDigest: fingerprint,
    });
    expect(machine.requests.find((entry) => entry.method === 'build.start')?.params.fingerprint).toBe(fingerprint);
  });

  test('a client unable to describe the package can still offload Git-visible files without cache reuse', async () => {
    writeFileSync(join(repo, '.gitignore'), 'build.log\n');
    writeFileSync(join(repo, 'build.log'), 'ignored');
    const executor = getExecutor();
    const original = executor.runFileAsync.bind(executor);
    const describe = vi
      .spyOn(executor, 'runFileAsync')
      .mockImplementation((file, args, options) =>
        file === 'swift'
          ? Promise.reject(new Error('error: requires Swift 6.5\nerror: fatalError'))
          : original(file, args, options),
      );
    onTestFinished(() => describe.mockRestore());
    const { machine, build, notes } = await swiftpmTransfer();
    await build();
    expect(machine.requests.find((entry) => entry.method === 'build.offer')?.params.swiftpmArtifact).toBeUndefined();
    const files = machine.requests.find((entry) => entry.method === 'build.sync')?.params.files;
    if (!Array.isArray(files)) throw new Error('Expected a source transfer.');
    expect(files.map((file) => file.path).toSorted()).toEqual(['.gitignore', 'package.json']);
    const start = machine.requests.find((entry) => entry.method === 'build.start')?.params;
    expect(start).toMatchObject({ platform: 'macos', fingerprint: manifestDigest(files) });
    expect(start).not.toHaveProperty('cacheArtifact');
    expect(start).not.toHaveProperty('macos.artifactInputs');
    expect(notes).toEqual([expect.stringMatching(/ignored inputs.*not sent.*requires Swift 6.5/i)]);
  });

  test('changing a file after its first frame prevents the worker from starting', async () => {
    const path = join(repo, 'large.a');
    const original = Buffer.alloc(512 * 1024, 1);
    writeFileSync(path, original);
    const digest = createHash('sha256').update(original).digest('hex');
    const { machine, choice, build } = await swiftpmTransfer([digest]);
    const send = choice.connection.sendBinary.bind(choice.connection);
    vi.spyOn(choice.connection, 'sendBinary').mockImplementationOnce(async (frame) => {
      await send(frame);
      writeFileSync(path, Buffer.alloc(original.length, 2));
    });
    expect(await build()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('large.a changed while syncing'),
    });
    expect(machine.methods).not.toContain('build.start');
  });

  it.each([
    'valid',
    'missing-plist',
    'missing-executable',
    'bad-digest',
    'symlinked-app',
    'symlinked-contents',
    'escaping-nested-link',
  ])('accepts only a complete macOS app with the verified archive digest: %s', async (kind) => {
    const linked = kind.startsWith('symlinked');
    const app = linked ? join(repo, 'outside', 'Sample.app') : join(repo, 'archive-source', 'Sample.app');
    const contents = join(app, 'Contents');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    if (kind !== 'missing-plist') writeFileSync(join(contents, 'Info.plist'), '{}');
    if (kind !== 'missing-executable') writeFileSync(join(contents, 'MacOS', 'Sample'), 'binary');
    if (kind === 'symlinked-app') {
      mkdirSync(join(repo, 'archive-source'), { recursive: true });
      symlinkSync(app, join(repo, 'archive-source', 'Sample.app'));
    }
    if (kind === 'symlinked-contents') {
      mkdirSync(join(repo, 'archive-source', 'Sample.app'), { recursive: true });
      symlinkSync(contents, join(repo, 'archive-source', 'Sample.app', 'Contents'));
    }
    if (kind === 'escaping-nested-link') {
      writeFileSync(join(repo, 'outside'), 'secret');
      writeFileSync(join(app, 'outside'), 'decoy');
      mkdirSync(join(app, 'x', 'y'), { recursive: true });
      symlinkSync('..', join(app, 'x', 'y', 'up'));
      symlinkSync('x/y/up/../../../outside', join(app, 'escape'));
    }
    const archivePath = join(repo, 'artifact.tgz');
    execFileSync('tar', ['-czf', archivePath, '-C', join(repo, 'archive-source'), 'Sample.app']);
    const archive = readFileSync(archivePath);
    const digest = kind === 'bad-digest' ? '00'.repeat(32) : createHash('sha256').update(archive).digest('hex');
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      {
        artifact: { archive, digest },
      },
    );
    machines.push(machine);
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target: {
        platform: 'macos',
        local: { stimBuild: 'b1', compat: 1, arch: 'arm64', xcode: 'Xcode 27.0', macosSdk: '27.0' },
      },
      selected: 'remote',
      here: HERE,
      machines: [credential('mini')],
      note: () => {},
    });
    if (typeof choice === 'string') throw new Error(choice);
    const outcome = await offloadBuild({
      choice,
      request: {
        platform: 'macos',
        product: 'Sample',
        infoPlist: 'Info.plist',
        bundleId: 'dev.sample.stim.test',
        resources: { 'AppIcon.icns': 'Support/icon.icns' },
        assetCatalog: 'Support/Assets.xcassets',
      },
      stagingDir: join(repo, 'fetched'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    const start = machine.requests.find((entry) => entry.method === 'build.start')!.params;
    const files = machine.requests
      .filter((entry) => entry.method === 'build.sync')
      .flatMap((entry) => entry.params.files as Array<{ path: string; kind: string; sha256: string }>);
    expect(start).toEqual({
      repo: choice.identity.repo,
      project: '',
      platform: 'macos',
      warmthProject: choice.identity.warmthProject,
      macos: {
        product: 'Sample',
        infoPlist: 'Info.plist',
        bundleId: 'dev.sample.stim.test',
        resources: { 'AppIcon.icns': 'Support/icon.icns' },
        assetCatalog: 'Support/Assets.xcassets',
      },
      fingerprint: manifestDigest(files),
      stimBuild: 'b1',
      compat: 1,
    });
    expect(outcome.ok).toBe(kind === 'valid');
    const observed = outcome.ok
      ? {
          binary: readFileSync(join(outcome.artifactPath, 'Contents', 'MacOS', 'Sample'), 'utf8'),
          compilationCache: outcome.compilationCache.status,
          ccache: outcome.ccache.status,
        }
      : { reason: outcome.reason };
    const failureReason = expect.stringContaining(
      kind === 'bad-digest'
        ? 'sha256'
        : linked
          ? 'mini returned Sample.app as or through a symbolic link'
          : kind === 'escaping-nested-link'
            ? 'an app link resolves outside its bundle'
            : kind === 'missing-plist'
              ? 'Contents/Info.plist'
              : 'Contents/MacOS/Sample',
    );
    expect(observed).toEqual(
      kind === 'valid'
        ? {
            binary: 'binary',
            compilationCache: 'unavailable',
            ccache: 'unavailable',
          }
        : {
            reason: failureReason,
          },
    );
  });
});

describe('native Xcode worker selection', () => {
  test('a worker on a Stim before peer is refused with peer-too-old and the remedy, before any offer', async () => {
    const machine = await fakeMachine(
      'old',
      offer(0.1),
      { result: { job: 'unused' } },
      { hello: () => ({ result: { capabilities: ['build'], peer: 1, server: { name: 'old', stim: '1.42.0' } } }) },
    );
    machines.push(machine);
    const result = await chooseBuildMachine({
      projectRoot: repo,
      target: TARGET,
      here: HERE,
      note: () => {},
      machines: [credential('old')],
    });
    expect(result).toBe(
      `old: peer-too-old: old runs stim 1.42.0 (peer 1), this Mac needs peer ${PEER}; run stim remote update old --to ${STIM_VERSION}, or on old run: npm i -g stim@${STIM_VERSION} && stim service install`,
    );
    expect(machine.methods).toEqual(['hello']);
  });

  test('a worker that takes only published builds turns this checkout build away before any offer', async () => {
    const refusal =
      'This machine takes only published Stim builds. To take this build, run stim settings set server.acceptClientBuilds true on it.';
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'unused' } },
      {
        jobStart: (params) =>
          params.pack === true ? { error: { code: 'forbidden', message: refusal } } : { result: { job: 'job-1' } },
      },
    );
    machines.push(machine);
    const result = await chooseBuildMachine({
      projectRoot: repo,
      target: TARGET,
      here: HERE,
      note: () => {},
      machines: [credential('mini')],
    });
    expect(result).toBe(`mini: forbidden: ${refusal}`);
    expect(machine.methods).toEqual(['hello', 'job.start']);
    expect(machine.requests[1]?.params).toMatchObject({ kind: 'offload-build', pack: true, repo: expect.any(String) });
  });

  test('a worker that cannot build Xcode is refused before offer or source upload', async () => {
    const machine = await fakeMachine('old', offer(0.1), { result: { job: 'unused' } });
    machines.push(machine);
    const result = await chooseBuildMachine({
      projectRoot: repo,
      target: { ...TARGET, native: 'xcode' },
      here: HERE,
      note: () => {},
      machines: [credential('old')],
    });
    expect(typeof result).toBe('string');
    expect(String(result)).toContain('does not support native Xcode builds');
    expect(machine.methods).toEqual(['hello']);
  });

  test('ignored native bytes refuse before the supported worker receives any source', async () => {
    const machine = await fakeMachine(
      'native',
      offer(0.1),
      { result: { job: 'unused' } },
      {
        hello: () => ({
          result: { capabilities: ['build'], peer: PEER, host: { capabilities: ['native-xcode-build'] } },
        }),
      },
    );
    machines.push(machine);
    writeFileSync(join(repo, '.gitignore'), 'private.key\n');
    writeFileSync(join(repo, 'private.key'), 'not authorized for transport');
    const snapshot = await fingerprintNativeInputs([{ name: 'repository', path: repo }], {
      excluded: [join(repo, '.git')],
      parameters: null,
    });
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target: { ...TARGET, native: 'xcode' },
      here: HERE,
      note: () => {},
      machines: [credential('native')],
    });
    if (typeof choice === 'string') throw new Error(choice);
    const result = await offloadBuild({
      choice,
      expectedFingerprint: snapshot.hash,
      request: {
        platform: 'ios',
        runtime: 'iOS-27-0',
        configuration: 'Debug',
        scheme: 'App',
        isExpo: false,
        optimizations: null,
        native: { provider: 'xcode', snapshot, cacheKey: 'a'.repeat(64), arch: 'arm64' },
      },
      stagingDir: join(repo, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('private.key is ignored or absent') });
    expect(machine.methods).toEqual(['hello', 'job.start', 'build.offer']);
  });

  test('macOS Release offload refuses an older worker before compat 15 without syncing source', async () => {
    const oldOffer = offer(0.1);
    oldOffer.toolchain.compat = 14;
    const machine = await fakeMachine(
      'old-mac',
      oldOffer,
      { result: { job: 'unused' } },
      {
        hello: () => ({
          result: { capabilities: ['build'], peer: PEER, host: { capabilities: ['native-xcode-build'] } },
        }),
      },
    );
    machines.push(machine);
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target: {
        platform: 'macos',
        local: {
          stimBuild: TARGET.local.stimBuild,
          compat: TARGET.local.compat,
          arch: TARGET.local.arch,
          xcode: TARGET.local.xcode,
          macosSdk: '15.0',
        },
        runsOnWorker: true,
      },
      here: HERE,
      selected: 'old-mac',
      note: () => {},
      machines: [credential('old-mac')],
    });
    if (typeof choice === 'string') throw new Error(choice);
    const result = await offloadBuild({
      choice,
      request: {
        platform: 'macos',
        configuration: 'release',
        product: 'App',
        infoPlist: 'Info.plist',
        bundleId: 'com.example.App',
      },
      stagingDir: join(repo, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining('offload macOS Release builds'),
    });
    expect(machine.methods).toEqual(['hello', 'job.start', 'build.offer']);
  });
});

test('native results with a different transfer digest are refused before artifact fetch', async () => {
  const snapshot = await fingerprintNativeInputs([{ name: 'repository', path: repo }], {
    excluded: [join(repo, '.git')],
    parameters: null,
  });
  const machine = await fakeMachine(
    'native',
    offer(0.1),
    { result: { job: 'j-native' } },
    {
      hello: () => ({
        result: { capabilities: ['build'], peer: PEER, host: { capabilities: ['native-xcode-build'] } },
      }),
      artifact: {
        archive: Buffer.from('not fetched'),
        digest: 'b'.repeat(64),
        fingerprint: snapshot.hash,
        sourceDigest: 'c'.repeat(64),
      },
    },
  );
  machines.push(machine);
  const choice = await chooseBuildMachine({
    projectRoot: repo,
    target: { ...TARGET, native: 'xcode' },
    here: HERE,
    note: () => {},
    machines: [credential('native')],
  });
  if (typeof choice === 'string') throw new Error(choice);
  const result = await offloadBuild({
    choice,
    expectedFingerprint: snapshot.hash,
    request: {
      platform: 'ios',
      runtime: 'iOS-27-0',
      configuration: 'Debug',
      scheme: 'App',
      isExpo: false,
      optimizations: null,
      native: { provider: 'xcode', snapshot, cacheKey: 'a'.repeat(64), arch: 'arm64' },
    },
    stagingDir: join(repo, 'staging'),
    onPhase: () => {},
    onEnter: () => {},
    onRecord: () => {},
    note: () => {},
  });
  expect(result).toMatchObject({
    ok: false,
    reason: 'The worker returned a different native source or artifact identity.',
  });
  expect(machine.methods).toEqual(['hello', 'job.start', 'build.offer', 'build.sync', 'build.start']);
});

test.each([
  { client: 'without Xcode', xcode: null, returned: 'b'.repeat(64), built: 'b'.repeat(64) },
  { client: 'with Xcode', xcode: 'Xcode 27.0', returned: 'b'.repeat(64), built: null },
  { client: 'without Xcode', xcode: null, returned: '../escape', built: null },
])(
  'a client $client takes a build under the fingerprint after the worker pod install only when it left pod install there: $returned',
  async ({ xcode, returned, built }) => {
    mkdirSync(join(repo, 'archive-source', 'Sample.app'), { recursive: true });
    writeFileSync(join(repo, 'archive-source', 'Sample.app', 'Info.plist'), 'plist');
    const archivePath = join(repo, 'artifact.tgz');
    execFileSync('tar', ['-czf', archivePath, '-C', join(repo, 'archive-source'), 'Sample.app']);
    const archive = readFileSync(archivePath);
    const digest = createHash('sha256').update(archive).digest('hex');
    const machine = await fakeMachine(
      'mini',
      offer(0.1),
      { result: { job: 'j1' } },
      { artifact: { archive, digest, fingerprint: returned } },
    );
    machines.push(machine);
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target: { ...TARGET, local: { ...TARGET.local, xcode, simulatorSdk: xcode ? '27.0' : null } },
      here: HERE,
      note: () => {},
      machines: [credential('mini')],
    });
    if (typeof choice === 'string') throw new Error(choice);
    const result = await offloadBuild({
      choice,
      expectedFingerprint: 'a'.repeat(64),
      fingerprintInputs: async () => ({
        schema: 2,
        sources: [],
        ignored: [],
        env: { set: {}, absent: [] },
        native: 'tracked',
        layout: { projectPath: null, gradleRoot: null, module: null },
        runtime: { node: '22.22', evaluator: '0'.repeat(64), packages: {} },
      }),
      request: {
        platform: 'ios',
        runtime: 'iOS-27-0',
        configuration: null,
        scheme: null,
        iosProjectPath: 'ios',
        isExpo: false,
        optimizations: null,
      },
      stagingDir: join(repo, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    const start = machine.requests.find((entry) => entry.method === 'build.start');
    expect(start?.params.podsOnWorker).toBe(xcode ? undefined : true);
    expect(result.ok ? { ok: true, builtFingerprint: result.builtFingerprint } : result).toEqual(
      built
        ? { ok: true, builtFingerprint: built }
        : { ok: false, machine: 'mini', reason: 'The worker returned a different fingerprint.' },
    );
    expect(result.ok ? readFileSync(join(result.artifactPath, 'Info.plist'), 'utf8') : null).toBe(
      built ? 'plist' : null,
    );
  },
);

test('an unverified fingerprint refuses offload before source transfer', async () => {
  const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'unused' } });
  machines.push(machine);
  const choice = await chooseBuildMachine({
    projectRoot: repo,
    target: TARGET,
    here: HERE,
    note: () => {},
    machines: [credential('mini')],
  });
  if (typeof choice === 'string') throw new Error(choice);
  const result = await offloadBuild({
    choice,
    expectedFingerprint: 'a'.repeat(64),
    fingerprintInputs: async () => ({ uncertain: 'the native inputs changed before offload' }),
    request: {
      platform: 'ios',
      runtime: 'iOS-27-0',
      configuration: null,
      scheme: null,
      iosProjectPath: 'ios',
      isExpo: false,
      optimizations: null,
    },
    stagingDir: join(repo, 'staging'),
    onPhase: () => {},
    onEnter: () => {},
    onRecord: () => {},
    note: () => {},
  });
  expect(result).toMatchObject({ ok: false, reason: 'the native inputs changed before offload' });
  const offered = machine.requests.find((entry) => entry.method === 'build.offer');
  expect(offered?.params).not.toHaveProperty('reactNativeArtifact');
  expect(machine.methods).not.toContain('build.sync');
  expect(machine.methods).not.toContain('build.start');
});

test.each([
  ['plain', false],
  ['plain', true],
  ['class', false],
  ['class', true],
] as const)('offload preserves %s cleanup refusal when cancellation=%s', async (kind, cancel) => {
  const machine = await fakeMachine('mini', offer(0.1), { result: { job: 'unused' } });
  machines.push(machine);
  const choice = await chooseBuildMachine({
    projectRoot: repo,
    target: TARGET,
    here: HERE,
    note: () => {},
    machines: [credential('mini')],
  });
  if (typeof choice === 'string') throw new Error(choice);
  const controller = new AbortController();
  const context = testContext({ signal: controller.signal });
  const failure =
    kind === 'plain'
      ? { code: 'STIM_CLAIM_UNAVAILABLE', reportCleanup: true, message: 'unverified cleanup' }
      : new WorkspaceProcessCleanupError([], 'unverified cleanup', 'Inspect the child.');
  const staging = join(repo, 'staging');
  mkdirSync(staging);
  writeFileSync(join(staging, 'input'), 'retained');
  const attempt = withAmbientContext(context, () =>
    offloadBuild({
      choice,
      expectedFingerprint: 'a'.repeat(64),
      fingerprintInputs: async () => {
        if (cancel) controller.abort();
        throw failure;
      },
      request: {
        platform: 'ios',
        runtime: 'iOS-27-0',
        configuration: null,
        scheme: null,
        iosProjectPath: 'ios',
        isExpo: false,
        optimizations: null,
      },
      stagingDir: staging,
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    }),
  );
  await expect(attempt).rejects.toBe(failure);
  await machine.closed;
  expect(readFileSync(join(staging, 'input'), 'utf8')).toBe('retained');
  expect(machine.methods).not.toContain('build.sync');
  expect(machine.methods).not.toContain('build.start');
});

describe('exact peer artifacts', () => {
  const swiftpmScenarios = [
    'hit',
    'miss',
    'corrupt',
    'changed-source',
    'changed-during-fetch',
    'crlf-listing',
    'swift-6.4-unmapped-peer',
    'swift-6.4-mapped-peer',
  ] as const;
  test.each(swiftpmScenarios)(
    'SwiftPM cache-only %s rejects incompatible apps without uploading sources or starting a compiler job',
    async (scenario) => {
      const app = join(repo, 'archive-source', 'Sample.app');
      mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
      writeFileSync(join(app, 'Contents/Info.plist'), 'SwiftPM plist');
      writeFileSync(join(app, 'Contents/MacOS/App'), 'SwiftPM executable');
      writeFileSync(join(repo, '.gitignore'), '.env\n');
      writeFileSync(join(repo, '.env'), 'private-worker-value');
      const archivePath = join(repo, 'archive.tgz');
      execFileSync('tar', ['-czf', archivePath, '-C', join(repo, 'archive-source'), 'Sample.app']);
      const archive = readFileSync(archivePath);
      const digest = createHash('sha256').update(archive).digest('hex');
      const fingerprint = 'f'.repeat(64);
      const optedOut = scenario.startsWith('swift-6.4-');
      const mapped = scenario === 'swift-6.4-mapped-peer';
      const hit = scenario === 'hit' || scenario === 'crlf-listing' || scenario === 'swift-6.4-unmapped-peer';
      const request: Extract<BuildRequest, { platform: 'macos' }> = {
        platform: 'macos',
        product: 'App',
        infoPlist: 'Info.plist',
        bundleId: 'dev.example.App',
        cacheArtifact: true,
        ...(optedOut
          ? { optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping: false } }
          : {}),
        artifactInputs: { complete: true, ignored: [], outputs: [], localFiles: ['.env'], environment: ['FLAVOR'] },
      };
      const target: BuildTarget = {
        platform: 'macos',
        local: { stimBuild: 'b1', compat: 1, arch: 'arm64', xcode: 'Xcode 27.0', macosSdk: '27.0' },
      };
      const machine = await fakeMachine(
        'swiftpm',
        {
          ...offer(3),
          capacity: { ...offer(3).capacity, declined: 'busy' },
          artifact: {
            fingerprint,
            cacheKey: `swiftpm-peer-${fingerprint}`,
            name: 'Sample.app',
            size: archive.length,
            sha256: digest,
            ...(mapped ? { prefixMapped: true } : {}),
          },
        },
        { result: { job: 'unused' } },
        {
          artifact: { archive, digest },
          cachedFetch: scenario === 'miss' || scenario === 'corrupt' ? scenario : 'hit',
          pause: scenario === 'changed-during-fetch' ? 'build.cached-artifact' : null,
        },
      );
      machines.push(machine);
      const choice = await chooseBuildMachine({
        projectRoot: repo,
        target,
        here: { ...HERE, builds: 0 },
        machines: [credential('swiftpm')],
        swiftpmArtifact: request,
        cacheOnly: true,
        note: () => {},
      });
      const offered = machine.requests.find((entry) => entry.method === 'build.offer')?.params.swiftpmArtifact;
      expect(Boolean(offered)).toBe(true);
      expect(JSON.stringify(offered ?? {})).not.toContain('private-worker-value');
      if (mapped && typeof choice !== 'string') closeOffload(choice);
      expect(typeof choice === 'string' ? choice : null).toBe(
        mapped ? 'swiftpm: no matching completed artifact' : null,
      );
      if (typeof choice === 'string') return;
      if (scenario === 'changed-source') writeFileSync(join(repo, 'package.json'), '{"changed":true}');
      const executor = getExecutor();
      const original = executor.runFileAsync.bind(executor);
      const tarSpy =
        scenario === 'crlf-listing'
          ? vi
              .spyOn(executor, 'runFileAsync')
              .mockImplementation((file, args, options) =>
                file === 'tar' && args[0] === '-tf'
                  ? Promise.resolve(
                      'Sample.app/\r\nSample.app/Contents/\r\nSample.app/Contents/Info.plist\r\nSample.app/Contents/MacOS/\r\nSample.app/Contents/MacOS/App\r\n',
                    )
                  : original(file, args, options),
              )
          : null;
      const pending = offloadBuild({
        choice,
        request,
        stagingDir: join(home, 'staging'),
        onPhase: () => {},
        onEnter: () => {},
        onRecord: () => {},
        note: () => {},
      });
      if (scenario === 'changed-during-fetch') {
        await vi.waitUntil(() => machine.methods.includes('build.cached-artifact'));
        writeFileSync(join(repo, 'package.json'), '{"changedDuringFetch":true}');
        machine.release();
      }
      const outcome = await pending;
      tarSpy?.mockRestore();
      expect(outcome.ok).toBe(hit);
      const observed = outcome.ok
        ? {
            cacheHit: outcome.cacheHit,
            syncMs: outcome.timings.syncMs,
            uploadedBytes: outcome.timings.uploadedBytes,
            workerMs: outcome.timings.workerMs,
            contents: readFileSync(join(outcome.artifactPath, 'Contents/MacOS/App'), 'utf8'),
          }
        : { stagingRemoved: !existsSync(join(home, 'staging')) };
      expect(observed).toEqual(
        hit
          ? { cacheHit: true, syncMs: 0, uploadedBytes: 0, workerMs: 0, contents: 'SwiftPM executable' }
          : { stagingRemoved: true },
      );
      expect(machine.methods).toEqual([
        'hello',
        'job.start',
        'build.offer',
        ...(scenario === 'changed-source' ? [] : ['build.cached-artifact']),
      ]);
      expect(
        machine.requests.find((entry) => entry.method === 'build.cached-artifact')?.params.swiftpmArtifact ?? null,
      ).toEqual(scenario === 'changed-source' ? null : offered);
    },
  );

  test.each(
    (['ios', 'android'] as const).flatMap((platform) =>
      (['hit', 'miss', 'corrupt'] as const).map((scenario) => ({ platform, scenario })),
    ),
  )('RN $platform cache-only $scenario skips upload and compiler admission', async ({ platform, scenario }) => {
    const name = platform === 'ios' ? 'Sample.app' : 'Sample.apk';
    const app = join(repo, 'archive-source', name);
    mkdirSync(platform === 'ios' ? app : join(repo, 'archive-source'), { recursive: true });
    writeFileSync(platform === 'ios' ? join(app, 'Info.plist') : app, 'RN bytes');
    const archivePath = join(repo, 'archive.tgz');
    execFileSync('tar', ['-czf', archivePath, '-C', join(repo, 'archive-source'), name]);
    const archive = readFileSync(archivePath),
      digest = createHash('sha256').update(archive).digest('hex');
    const fingerprint = 'f'.repeat(64);
    const target: BuildTarget =
      platform === 'ios'
        ? TARGET
        : {
            platform: 'android',
            local: { stimBuild: 'b1', compat: 1, arch: 'arm64', jdk: '17' },
            requires: { ndk: null, buildTools: null, compileSdk: null },
          };
    const request: BuildRequest =
      platform === 'ios'
        ? {
            platform: 'ios',
            runtime: 'iOS-27-0',
            configuration: null,
            scheme: null,
            isExpo: false,
            optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping: true },
            cacheArtifact: true,
          }
        : {
            platform: 'android',
            isExpo: false,
            cacheArtifact: true,
            android: { variant: null, abi: null, compilerCache: 'none', gradleBuildCache: true, pch: 'auto' },
          };
    const machine = await fakeMachine(
      'rn',
      {
        ...offer(3),
        capacity: { ...offer(3).capacity, declined: 'busy' },
        artifact: {
          fingerprint,
          cacheKey: `react-native-${platform}-${fingerprint}`,
          name,
          ...(platform === 'android' ? { androidPackage: 'dev.example.sample' } : {}),
          size: archive.length,
          sha256: digest,
        },
      },
      { result: { job: 'unused' } },
      {
        artifact: { archive, digest },
        cachedFetch: scenario,
      },
    );
    machines.push(machine);
    const choice = await chooseBuildMachine({
      projectRoot: repo,
      target,
      here: { ...HERE, builds: 0 },
      machines: [credential('rn')],
      reactNativeArtifact: { request, fingerprint: 'native-fingerprint' },
      cacheOnly: true,
      note: () => {},
    });
    expect(typeof choice).toBe('object');
    expect(Boolean(machine.requests.find((e) => e.method === 'build.offer')?.params.reactNativeArtifact)).toBe(true);
    if (typeof choice === 'string') return;
    const outcome = await offloadBuild({
      choice,
      request,
      expectedFingerprint: 'native-fingerprint',
      fingerprintInputs: replayInputs,
      stagingDir: join(repo, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(outcome.ok).toBe(scenario === 'hit');
    const observed = outcome.ok
      ? {
          cacheHit: outcome.cacheHit,
          timings: {
            syncMs: outcome.timings.syncMs,
            uploadedBytes: outcome.timings.uploadedBytes,
            workerMs: outcome.timings.workerMs,
          },
          contents: readFileSync(
            platform === 'ios' ? join(outcome.artifactPath, 'Info.plist') : outcome.artifactPath,
            'utf8',
          ),
        }
      : null;
    expect(observed).toEqual(
      scenario === 'hit'
        ? { cacheHit: true, timings: { syncMs: 0, uploadedBytes: 0, workerMs: 0 }, contents: 'RN bytes' }
        : null,
    );
    expect(machine.methods).toEqual(['hello', 'job.start', 'build.offer', 'build.cached-artifact']);
    const offered = machine.requests.find((e) => e.method === 'build.offer')?.params.reactNativeArtifact;
    expect(offered).toMatchObject({
      fingerprint: 'native-fingerprint',
      platform,
      toolchain:
        platform === 'ios'
          ? { compat: 1, arch: 'arm64', xcode: 'Xcode 27.0', simulatorSdk: '27.0', cocoapods: '1.16.2' }
          : { compat: 1, jdk: '17' },
      ...(platform === 'ios' ? { ios: { configuration: 'Debug' } } : { android: { variant: 'debug', abi: null } }),
    });
    expect(machine.requests.find((e) => e.method === 'build.cached-artifact')?.params.reactNativeArtifact).toEqual(
      offered,
    );
  });

  const gradleTarget: BuildTarget = {
    platform: 'android',
    native: 'gradle',
    local: { stimBuild: 'b1', compat: 1, arch: 'arm64', jdk: '17' },
    requires: { ndk: null, buildTools: null, compileSdk: null },
  };
  const android = {
    variant: 'debug',
    abi: 'arm64-v8a',
    gradleBuildCache: true,
    pch: 'auto',
    compilerCache: 'none',
  } as const;
  const policy = { read: true, write: true, remote: true };
  test.each(['escaping-link', 'extra-file'])(
    'Gradle peer APK %s never syncs or compiles during a cache-only lookup',
    async (scenario) => {
      writeFileSync(join(repo, '.gitignore'), 'archive-source/\narchive.tgz\nstaging/\n');
      const source = join(repo, 'archive-source');
      mkdirSync(source);
      writeFileSync(join(source, 'Sample.apk'), 'verified APK bytes');
      if (scenario === 'escaping-link') {
        rmSync(join(source, 'Sample.apk'));
        symlinkSync(repo, join(source, 'Sample.apk'));
      }
      if (scenario === 'extra-file') writeFileSync(join(source, 'Other'), 'unexpected');
      const archivePath = join(repo, 'archive.tgz');
      execFileSync('tar', [
        '-czf',
        archivePath,
        '-C',
        source,
        'Sample.apk',
        ...(scenario === 'extra-file' ? ['Other'] : []),
      ]);
      const archive = readFileSync(archivePath);
      const digest = createHash('sha256').update(archive).digest('hex');
      const transfer = await nativeGradleTransfer(repo, {
        complete: true,
        ignored: [],
        outputs: ['archive-source', 'staging'],
      });
      const artifact = {
        fingerprint: 'a'.repeat(64),
        cacheKey: 'worker-private-key',
        name: 'Sample.apk',
        size: archive.length,
        sha256: digest,
        androidPackage: 'dev.example.sample',
      };
      const machine = await fakeMachine(
        'gradle',
        {
          ...offer(3),
          capacity: { ...offer(3).capacity, declined: 'all slots busy' },
          artifact,
        },
        { result: { job: 'unused' } },
        {
          artifact: { archive, digest },
          cachedFetch: scenario === 'miss' || scenario === 'corrupt' ? scenario : 'hit',
        },
      );
      machines.push(machine);
      const query = { sourceDigest: transfer.digest, inputs: transfer.declaration, android, jdk: '17' };
      const choice = await chooseBuildMachine({
        projectRoot: repo,
        target: gradleTarget,
        here: { ...HERE, builds: 0 },
        machines: [credential('gradle')],
        gradleArtifact: query,
        cacheOnly: true,
        note: () => {},
      });
      const offerRequest = machine.requests.find((entry) => entry.method === 'build.offer')!;
      expect(offerRequest.params.gradleArtifact).toEqual({ ...query, project: '' });
      expect(machine.methods).toEqual(['hello', 'job.start', 'build.offer']);
      if (typeof choice === 'string') throw new Error(choice);
      const stagingDir = join(repo, 'staging');
      const result = await offloadBuild({
        choice,
        expectedFingerprint: null,
        request: {
          platform: 'android',
          isExpo: false,
          native: { provider: 'gradle', transfer, cache: policy },
          android: scenario === 'changed-request' ? { ...android, abi: 'x86_64' } : android,
        },
        stagingDir,
        onPhase: () => {},
        onEnter: () => {},
        onRecord: () => {},
        note: () => {},
      });
      expect(result.ok).toBe(scenario === 'hit');
      const observed = result.ok
        ? {
            cacheHit: result.cacheHit,
            androidPackage: result.androidPackage,
            syncMs: result.timings.syncMs,
            uploadedBytes: result.timings.uploadedBytes,
            workerMs: result.timings.workerMs,
            bytes: readFileSync(result.artifactPath, 'utf8'),
          }
        : { stagingRemains: existsSync(stagingDir) };
      expect(observed).toEqual(
        scenario === 'hit'
          ? {
              cacheHit: true,
              androidPackage: 'dev.example.sample',
              syncMs: 0,
              uploadedBytes: 0,
              workerMs: 0,
              bytes: 'verified APK bytes',
            }
          : { stagingRemains: false },
      );
      expect(machine.methods).toEqual([
        'hello',
        'job.start',
        'build.offer',
        ...(scenario === 'changed-request' ? [] : ['build.cached-artifact']),
      ]);
      expect(machine.requests.at(-1)?.params).toEqual(
        scenario === 'changed-request'
          ? offerRequest.params
          : {
              repo: choice.identity.repo,
              artifact: { fingerprint: artifact.fingerprint, cacheKey: artifact.cacheKey },
              gradleArtifact: { ...query, project: '' },
            },
      );
    },
  );

  test.each(['auto', 'remote', 'named'] as const)(
    'a missed Gradle APK reapplies %s placement before compiling, so only a named machine compiles while saturated',
    async (selection) => {
      const named = selection === 'named';
      writeFileSync(join(repo, '.gitignore'), 'staging/\n');
      const transfer = await nativeGradleTransfer(repo, { complete: true, ignored: [], outputs: [] });
      const machine = await fakeMachine(
        'gradle',
        {
          ...offer(4),
          artifact: {
            fingerprint: 'a'.repeat(64),
            cacheKey: 'worker-key',
            name: 'Sample.apk',
            size: 10,
            sha256: 'b'.repeat(64),
            androidPackage: 'dev.example.sample',
          },
          toolchain: { ...TOOLCHAIN, jdk: '17', androidSdk: { ndk: [], buildTools: [], platforms: [] } },
        },
        { result: { job: 'new-build' } },
        {
          cachedFetch: 'miss',
        },
      );
      machines.push(machine);
      const choice = await chooseBuildMachine({
        projectRoot: repo,
        target: gradleTarget,
        selected: named ? 'gradle' : selection,
        here: { ...HERE, builds: 0, loadPerCore: 3 },
        machines: [credential('gradle')],
        gradleArtifact: { sourceDigest: transfer.digest, inputs: transfer.declaration, android },
        note: () => {},
      });
      if (typeof choice === 'string') throw new Error(choice);
      const result = await offloadBuild({
        choice,
        expectedFingerprint: null,
        request: {
          platform: 'android',
          isExpo: false,
          native: { provider: 'gradle', transfer, cache: policy },
          android,
        },
        stagingDir: join(repo, 'staging'),
        onPhase: () => {},
        onEnter: () => {},
        onRecord: () => {},
        note: () => {},
      });
      expect(result.ok).toBe(false);
      expect(machine.methods.includes('build.start')).toBe(named);
      expect(
        machine.requests
          .filter((entry) => entry.method === 'build.offer')
          .map((entry) => Boolean(entry.params.gradleArtifact)),
      ).toEqual([true, false]);
    },
  );

  it.each(['escaping-link', 'chained-escaping-link'] as const)(
    'reuses verified bytes without syncing or compiling; %s',
    async (cachedFetch: 'hit' | 'miss' | 'corrupt' | 'escaping-link' | 'chained-escaping-link' | 'extra-file') => {
      const app = join(repo, 'archive-source', 'Sample.app');
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, 'Info.plist'), 'verified plist');
      if (cachedFetch === 'escaping-link') symlinkSync(repo, join(app, 'Outside'));
      if (cachedFetch === 'chained-escaping-link') {
        writeFileSync(join(repo, 'outside'), 'secret');
        writeFileSync(join(app, 'outside'), 'decoy');
        mkdirSync(join(app, 'x', 'y'), { recursive: true });
        symlinkSync('..', join(app, 'x', 'y', 'up'));
        symlinkSync('x/y/up/../../../outside', join(app, 'escape'));
      }
      if (cachedFetch === 'extra-file') writeFileSync(join(repo, 'archive-source', 'Other'), 'outside');
      const archivePath = join(repo, 'archive.tgz');
      execFileSync('tar', [
        '-czf',
        archivePath,
        '-C',
        join(repo, 'archive-source'),
        'Sample.app',
        ...(cachedFetch === 'extra-file' ? ['Other'] : []),
      ]);
      const archive = readFileSync(archivePath);
      const digest = createHash('sha256').update(archive).digest('hex');
      const identity = { fingerprint: 'native-source', cacheKey: 'native-source-sdk27-arm64-target' };
      const cachedOffer = {
        ...offer(3),
        toolchain: { ...TOOLCHAIN, simulatorSdk: '28.0' },
        capacity: { ...offer(3).capacity, declined: 'all slots busy' },
        artifact: { ...identity, name: 'Sample.app', size: archive.length, sha256: digest },
      };
      const machine = await fakeMachine(
        'cached',
        cachedOffer,
        { result: { job: 'unused' } },
        {
          hello: () => ({
            result: { capabilities: ['build'], peer: PEER, host: { capabilities: ['native-xcode-build'] } },
          }),
          artifact: { archive, digest },
          cachedFetch:
            cachedFetch === 'escaping-link' || cachedFetch === 'chained-escaping-link' || cachedFetch === 'extra-file'
              ? 'hit'
              : cachedFetch,
        },
      );
      machines.push(machine);
      const choice = await chooseBuildMachine({
        projectRoot: repo,
        target: { ...TARGET, native: 'xcode' },
        here: { ...HERE, builds: 0 },
        machines: [credential('cached')],
        artifact: identity,
        cacheOnly: true,
        note: () => {},
      });
      if (typeof choice === 'string') throw new Error(choice);
      const stagingDir = join(repo, 'staging');
      const outcome = await offloadBuild({
        choice,
        expectedFingerprint: identity.fingerprint,
        request: {
          platform: 'ios',
          native: {
            provider: 'xcode',
            snapshot: { hash: identity.fingerprint, entries: [], parameters: {} },
            cacheKey: identity.cacheKey,
            arch: 'arm64',
          },
          runtime: 'iOS-27-0',
          configuration: 'Debug',
          scheme: 'Sample',
          isExpo: false,
          optimizations: null,
        },
        stagingDir,
        onPhase: () => {},
        onEnter: () => {},
        onRecord: () => {},
        note: () => {},
      });
      expect(outcome.ok).toBe(cachedFetch === 'hit');
      const observed = outcome.ok
        ? {
            cacheHit: outcome.cacheHit,
            timings: {
              syncMs: outcome.timings.syncMs,
              uploadedBytes: outcome.timings.uploadedBytes,
              workerMs: outcome.timings.workerMs,
            },
            plist: readFileSync(join(outcome.artifactPath, 'Info.plist'), 'utf8'),
          }
        : { stagingRemoved: !existsSync(stagingDir), reason: outcome.reason };
      const failureReason = expect.stringContaining(
        cachedFetch === 'escaping-link' || cachedFetch === 'chained-escaping-link'
          ? 'an app link resolves outside its bundle'
          : '',
      );
      expect(observed).toEqual(
        cachedFetch === 'hit'
          ? { cacheHit: true, timings: { syncMs: 0, uploadedBytes: 0, workerMs: 0 }, plist: 'verified plist' }
          : { stagingRemoved: true, reason: failureReason },
      );
      expect(machine.methods).toEqual(['hello', 'job.start', 'build.offer', 'build.cached-artifact']);
      const lookup = machine.requests.find((entry) => entry.method === 'build.offer');
      expect(lookup?.params.artifact).toEqual(identity);
    },
  );
});

test('exact completed artifacts rank ahead of warm idle builders, but another target or SDK remains a miss', () => {
  const identity = { fingerprint: 'native', cacheKey: 'sdk27-arm64-targetA' };
  const cached = {
    ...offer(3),
    capacity: { ...offer(3).capacity, declined: 'busy' },
    artifact: { ...identity, name: 'Sample.app', size: 10, sha256: 'a'.repeat(64) },
  };
  const base = {
    mode: 'force' as const,
    here: HERE,
    target: TARGET,
    offers: [
      { machine: 'idle', offer: offer(0.1) },
      { machine: 'cached', offer: cached },
    ],
  };
  expect(pickOffer({ ...base, artifact: identity }).order).toEqual([1, 0]);
  expect(pickOffer({ ...base, artifact: { ...identity, cacheKey: 'sdk28-arm64-targetA' } }).order).toEqual([0]);
  expect(
    pickOffer({ ...base, artifact: { ...identity, cacheKey: 'sdk27-arm64-targetB' }, cacheOnly: true }).order,
  ).toEqual([]);
  expect(pickOffer({ ...base, artifact: identity, selected: 'idle' }).order).toEqual([0]);
});
