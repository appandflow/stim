import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeSecret, newSecret } from '@stim-cli/core/noise-session';
import {
  deviceHostArea,
  deviceHostRoot,
  readHostedWindowsApp,
  readHostedLinuxApp,
  linuxAppState,
  readHostedSessions,
  windowsAppState,
  deviceHostMachinesFile,
  loadConfig,
  readBuildAreas,
  readWorkspaceState,
  readWorkspaceTests,
  stimBuildId,
  type Endpoint,
  type MachineCredential,
} from '@stim-cli/core/state';
import { processGroupAlive, readClaimSet } from '@stim-cli/core/ownership-claim';
import Ajv2020 from 'ajv/dist/2020.js';
import { protocolJsonSchema } from '../src/protocol.ts';
import { startServer, type RunningServer } from '../src/server.ts';
import * as registry from '../src/registry.ts';
import { BuildWorkerRoot } from '../src/build.ts';
import { readBuildClients, revokeDevice, storeSetupSecret } from '../src/registry.ts';

// The engine store installs the packed build's dependencies from the registry; a cache that survives runs keeps that
// fast without naming the developer's own ~/.npm.
const NPM_TEST_CACHE = fileURLToPath(new URL('../../../node_modules/.cache/stim-test-npm', import.meta.url));
import { dropBuildAreas } from '../../stim-cli/src/offload/build-areas.ts';
import { BuildConnection, repoIdentity } from '../../stim-cli/src/offload/client.ts';
import { reachMachine, realIo } from '../../stim-cli/src/offload/tailnet.ts';
import { removeTree } from '../../stim-cli/src/engine-store/tree.ts';
import { listTestSlots } from '../../stim-cli/src/engine/test-slots.ts';

const stimPackage = fileURLToPath(new URL('../../stim-cli/', import.meta.url));
const stimCli = join(stimPackage, 'dist', 'cli.mjs');
const { version } = JSON.parse(readFileSync(join(stimPackage, 'package.json'), 'utf8'));

const validator = new Ajv2020({ strict: false });
validator.addSchema(protocolJsonSchema(), 'protocol');
const validateRefusal = validator.compile({ $ref: 'protocol#/$defs/ProtocolError' });

let home: string;
let server: RunningServer | null = null;
let port = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-job-'));
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_ENGINE_ROOT', join(home, 'engine'));
  vi.stubEnv('STIM_ACCESS_TICKET', undefined);
});

afterEach(async () => {
  await server?.close();
  server = null;
  vi.unstubAllEnvs();
  removeTree(home);
});

async function startWorker(attached = false, busy?: (count: number) => void): Promise<Endpoint> {
  server = await startServer({
    ...(busy ? { busy } : {}),
    hosts: ['127.0.0.1'],
    port: 0,
    stimCli,
    buildLimits: process.platform === 'win32' ? { minFreeBytes: 1024 ** 3 } : undefined,
    name: 'Worker',
    attached,
    stimVersion: version,
    serverVersion: version,
    env: { ...process.env, npm_config_offline: 'false', npm_config_cache: NPM_TEST_CACHE },
    tailscale: null,
    tailscaleState: { state: 'not-running', backendState: 'Stopped' },
    statusAtBoot: false,
    record: false,
    history: false,
    frameHelper: null,
    pushEndpoint: 'http://127.0.0.1:9/push',
    pullRequests: async () => new Map(),
  });
  await server.ready;
  port = server.addresses[0]!.port;
  return { url: `ws://127.0.0.1:${port}`, servername: 'worker', host: `127.0.0.1:${port}` };
}

async function paired(
  attached = false,
  busy?: (count: number) => void,
  capabilities: Parameters<typeof storeSetupSecret>[1] = ['build'],
): Promise<{ endpoint: Endpoint; credential: MachineCredential }> {
  const endpoint = await startWorker(attached, busy);
  const ticket = newSecret();
  storeSetupSecret(decodeSecret(ticket)!, capabilities, new Date(Date.now() + 60_000).toISOString());
  const outcome = await reachMachine({
    machine: 'worker',
    access: 'build',
    endpoint,
    address: 'worker.tail1.ts.net',
    credential: {
      machine: 'worker',
      transport: 'tailscale',
      address: 'worker.tail1.ts.net',
      state: 'pending',
      requestedAt: new Date().toISOString(),
      ticket,
    },
    other: () => undefined,
    persist: () => {},
    fix: false,
    deviceName: 'Laptop',
    setupFlags: ['build'],
    serverVersion: version,
    io: realIo,
    tickets: new Map(),
  });
  if (outcome.state !== 'approved') throw new Error(`not approved: ${outcome.state}`);
  return { endpoint, credential: outcome.credential };
}

async function open(endpoint: Endpoint, credential: MachineCredential): Promise<BuildConnection> {
  const connection = await BuildConnection.open(endpoint, credential.serverKey!, 5000);
  if (!(connection instanceof BuildConnection)) throw new Error(connection.failure);
  return connection;
}

const busy = async (): Promise<{ builds: number; tests: number }> =>
  ((await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { busy: { builds: number; tests: number } }).busy;

const runningJobs = async (): Promise<number> => (await busy()).builds;

const runningTests = async (): Promise<number> => (await busy()).tests;

const IDLE_CONFIG = { server: { maxLoadPerCore: 1000 }, concurrency: { maxTests: 2 } };

/** A worker whose client holds only the test approval, the client's credential for it, and an idle-machine config. */
async function testWorker(): Promise<{ endpoint: Endpoint; credential: MachineCredential; machine: string }> {
  const { endpoint, credential } = await paired(false, undefined, ['build', 'test']);
  revokeDevice(readBuildClients()[0]?.id ?? '');
  writeFileSync(join(home, 'config.json'), JSON.stringify(IDLE_CONFIG));
  const machine = `local:127.0.0.1:${port}`;
  writeFileSync(
    join(home, 'build-machines.json'),
    JSON.stringify({ version: 2, machines: [{ ...credential, machine, transport: 'local', address: '127.0.0.1' }] }),
  );
  return { endpoint, credential, machine };
}

/** A git checkout with a package.json and, unless `files` adds one, no lockfile, so the worker installs nothing. */
function checkout(files: Record<string, unknown> = {}): string {
  const app = join(home, 'app');
  mkdirSync(app);
  for (const [name, value] of Object.entries({ 'package.json': { name: 'app', private: true }, ...files }))
    writeFileSync(join(app, name), JSON.stringify(value));
  execFileSync('git', ['init', '-q'], { cwd: app });
  execFileSync('git', ['add', '.'], { cwd: app });
  return app;
}

/** `stim test` of `script` in `app`, with `--remote machine`, or with no flag when `machine` is null. */
function stimTest(app: string, machine: string | null, script: string, onStdout?: (text: string) => void) {
  const flag = machine === null ? [] : ['--remote', machine];
  const child = spawn(process.execPath, [stimCli, 'test', ...flag, '--', 'node', '-e', script], {
    cwd: app,
    env: process.env,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
    onStdout?.(stdout);
  });
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const exited = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once('close', (code) => resolve({ code, stdout, stderr })),
  );
  return { child, exited, output: () => stdout, progress: () => stderr };
}

test('a build-only approval cannot reserve a hosted desktop app', async () => {
  const { endpoint, credential } = await paired();
  const connection = await open(endpoint, credential);
  try {
    expect(
      await connection.request('device-host.reserve', {
        workspace: home,
        platform: process.platform === 'linux' ? 'linux' : 'windows',
        slot: 'default',
        attempt: 'test',
      }),
    ).toHaveProperty('error');
    expect(await BuildConnection.open(endpoint, credential.serverKey ?? '', 5000, 'device-host')).toMatchObject({
      refused: true,
    });
  } finally {
    connection.close();
  }
});

test('a hosting approval cannot start a build after the build approval is removed', async () => {
  const { endpoint, credential } = await paired(false, undefined, ['build', 'device-host']);
  revokeDevice(readBuildClients()[0]?.id ?? '');
  expect(registry.readDeviceHostClients()).toHaveLength(1);
  expect(await BuildConnection.open(endpoint, credential.serverKey ?? '', 5000)).toMatchObject({ refused: true });
  expect(await runningJobs()).toBe(0);
});

async function desktopWorker() {
  const { credential } = await paired(false, undefined, ['build', 'device-host']);
  const machine = `local:127.0.0.1:${port}`;
  const local = { ...credential, machine, transport: 'local', address: '127.0.0.1' };
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      server: { maxLoadPerCore: 1000 },
      concurrency: { maxBuilds: 1, maxDevices: 1 },
      remote: { machines: [machine], buildPoolDisabled: ['local'], devicePoolDisabled: ['local'] },
    }),
  );
  writeFileSync(join(home, 'build-machines.json'), JSON.stringify({ version: 2, machines: [local] }));
  writeFileSync(
    deviceHostMachinesFile(),
    JSON.stringify({ version: 2, machines: [{ ...local, deviceId: registry.readDeviceHostClients()[0]?.id }] }),
  );
  return machine;
}
function desktopCli(app: string) {
  return async (...args: string[]) =>
    (
      await promisify(execFile)(process.execPath, [stimCli, ...args, '--json'], {
        cwd: app,
        env: process.env,
        timeout: 120000,
      })
    ).stdout;
}

test.skipIf(process.platform !== 'linux')(
  'Linux offload stages a silent build, replaces its live hosted app and releases the slot',
  async () => {
    const machine = await desktopWorker();
    const app = checkout({
      '.stim.json': { linux: { buildCommand: 'sh build.sh', executable: 'out/runner', arguments: ['worker output'] } },
    });
    writeFileSync(
      join(app, 'build.sh'),
      'set -e\nmkdir -p out\ncp runner out/runner\nchmod +x out/runner\necho sibling >out/marker.dat\n',
    );
    writeFileSync(join(app, 'runner'), '#!/bin/sh\necho "$1 $(cat "$(dirname "$0")/marker.dat")"\nsleep 300 &\nwait\n');
    const cli = desktopCli(app);
    const launch = async (remote: string, build: string) => {
      const result = JSON.parse(await cli('linux', '--remote', remote, '--remote-build', build));
      expect(result).toMatchObject({
        build: { state: 'ok', offloadedTo: machine },
        host: { machine },
        launched: true,
        pid: null,
      });
      const record = readHostedLinuxApp(join(deviceHostArea(result.host.session), 'home'));
      expect(linuxAppState(record)?.state).toBe('running');
      if (!record?.app) throw new Error('Missing hosted Linux process.');
      return { pid: record.app.pid, session: result.host.session };
    };
    const stopped = ({ pid, session }: { pid: number; session: string }) => {
      expect(processGroupAlive(pid)).toBe(false);
      expect(readClaimSet(join(deviceHostRoot(), session + '.claims'))).toMatchObject({ live: [], unresolved: [] });
      expect(readHostedSessions().find((s) => s.id === session)?.state).toBe('stopped');
    };
    let last;
    try {
      const first = await launch(machine, machine);
      expect(JSON.parse(await cli('status')).environments).toContainEqual(
        expect.objectContaining({
          linux: expect.objectContaining({
            state: 'running',
            host: expect.objectContaining({ machine, session: first.session }),
          }),
        }),
      );
      expect(await cli('logs', '--source', 'client')).toContain('worker output sibling');
      await expect(cli('linux', '--remote', 'local')).rejects.toThrow('Run stim stop before changing hosts.');
      last = await launch('auto', 'auto');
      expect(last.session).not.toBe(first.session);
      stopped(first);
    } finally {
      await cli('stop');
    }
    stopped(last);
    expect(await runningJobs()).toBe(0);
  },
  180000,
);

test.skipIf(process.platform !== 'win32')(
  'Windows offload builds, hosts, streams logs and drains the owned app on stop',
  async () => {
    const machine = await desktopWorker();
    const app = checkout({
      '.stim.json': {
        windows: {
          buildCommand:
            'powershell.exe -NoProfile -NonInteractive -Command "New-Item out -ItemType Directory -Force | Out-Null; Add-Type -Path Runner.cs -OutputAssembly out/Runner.exe -OutputType ConsoleApplication -ErrorAction Stop; Write-Output build-marker"',
          executable: 'out/Runner.exe',
          arguments: ['hosted-marker'],
        },
      },
    });
    writeFileSync(
      join(app, 'Runner.cs'),
      'class Runner { static void Main(string[] args) { System.Console.WriteLine(args[0]); System.Threading.Thread.Sleep(-1); } }',
    );
    const cli = desktopCli(app);
    const result = JSON.parse(await cli('windows', '--remote', machine, '--remote-build', machine));
    const launched = readHostedWindowsApp(join(deviceHostArea(result.host.session), 'home'));
    try {
      expect(result).toMatchObject({
        build: { state: 'ok', offloadedTo: machine },
        host: { machine },
        launched: true,
        pid: null,
      });
      expect(windowsAppState(launched)?.state).toBe('running');
      expect(await cli('status')).toContain(result.host.session);
      const logs = await cli('logs');
      expect(logs).toContain('build-marker');
      expect(logs).toContain('hosted-marker');
    } finally {
      await cli('stop');
    }
    expect(windowsAppState(launched)?.state).toBe('stopped');
    expect(await runningJobs()).toBe(0);
  },
  180000,
);

test('counts an offload from the accepted package upload until its connection ends', async () => {
  const counts: number[] = [];
  const { endpoint, credential } = await paired(false, (count) => counts.push(count));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { acceptClientBuilds: true } }));
  const connection = await open(endpoint, credential);
  const base = { kind: 'offload-probe', stim: version, build: 'a'.repeat(12), repo: 'app' };
  const asked = await connection.request('job.start', {
    ...base,
    package: { name: 'stim.tgz', size: 2, sha256: 'a'.repeat(64) },
  });
  expect(asked).toHaveProperty('result.upload');
  await connection.sendBinary(Buffer.from('a'));
  expect(counts.at(-1)).toBe(1);
  connection.close();
  for (let i = 0; i < 500 && counts.at(-1) !== 0; i++) await new Promise((done) => setTimeout(done, 10));
  expect(counts.at(-1)).toBe(0);
});

test.each([
  ['revoked', 'access', 'no longer grants'],
  ['removing', 'access', 'removing this build client'],
  ['draining', 'draining', 'updating'],
] as const)('job.start classifies %s admission without changing its error code', async (state, reason, message) => {
  const { endpoint, credential } = await paired();
  const connection = await open(endpoint, credential);
  const approved = registry.readRegistries();
  const read = state === 'revoked' ? vi.spyOn(registry, 'readRegistries') : undefined;
  try {
    if (read) {
      vi.spyOn(BuildWorkerRoot.prototype, 'serve').mockImplementation(() => {
        read.mockReturnValue({
          ...approved,
          build: approved.build.map((entry) => ({
            ...entry,
            capabilities: entry.capabilities.filter((capability) => capability !== 'build'),
          })),
        });
      });
    } else if (state === 'removing') {
      vi.spyOn(BuildWorkerRoot.prototype, 'removing').mockReturnValue(true);
    } else {
      vi.spyOn(BuildWorkerRoot.prototype, 'drained', 'get').mockReturnValue('This machine is updating.');
    }
    for (const kind of ['offload-build', 'offload-probe'] as const) {
      read?.mockReturnValue(approved);
      const answer = await connection.request('job.start', { kind, stim: version, build: 'a'.repeat(12), repo: 'app' });
      expect('error' in answer && validateRefusal(answer.error)).toBe(true);
      expect(answer).toMatchObject({
        error: { code: 'build-busy', reason, message: expect.stringContaining(message) },
      });
      read?.mockReturnValue(approved);
      expect(await connection.startJob(kind, 'app', false)).toMatchObject({
        code: 'build-busy',
        refusalReason: reason,
      });
    }
    expect(await runningJobs()).toBe(0);
  } finally {
    vi.restoreAllMocks();
    connection.close();
  }
});

test('an attached server refuses each offload job before starting it or accepting a package', async () => {
  const { endpoint, credential } = await paired(true);
  const connection = await open(endpoint, credential);
  const base = { stim: version, build: 'a'.repeat(12), repo: 'app' };
  for (const kind of ['offload-build', 'offload-probe']) {
    for (const payload of [{ pack: true }, { package: { name: 'stim.tgz', size: 1, sha256: 'a'.repeat(64) } }]) {
      const answer = await connection.request('job.start', { ...base, kind, ...payload });
      expect('error' in answer && validateRefusal(answer.error)).toBe(true);
      expect(answer).toMatchObject({
        error: { code: 'build-busy', reason: 'attached', message: expect.stringContaining('stim serve') },
      });
    }
  }
  expect(await runningJobs()).toBe(0);
  expect(existsSync(join(home, 'engine'))).toBe(false);
  connection.close();
});

test('job.start runs the running build as __job: frames pass both ways, EOF and SIGTERM end the job', async () => {
  const { endpoint, credential } = await paired();
  const connection = await open(endpoint, credential);
  expect(await connection.startJob('offload-build', 'app', false)).toBeNull();
  const offer = await connection.request('build.offer', { repo: 'app' }, 60_000);
  expect(offer).toMatchObject({ result: { capacity: { running: 0 }, warm: { checkout: false } } });
  expect(await connection.request('build.attach', { job: 'none' })).toMatchObject({
    error: { code: 'bad-request', message: 'No such build job for this device; it ended or was cancelled.' },
  });
  const big = 'x'.repeat(40_000);
  expect(await connection.request('build.cancel', { job: big })).toMatchObject({ error: { code: 'bad-request' } });
  expect(await runningJobs()).toBe(1);
  connection.close();
  await vi.waitFor(async () => expect(await runningJobs()).toBe(0), { timeout: 10_000 });

  const dropped = await open(endpoint, credential);
  expect(await dropped.startJob('offload-build', 'app', false)).toBeNull();
  const job = dropped.job!;
  dropped.drop();
  const again = await open(endpoint, credential);
  expect(await again.attachJob(job)).toMatchObject({ result: { job } });
  expect(await again.request('build.offer', { repo: 'app' }, 60_000)).toHaveProperty('result.capacity');
  revokeDevice(readBuildClients()[0]?.id ?? '');
  await vi.waitFor(() => expect(again.failure).not.toBeNull(), { timeout: 10_000 });
  await vi.waitFor(async () => expect(await runningJobs()).toBe(0), { timeout: 10_000 });
}, 120_000);

test('a probe job answers only build.offer', async () => {
  const { endpoint, credential } = await paired();
  const connection = await open(endpoint, credential);
  expect(await connection.startJob('offload-probe', 'app', false)).toBeNull();
  expect(await connection.request('build.sync', { repo: 'app', files: [], done: true })).toMatchObject({
    error: { code: 'unknown-method' },
  });
  expect(await connection.request('build.offer', { repo: 'app' }, 60_000)).toHaveProperty('result.toolchain');
  connection.close();
}, 120_000);

test('a build the worker lacks runs from the packed tarball only under server.acceptClientBuilds', async () => {
  const { endpoint, credential } = await paired();
  const copy = join(home, 'checkout');
  for (const entry of ['package.json', 'bin', 'dist', 'shim', 'skill', 'README.md', 'LICENSE'])
    cpSync(join(stimPackage, entry), join(copy, entry), { recursive: true });
  writeFileSync(join(copy, 'dist', 'zz-job-test.mjs'), 'export {};\n');
  const build = stimBuildId(join(copy, 'dist'), join(home, 'engine'))!;
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', home], { cwd: copy, stdio: 'ignore' });
  const name = readdirSync(home).find((each) => each.endsWith('.tgz'))!;
  const bytes = readFileSync(join(home, name));
  const pack = { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const base = { kind: 'offload-probe', stim: version, build, repo: 'app' };

  const connection = await open(endpoint, credential);
  expect(await connection.request('job.start', { ...base, pack: true })).toMatchObject({
    error: {
      code: 'forbidden',
      message:
        'This machine takes only published Stim builds. To take this build, run stim settings set server.acceptClientBuilds true on it.',
    },
  });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { acceptClientBuilds: true } }));
  expect(await connection.request('job.start', { ...base, pack: true })).toMatchObject({
    error: { code: 'job-needs-package' },
  });
  const asked = await connection.request('job.start', { ...base, package: pack });
  const upload = (asked as { result: { upload: string } }).result.upload;
  for (let offset = 0; offset < bytes.length; offset += 60 * 1024)
    await connection.sendBinary(bytes.subarray(offset, offset + 60 * 1024));
  const reply = await connection.request('job.start', { ...base, upload }, 600_000);
  expect(reply).toHaveProperty('result.job');
  expect(readFileSync(join(home, 'engine', build, '.stim-manifest.json'), 'utf8')).toContain(`"build": "${build}"`);
  expect(await connection.request('build.offer', { repo: 'app' }, 60_000)).toHaveProperty('result.toolchain');
  connection.close();
}, 660_000);

test('an offload-test job needs the test approval, and a test record starts no build or probe job', async () => {
  const { endpoint, credential } = await paired(false, undefined, ['build', 'test']);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { maxLoadPerCore: 1000 } }));
  const builder = await open(endpoint, credential);
  expect(await builder.startJob('offload-test', 'app', false)).toMatchObject({
    code: 'forbidden',
    failure: expect.stringContaining('test access'),
  });
  expect(await builder.startJob('offload-build', 'app', false)).toBeNull();
  expect(
    await builder.request('test.start', {
      repo: 'app',
      dir: '',
      argv: ['true'],
      script: null,
      manager: 'npm',
      extra: [],
    }),
  ).toMatchObject({ error: { code: 'unknown-method' } });
  builder.close();
  revokeDevice(readBuildClients()[0]?.id ?? '');
  const tester = await BuildConnection.open(endpoint, credential.serverKey ?? '', 5000, 'test');
  if (!(tester instanceof BuildConnection)) throw new Error(tester.failure);
  for (const kind of ['offload-build', 'offload-probe'] as const)
    expect(await tester.startJob(kind, 'app', false)).toMatchObject({ code: 'forbidden' });
  expect(await tester.startJob('offload-test', 'app', false)).toBeNull();
  expect(await tester.request('test.offer', { repo: 'app' }, 60_000)).toMatchObject({ result: { declined: null } });
  expect(await tester.request('build.offer', { repo: 'app' })).toMatchObject({ error: { code: 'unknown-method' } });
  expect(await runningTests()).toBe(1);
  tester.close();
  await vi.waitFor(async () => expect(await runningTests()).toBe(0), { timeout: 10_000 });
}, 120_000);

test.skipIf(process.platform !== 'win32')(
  'stim test runs on a Windows worker that never built the checkout',
  async () => {
    const { machine } = await testWorker();
    const app = realpathSync.native(checkout());
    const { code, stdout, stderr } = await stimTest(app, machine, "console.log('ran')").exited;
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: 'ran\n', stderr: expect.any(String) });
    await vi.waitFor(async () => expect(await runningTests()).toBe(0), { timeout: 10_000 });
  },
  180_000,
);

describe.skipIf(process.platform === 'win32')('stim test on a worker', () => {
  test('runs the command in the synced checkout there and relays its output and exit status', async () => {
    const { machine } = await testWorker();
    const app = checkout();
    const { exited } = stimTest(
      app,
      machine,
      "process.stdout.write('x'.repeat(300000) + '\\n'); console.log('out-line', require('node:path').basename(process.cwd())); console.error('err-line'); process.exitCode = 3",
    );
    const { code, stdout, stderr } = await exited;
    expect({ code, stdout, stderr }).toMatchObject({
      code: 3,
      stdout: expect.stringContaining(`${'x'.repeat(300000)}\nout-line src`),
      stderr: expect.stringContaining('err-line'),
    });
    expect(stderr).toContain(`running on ${machine}`);
    await vi.waitFor(async () => expect(await runningTests()).toBe(0), { timeout: 10_000 });
    expect(listTestSlots().filter((slot) => slot.alive)).toEqual([]);
    const recorded = readWorkspaceTests(readWorkspaceState(realpathSync(app)));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      placement: 'remote',
      machine,
      status: 'failed',
      exitCode: 3,
      errorTail: expect.stringContaining('err-line'),
    });
    expect(Buffer.byteLength(recorded[0]?.errorTail ?? '', 'utf8')).toBeLessThanOrEqual(2048);
  }, 180_000);

  test('stim build --remote runs under a build slot there, which a nested stim build shares, and relays its bytes', async () => {
    const { machine } = await testWorker();
    const app = checkout();
    const script = `const slots = require('node:fs').readdirSync(${JSON.stringify(join(home, 'build-slots'))}, { recursive: true });
const nested = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(stimCli)}, 'build', '--no-wait', '--', 'node', '-e', ''], { env: { ...process.env, STIM_MAX_BUILDS: '1' }, encoding: 'utf8' });
process.stdout.write(Buffer.from([0xff, 0x0a]));
console.log(JSON.stringify({ jobs: process.env.CARGO_BUILD_JOBS, dir: require('node:path').basename(process.cwd()), held: slots.length > 0, nested: nested.status }));
process.exitCode = 3;`;
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CARGO_BUILD_JOBS;
    const child = spawn(process.execPath, [stimCli, 'build', '--remote', machine, '--', 'node', '-e', script], {
      cwd: app,
      env,
    });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const code = await new Promise((resolve) => child.once('close', resolve));
    const bytes = Buffer.concat(stdout);
    expect({ code, stderr }).toEqual({ code: 3, stderr: expect.stringContaining('node exited 3 after') });
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0x0a]);
    expect(JSON.parse(bytes.subarray(2).toString())).toEqual({
      jobs: expect.stringMatching(/^[1-9]\d*$/),
      dir: 'src',
      held: true,
      nested: 0,
    });
    const state = readWorkspaceState(realpathSync(app));
    expect(readWorkspaceTests(state)).toEqual([]);
    expect(readBuildAreas(state)).toMatchObject([{ machine, checkout: realpathSync(app) }]);
  }, 180_000);

  test('a local network worker that approved only test runs gets its key pinned once confirmed, and takes the run test.remote sends', async () => {
    const endpoint = await startWorker();
    const machine = `local:127.0.0.1:${port}`;
    const ticket = newSecret();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const secret = decodeSecret(ticket);
    if (!secret) throw new Error('newSecret made a ticket decodeSecret cannot read');
    storeSetupSecret(secret, ['test'], expiresAt);
    const asked: string[] = [];
    const reach = (credential: MachineCredential) =>
      reachMachine({
        machine,
        access: 'build',
        endpoint,
        address: '127.0.0.1',
        credential,
        other: () => undefined,
        persist: () => {},
        fix: false,
        deviceName: 'Laptop',
        setupFlags: ['build'],
        serverVersion: version,
        io: realIo,
        tickets: new Map(),
        confirmKey: async (key) => {
          asked.push(key);
          return true;
        },
      });
    const requested = {
      machine,
      transport: 'local' as const,
      address: '127.0.0.1',
      state: 'pending' as const,
      requestedAt: new Date().toISOString(),
      ticket,
      expiresAt,
    };
    const first = await reach(requested);
    const serverKey = first.state === 'not-asked' ? undefined : first.credential?.serverKey;
    expect({ state: first.state, serverKey, asked }).toEqual({
      state: 'pending',
      serverKey: expect.any(String),
      asked: [serverKey],
    });
    const listed = await reach({ ...requested, serverKey });
    expect(listed.state === 'not-asked' ? undefined : listed.credential?.serverKey).toBe(serverKey);
    expect(asked).toHaveLength(1);

    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...IDLE_CONFIG, test: { remote: machine } }));
    writeFileSync(
      join(home, 'build-machines.json'),
      JSON.stringify({ version: 2, machines: [{ ...requested, serverKey }] }),
    );
    const app = checkout();
    const { code, stdout } = await stimTest(
      app,
      null,
      "console.log('ran', require('node:path').basename(process.cwd()))",
    ).exited;
    expect({ code, stdout }).toEqual({ code: 0, stdout: 'ran src\n' });
    const checkoutRoot = realpathSync(app);
    const areas = readBuildAreas(readWorkspaceState(checkoutRoot));
    expect(areas).toMatchObject([{ machine, kind: 'test', checkout: checkoutRoot }]);
    await vi.waitFor(async () => expect(await runningTests()).toBe(0), { timeout: 10_000 });
    removeTree(app);
    expect(await dropBuildAreas(areas)).toMatchObject([{ dropped: true }]);
  }, 180_000);

  test('a run whose dependency install fails there runs here under remote, and is refused for a named machine', async () => {
    const { machine } = await testWorker();
    const app = checkout({
      'package.json': { name: 'app', private: true, dependencies: { 'left-pad': '1.3.0' } },
      'package-lock.json': { name: 'app', lockfileVersion: 3, requires: true, packages: { '': { name: 'app' } } },
    });
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        server: { maxLoadPerCore: 1000 },
        concurrency: { maxTests: 2 },
        remote: { machines: [machine] },
      }),
    );
    const script = "console.log('out-line', require('node:path').basename(process.cwd())); process.exit(3)";
    const canonicalApp = realpathSync(app);
    const refusedBefore = await stimTest(app, machine, script).exited;
    expect(refusedBefore).toMatchObject({ code: 1, stderr: expect.stringContaining('STIM_OFFLOAD_REFUSED') });
    expect(refusedBefore.stdout).not.toContain('out-line');
    expect(loadConfig()?.projects?.[canonicalApp]).toBeUndefined();
    expect(readWorkspaceTests(readWorkspaceState(canonicalApp))).toEqual([]);

    const fellBack = await stimTest(app, 'remote', script).exited;
    expect(fellBack).toMatchObject({ code: 3, stdout: expect.stringContaining('out-line app') });
    expect(fellBack.stderr).toMatch(/deps-failed.*running here/);
    expect(loadConfig()?.projects?.[canonicalApp]).toBeDefined();
    const afterFallback = readWorkspaceTests(readWorkspaceState(canonicalApp));
    expect(afterFallback).toHaveLength(1);
    expect(afterFallback[0]).toMatchObject({
      placement: 'local',
      machine: null,
      status: 'failed',
      exitCode: 3,
    });
    const refused = await stimTest(app, machine, script).exited;
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining('STIM_OFFLOAD_REFUSED') });
    expect(refused.stdout).not.toContain('out-line');
    expect(readWorkspaceTests(readWorkspaceState(canonicalApp))).toEqual(afterFallback);
  }, 180_000);

  test('a remote spawn failure with no fallback neither registers the workspace nor records a test run', async () => {
    const { machine } = await testWorker();
    const app = checkout();
    const canonicalApp = realpathSync(app);
    const child = spawn(
      process.execPath,
      [stimCli, 'test', '--remote', machine, '--', 'stim-nonexistent-test-runner-xyz'],
      { cwd: app, env: { ...process.env, STIM_HOME: home } },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const code = await new Promise((resolve) => child.once('close', resolve));
    expect({ code, stderr }).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/STIM_OFFLOAD_REFUSED[\s\S]*spawn-failed/),
    });
    expect(loadConfig()?.projects?.[canonicalApp]).toBeUndefined();
    expect(readWorkspaceTests(readWorkspaceState(canonicalApp))).toEqual([]);
  }, 180_000);

  test('a project with only bun.lock stays here when npm launches its test script', async () => {
    const { machine } = await testWorker();
    const app = checkout({
      'package.json': { name: 'app', private: true, scripts: { test: 'node -e "console.log(1)"' } },
      'bun.lock': {},
    });
    const child = spawn(process.execPath, [stimCli, 'test', '--remote', machine, '--', 'npm', 'test'], { cwd: app });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const code = await new Promise((resolve) => child.once('close', resolve));
    expect({ code, stderr }).toMatchObject({ code: 1, stderr: expect.stringContaining("not Bun's") });
  }, 180_000);

  test('an invalid concurrency.testWorkers there refuses the run before it holds the test slot or the repository', async () => {
    const { machine } = await testWorker();
    const app = checkout();
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...IDLE_CONFIG, concurrency: { testWorkers: 'many' } }));
    const refused = await stimTest(app, machine, "console.log('ran')").exited;
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining('concurrency.testWorkers') });
    expect(listTestSlots().filter((slot) => slot.alive)).toEqual([]);
    expect(loadConfig()?.projects?.[realpathSync(app)]).toBeUndefined();
    expect(readWorkspaceTests(readWorkspaceState(realpathSync(app)))).toEqual([]);
    writeFileSync(join(home, 'config.json'), JSON.stringify(IDLE_CONFIG));
    expect(await stimTest(app, machine, "console.log('ran')").exited).toMatchObject({ code: 0, stdout: 'ran\n' });
  }, 180_000);

  test('a running test queues a build and more tests in order, and Ctrl-C removes a waiter without taking a slot', async () => {
    const { endpoint, credential } = await paired(false, undefined, ['build', 'test']);
    const machine = `local:127.0.0.1:${port}`;
    writeFileSync(
      join(home, 'build-machines.json'),
      JSON.stringify({ version: 2, machines: [{ ...credential, machine, transport: 'local', address: '127.0.0.1' }] }),
    );
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...IDLE_CONFIG, concurrency: { maxTests: 1 } }));
    const app = checkout();
    const { repo } = repoIdentity(app);
    const build = await open(endpoint, credential);
    const first = stimTest(app, machine, "console.log('ready');setInterval(()=>{},1000)");
    const children = [first];
    const timeout = { timeout: 20000 };
    try {
      await vi.waitFor(() => expect(first.output()).toContain('ready'), timeout);
      const older = await open(endpoint, credential);
      try {
        const legacy = await older.request('job.start', {
          kind: 'offload-build',
          stim: version,
          build: stimBuildId(join(stimPackage, 'dist'), join(home, 'engine')),
          repo,
        });
        expect(legacy).toHaveProperty('result.job');
        const offer = await older.request('build.offer', { repo }, 60000);
        expect(offer).not.toHaveProperty('result.area');
        expect(offer).toHaveProperty('result.warm.checkout', false);
      } finally {
        older.close();
      }
      expect(await build.startJob('offload-build', repo, false)).toBeNull();
      expect(await build.request('build.offer', { repo }, 60000)).toMatchObject({
        result: { area: 'busy', warm: { checkout: true } },
      });
      expect(await build.request('area.wait', { repo })).toMatchObject({
        result: { waiting: expect.stringContaining('test job') },
      });
      const enqueue = async () => {
        const next = stimTest(app, machine, "console.log('ran')");
        children.push(next);
        await vi.waitFor(() => expect(next.progress()).toContain('waiting for test job'), timeout);
        return next;
      };
      const cancelled = await enqueue();
      const last = await enqueue();
      expect(listTestSlots().filter((slot) => slot.alive)).toHaveLength(1);
      cancelled.child.kill('SIGINT');
      expect((await cancelled.exited).code).not.toBe(0);
      first.child.kill('SIGINT');
      await first.exited;
      await vi.waitFor(() => expect(last.progress()).toContain('waiting for build job'), timeout);
      expect(listTestSlots().filter((slot) => slot.alive)).toHaveLength(0);
      expect(await build.request('area.wait', { repo })).toMatchObject({ result: { waiting: null } });
      build.drop();
      expect(await last.exited).toMatchObject({ code: 0, stdout: 'ran\n' });
      expect((await cancelled.exited).stdout).toBe('');
    } finally {
      build.close();
      for (const { child } of children) if (child.exitCode === null) child.kill('SIGINT');
      await Promise.all(children.map((each) => each.exited));
    }
  }, 120000);

  test('an interrupt stops the remote run and frees its test slot there', async () => {
    const { machine } = await testWorker();
    const app = checkout();
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const { child, exited } = stimTest(app, machine, "console.log('ready'); setInterval(() => {}, 1000)", (text) => {
      if (text.includes('ready')) ready();
    });
    await started;
    expect(listTestSlots().filter((slot) => slot.alive)).toHaveLength(1);
    child.kill('SIGINT');
    const { code } = await exited;
    expect(code).not.toBe(0);
    expect(listTestSlots().filter((slot) => slot.alive)).toEqual([]);
  }, 180_000);

  test('Rust offload skips a worker without Cargo and preserves the client runner when extra arguments are passed', async () => {
    const emptyBin = join(home, 'empty-bin');
    const rustBin = join(home, 'rust-bin');
    mkdirSync(emptyBin);
    mkdirSync(rustBin);
    writeFileSync(
      join(rustBin, 'cargo'),
      `#!${process.execPath}\nconsole.log(JSON.stringify({ argv: process.argv.slice(2) }));\n`,
    );
    chmodSync(join(rustBin, 'cargo'), 0o755);
    writeFileSync(join(rustBin, 'cargo-nextest'), '#!/bin/sh\n');
    chmodSync(join(rustBin, 'cargo-nextest'), 0o755);
    const startExtraWorker = async (name: string, env: NodeJS.ProcessEnv) => {
      const running = await startServer({
        hosts: ['127.0.0.1'],
        port: 0,
        stimCli,
        name,
        attached: false,
        stimVersion: version,
        serverVersion: version,
        env,
        tailscale: null,
        tailscaleState: { state: 'not-running', backendState: 'Stopped' },
        statusAtBoot: false,
        record: false,
        history: false,
        frameHelper: null,
        pushEndpoint: 'http://127.0.0.1:9/push',
        pullRequests: async () => new Map(),
      });
      await running.ready;
      const workerPort = running.addresses[0]?.port;
      if (workerPort === undefined) throw new Error('worker did not bind a port');
      const machine = `local:127.0.0.1:${workerPort}`;
      const endpoint: Endpoint = {
        url: `ws://127.0.0.1:${workerPort}`,
        servername: name,
        host: `127.0.0.1:${workerPort}`,
      };
      const ticket = newSecret();
      const secret = decodeSecret(ticket);
      if (!secret) throw new Error('newSecret made a ticket decodeSecret cannot read');
      storeSetupSecret(secret, ['build', 'test'], new Date(Date.now() + 60_000).toISOString());
      const outcome = await reachMachine({
        machine: name,
        access: 'build',
        endpoint,
        address: `${name}.tail1.ts.net`,
        credential: {
          machine: name,
          transport: 'tailscale',
          address: `${name}.tail1.ts.net`,
          state: 'pending',
          requestedAt: new Date().toISOString(),
          ticket,
        },
        other: () => undefined,
        persist: () => {},
        fix: false,
        deviceName: 'Laptop',
        setupFlags: ['build'],
        serverVersion: version,
        io: realIo,
        tickets: new Map(),
      });
      if (outcome.state !== 'approved') throw new Error(`not approved: ${outcome.state}`);
      return {
        running,
        machine,
        credential: { ...outcome.credential, machine, transport: 'local', address: '127.0.0.1' },
      };
    };
    const first = await startExtraWorker('no-cargo', { ...process.env, PATH: emptyBin });
    const second = await startExtraWorker('with-cargo', {
      ...process.env,
      PATH: `${rustBin}${delimiter}${process.env.PATH ?? ''}`,
    });
    try {
      writeFileSync(
        join(home, 'config.json'),
        JSON.stringify({ ...IDLE_CONFIG, remote: { machines: [first.machine, second.machine] } }),
      );
      writeFileSync(
        join(home, 'build-machines.json'),
        JSON.stringify({ version: 2, machines: [first.credential, second.credential] }),
      );
      const app = join(home, 'rust-app');
      mkdirSync(join(app, '.config'), { recursive: true });
      writeFileSync(join(app, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');
      writeFileSync(join(app, '.config', 'nextest.toml'), '[profile.default]\n');
      execFileSync('git', ['init', '-q'], { cwd: app });
      execFileSync('git', ['add', '.'], { cwd: app });
      const clientBin = join(home, 'client-bin');
      mkdirSync(clientBin);
      symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(clientBin, 'git'));
      const clientEnv = { ...process.env, PATH: clientBin };
      const runClient = (extraArgs: string[]) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [stimCli, 'test', 'rust', ...extraArgs], {
            cwd: app,
            env: clientEnv,
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => (stdout += String(chunk)));
          child.stderr.on('data', (chunk) => (stderr += String(chunk)));
          child.once('close', (code) => resolve({ code, stdout, stderr }));
        });
      const plain = await runClient([]);
      expect(plain.code).toBe(0);
      expect(plain.stderr).toContain(`running on ${second.machine}`);
      expect(JSON.parse(plain.stdout.trim())).toMatchObject({
        argv: ['nextest', 'run', '--test-threads', expect.any(String)],
      });

      const doc = await runClient(['--', '--doc']);
      expect(doc.code).toBe(0);
      expect(doc.stderr).toContain(`running on ${second.machine}`);
      expect(JSON.parse(doc.stdout.trim())).toEqual({ argv: ['test', '--doc'] });
    } finally {
      await first.running.close();
      await second.running.close();
    }
  }, 180_000);
});
