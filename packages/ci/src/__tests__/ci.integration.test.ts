import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCI, type CIOptions } from '../index.ts';
import type { StimOptions } from 'stim';
import { main } from '../cli.ts';

const lifecycle = vi.hoisted(() => ({
  create: vi.fn<(options: StimOptions) => void>(),
  boundProject: vi.fn<(projectRoot: string, lexicalProjectPath?: string) => void>(),
  run: vi.fn<(options: { signal?: AbortSignal }) => Promise<unknown>>(),
  diagnostics: vi.fn<() => Promise<unknown>>(),
  stop: vi.fn<(options: { signal: AbortSignal }) => Promise<unknown>>(),
  host: vi.fn<(env: NodeJS.ProcessEnv, options: { handover?: boolean }) => Promise<unknown>>(),
  release: vi.fn<() => void>(),
  hold: vi.fn<
    (_env: NodeJS.ProcessEnv, _root: string, _instance: string | null, signal?: AbortSignal) => Promise<() => void>
  >(),
  steps: new Array<string>(),
}));
vi.mock('stim', () => ({
  createStim: (options: StimOptions) => {
    lifecycle.create(options);
    return lifecycle;
  },
}));
vi.mock('stim/internal/attached-stimd', () => ({
  bindCIEngine: async () => ({
    host: lifecycle.host,
    release: lifecycle.release,
    hold: lifecycle.hold,
    client: ({ projectRoot, lexicalProjectPath }: { projectRoot: string; lexicalProjectPath?: string }) => {
      lifecycle.boundProject(projectRoot, lexicalProjectPath);
      return lifecycle;
    },
  }),
}));

let root: string;
let active: string;
let deviceId: string | null;
let options: CIOptions;

beforeEach(() => {
  deviceId = 'owned-device';
  lifecycle.create.mockClear();
  lifecycle.boundProject.mockClear();
  lifecycle.release.mockReset();
  lifecycle.steps = [];
  lifecycle.hold.mockReset().mockImplementation(async () => {
    lifecycle.steps.push('hold');
    return () => void lifecycle.steps.push('hold released');
  });
  lifecycle.host.mockReset().mockImplementation(async () => {
    lifecycle.steps.push('host');
    return { end: async () => void lifecycle.steps.push('host ended') };
  });
  vi.stubEnv('GITHUB_ACTIONS', 'false');
  vi.stubEnv('RUNNER_ENVIRONMENT', '');
  vi.stubEnv('STIM_HOME', undefined);
  vi.stubEnv('STIM_BUILD_CACHE', undefined);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-ci-lifecycle-')));
  active = join(root, 'native-session');
  options = {
    projectRoot: root,
    artifactsDir: join(root, 'artifacts'),
    run: { platform: 'ios' },
    command: [process.execPath, '-e', 'process.exitCode = 0'],
  };
  lifecycle.run.mockReset().mockImplementation(async () => {
    writeFileSync(active, 'running');
    writeFileSync(join(root, 'native.log'), 'running');
    return { platform: 'ios', facts: { udid: deviceId, bundleId: 'test.app', metroPort: 8181 } };
  });
  lifecycle.diagnostics.mockReset().mockImplementation(async () => ({
    directory: root,
    records: [{ message: readFileSync(join(root, 'native.log'), 'utf8') }],
  }));
  lifecycle.stop.mockReset().mockImplementation(async () => {
    rmSync(active);
    return { ok: true, outcomes: {}, summary: 'Stopped' };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('passes the supplied project path to the engine binding while reporting the canonical workspace', async () => {
  const alias = join(root, 'alias');
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await runCI({ ...options, projectRoot: alias, command: undefined });
  expect(result.exitCode).toBe(0);
  expect(result.projectRoot).toBe(root);
  expect(lifecycle.boundProject).toHaveBeenCalledExactlyOnceWith(root, alias);
});

it('reports a missing test executable as exit code 1 in the result and saved JSON', async () => {
  options.command = [join(root, 'missing-executable')];
  const result = await runCI(options);
  expect(result.exitCode).toBe(1);
  expect(result.failure?.code).toBe('STIM_CI_TEST_FAILED');
  expect(result.test?.error).toContain('ENOENT');
  expect(JSON.parse(readFileSync(result.resultPath ?? '', 'utf8')).exitCode).toBe(1);
  expect(existsSync(active)).toBe(false);
});

it('turns an incomplete cleanup into a failure after a passing test', async () => {
  lifecycle.stop.mockResolvedValue({ ok: false, outcomes: {}, summary: 'Device still running' });
  const result = await runCI(options);
  expect(result.test?.exitCode).toBe(0);
  expect(result.exitCode).toBe(1);
  expect(result.failure?.code).toBe('STIM_CI_CLEANUP_FAILED');
});

it('does not touch native resources when cancelled before setup', async () => {
  const result = await runCI({ ...options, signal: AbortSignal.abort() });
  expect(result.exitCode).toBe(130);
  expect(existsSync(active)).toBe(false);
  expect(result.cleanup.result).toBe(null);
  expect(result.test).toBe(null);
});

it('uses a fresh signal for cleanup after a real test process times out', async () => {
  options.command = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
  lifecycle.stop.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
    rmSync(active);
    return { ok: true, outcomes: {}, summary: 'Stopped' };
  });
  const result = await runCI({ ...options, timeoutMs: 100 });
  expect(result.exitCode).toBe(124);
  expect(result.failure?.code).toBe('STIM_CI_TIMEOUT');
  expect(existsSync(active)).toBe(false);
  expect(result.cleanup.result?.ok).toBe(true);
});

it.each([0, 23])(
  'records cancellation during cleanup while preserving a completed test failure (%i)',
  async (exitCode) => {
    const controller = new AbortController();
    options.command = [process.execPath, '-e', `process.exitCode = ${exitCode}`];
    lifecycle.stop.mockImplementation(async ({ signal }) => {
      controller.abort();
      signal.throwIfAborted();
      rmSync(active);
      return { ok: true, outcomes: {}, summary: 'Stopped' };
    });
    const result = await runCI({ ...options, signal: controller.signal });
    expect(result.exitCode).toBe(exitCode || 130);
    expect(result.failure?.code).toBe(exitCode ? 'STIM_CI_TEST_FAILED' : 'STIM_CI_CANCELLED');
    expect(result.cleanup.result?.ok).toBe(true);
    expect(existsSync(active)).toBe(false);
    expect(JSON.parse(readFileSync(result.resultPath ?? '', 'utf8')).exitCode).toBe(exitCode || 130);
  },
);

it('records cancellation during diagnostics before saving the result', async () => {
  const controller = new AbortController();
  lifecycle.diagnostics.mockImplementation(async () => {
    controller.abort();
    return { directory: root, records: [] };
  });
  const result = await runCI({ ...options, signal: controller.signal });
  expect(result.exitCode).toBe(130);
  expect(JSON.parse(readFileSync(result.resultPath ?? '', 'utf8')).failure.code).toBe('STIM_CI_CANCELLED');
  expect(existsSync(active)).toBe(false);
});

it('the CLI reports SIGTERM during cleanup as exit 130 and saves the same result', async () => {
  lifecycle.stop.mockImplementation(async ({ signal }) => {
    process.emit('SIGTERM');
    signal.throwIfAborted();
    rmSync(active);
    return { ok: true, outcomes: {}, summary: 'Stopped' };
  });
  const exitCode = process.exitCode;
  const stdout: string[] = [];
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  try {
    await main([
      'run',
      '--platform',
      'ios',
      '--project',
      root,
      '--artifacts',
      options.artifactsDir!,
      '--',
      process.execPath,
      '-e',
      'process.exitCode = 0',
    ]);
    expect(process.exitCode).toBe(130);
    const result = JSON.parse(stdout.join(''));
    expect(result.failure.code).toBe('STIM_CI_CANCELLED');
    expect(JSON.parse(readFileSync(result.resultPath ?? '', 'utf8'))).toEqual(result);
    expect(existsSync(active)).toBe(false);
  } finally {
    output.mockRestore();
    process.exitCode = exitCode;
  }
});

it('the CLI runs without a test command when -- is absent and refuses an empty one after --', async () => {
  const exitCode = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  const errors = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  try {
    await main(['run', '--platform', 'ios', '--project', root]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({ exitCode: 0, test: null });
    expect(lifecycle.stop).toHaveBeenCalledTimes(1);
    await main(['run', '--platform', 'ios', '--project', root, '--']);
    expect(process.exitCode).toBe(1);
    expect(stderr.join('')).toContain('A test command is required after --.');
    expect(lifecycle.run).toHaveBeenCalledTimes(1);
  } finally {
    output.mockRestore();
    errors.mockRestore();
    process.exitCode = exitCode;
  }
});

function recordEnvironment(): string {
  const output = join(root, 'environment.json');
  options.command = [
    process.execPath,
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify({home:process.env.STIM_HOME, cache:process.env.STIM_BUILD_CACHE}));`,
  ];
  return output;
}

it('uses the same job-local home and cache for native work and commands across hosted steps', async () => {
  vi.stubEnv('GITHUB_ACTIONS', 'true');
  vi.stubEnv('RUNNER_ENVIRONMENT', 'github-hosted');
  vi.stubEnv('RUNNER_TEMP', join(root, 'job'));
  const output = recordEnvironment();
  const expected = { home: join(root, 'job', 'stim-ci', 'home'), cache: join(root, 'job', 'stim-ci', 'build-cache') };
  const first = await runCI(options);
  const second = await runCI({ ...options, artifactsDir: join(root, 'second-results') });
  expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
  expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual(expected);
  expect(lifecycle.create.mock.calls.map(([value]) => ({ home: value.home, cache: value.buildCacheDir }))).toEqual([
    expected,
    expected,
    expected,
    expected,
  ]);
  expect(lifecycle.host.mock.calls.map(([env]) => ({ home: env.STIM_HOME, cache: env.STIM_BUILD_CACHE }))).toEqual([
    expected,
    expected,
  ]);
  expect(options.home).toBeUndefined();
  expect(process.env.STIM_HOME).toBeUndefined();
  expect(process.env.STIM_BUILD_CACHE).toBeUndefined();
});

it('hosts stimd for the whole job, ending it after cleanup and diagnostics and never handing it over', async () => {
  lifecycle.run.mockImplementationOnce(async () => {
    lifecycle.steps.push('run');
    writeFileSync(active, 'running');
    writeFileSync(join(root, 'native.log'), 'running');
    return { platform: 'ios', facts: { udid: deviceId, bundleId: 'test.app', metroPort: 8181 } };
  });
  lifecycle.stop.mockImplementationOnce(async () => {
    lifecycle.steps.push('stop');
    rmSync(active);
    return { ok: true, outcomes: {}, summary: 'Stopped' };
  });
  lifecycle.diagnostics.mockImplementationOnce(async () => {
    lifecycle.steps.push('diagnostics');
    return { directory: root, records: [] };
  });
  options.command = [process.execPath, '-e', 'process.exitCode = 3'];
  const result = await runCI(options);
  expect(result.exitCode).toBe(3);
  expect(lifecycle.steps).toEqual(['host', 'hold', 'run', 'stop', 'diagnostics', 'hold released', 'host ended']);
  expect(lifecycle.host.mock.calls[0]?.[1]).toMatchObject({ handover: false });
  expect(lifecycle.create.mock.calls.at(-1)?.[0].env?.STIM_POOL_BOOTED_GRACE_MINUTES).toBe('0');
  expect(lifecycle.host.mock.calls[0]?.[0].STIM_POOL_BOOTED_GRACE_MINUTES).toBe('0');
});

it('names the stim ci build command when no build is recorded', async () => {
  options.run = { platform: 'android', variant: 'productionRelease' };
  lifecycle.run.mockRejectedValue(
    Object.assign(new Error('No recorded android build exists.'), { code: 'STIM_NO_RECORDED_BUILD' }),
  );
  const result = await runCI(options);
  expect(result.exitCode).toBe(1);
  expect(result.test).toBeNull();
  expect(result.failure).toMatchObject({
    code: 'STIM_NO_RECORDED_BUILD',
    remedy: expect.stringMatching(
      /^Run stim ci build --platform android --project ".+" --variant "productionRelease" first\.$/,
    ),
  });
});

it('writes no result, test or diagnostic file without an artifacts directory', async () => {
  const { artifactsDir: _unused, ...withoutArtifacts } = options;
  const before = readdirSync(root).toSorted();
  const result = await runCI(withoutArtifacts);
  expect(result).toMatchObject({ exitCode: 0, artifactsDir: null, resultPath: null, runPath: null });
  expect(result.diagnostics.path).toBeNull();
  expect(readdirSync(root).toSorted()).toEqual([...before, 'native.log'].toSorted());
  expect(lifecycle.diagnostics).not.toHaveBeenCalled();
});

it.each(['owned-device', null])(
  'gives the command exact target facts and retains persisted diagnostics after cleanup (%s)',
  async (udid) => {
    deviceId = udid;
    const cwd = process.cwd();
    const home = process.env.STIM_HOME;
    const output = join(root, 'seen.json');
    options.home = join(root, 'ci-home');
    options.command = [
      process.execPath,
      '-e',
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ cwd:process.cwd(), device:process.env.STIM_CI_DEVICE_ID, app:process.env.STIM_CI_APP_ID, metro:process.env.STIM_CI_METRO_PORT, home:process.env.STIM_HOME, run:JSON.parse(fs.readFileSync(process.env.STIM_CI_RUN_RESULT,'utf8')) }));`,
    ];
    const result = await runCI(options);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({
      cwd: root,
      device: udid ?? '',
      app: 'test.app',
      metro: '8181',
      home: options.home,
      run: { platform: 'ios', facts: { udid, bundleId: 'test.app', metroPort: 8181 } },
    });
    expect(JSON.parse(readFileSync(result.diagnostics.path!, 'utf8')).records).toEqual([{ message: 'running' }]);
    expect(existsSync(active)).toBe(false);
    expect(JSON.parse(readFileSync(result.resultPath ?? '', 'utf8')).exitCode).toBe(0);
    expect(process.cwd()).toBe(cwd);
    expect(process.env.STIM_HOME).toBe(home);
  },
);

it('asks Stim to install the recorded build from clean app state and never to build', async () => {
  options.run = { platform: 'ios', scheme: 'App', configuration: 'Release' };
  const result = await runCI(options);
  expect(result.exitCode).toBe(0);
  expect(lifecycle.run).toHaveBeenCalledWith(
    expect.objectContaining({
      platform: 'ios',
      scheme: 'App',
      configuration: 'Release',
      recordedBuild: true,
      cleanAppState: true,
    }),
  );
});

it('disables booted simulator grace only for work under its own attached host', async () => {
  vi.stubEnv('STIM_POOL_BOOTED_GRACE_MINUTES', '15');
  const output = join(root, 'grace.json');
  options.command = [
    process.execPath,
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.env.STIM_POOL_BOOTED_GRACE_MINUTES));`,
  ];
  await runCI(options);
  expect(JSON.parse(readFileSync(output, 'utf8'))).toBe('0');
  expect(lifecycle.create.mock.calls.at(-1)?.[0].env?.STIM_POOL_BOOTED_GRACE_MINUTES).toBe('0');
  lifecycle.host.mockResolvedValueOnce('held');
  await runCI({ ...options, artifactsDir: join(root, 'second-results') });
  expect(JSON.parse(readFileSync(output, 'utf8'))).toBe('15');
  expect(lifecycle.create.mock.calls.at(-1)?.[0].env).toBeUndefined();
});

it.each([
  ['blocked', 'STIM_SANDBOX_BLOCKED'],
  ['held-attached', 'STIM_CI_ATTACHED_HOME'],
  [null, 'STIM_CI_SETUP_FAILED'],
])('refuses CI setup when its daemon host returns %s', async (hosted, code) => {
  lifecycle.host.mockResolvedValueOnce(hosted);
  const result = await runCI(options);
  expect(result.exitCode).toBe(1);
  expect(result.failure?.code).toBe(code);
  expect(lifecycle.run).not.toHaveBeenCalled();
  expect(lifecycle.stop).not.toHaveBeenCalled();
});

it.each([0, 3])('records cancellation during daemon shutdown after a test exits %i', async (testExit) => {
  const controller = new AbortController();
  let ending!: () => void;
  let release!: () => void;
  const started = new Promise<void>((done) => (ending = done));
  const wait = new Promise<void>((done) => (release = done));
  lifecycle.host.mockResolvedValueOnce({
    end: async () => {
      ending();
      await wait;
    },
  });
  options.command = [process.execPath, '-e', `process.exitCode = ${testExit}`];
  const run = runCI({ ...options, signal: controller.signal });
  await started;
  controller.abort();
  release();
  const result = await run;
  expect(result.exitCode).toBe(testExit || 130);
  expect(result.failure?.code).toBe(testExit ? 'STIM_CI_TEST_FAILED' : 'STIM_CI_CANCELLED');
  expect(JSON.parse(readFileSync(result.resultPath ?? '', 'utf8')).exitCode).toBe(testExit || 130);
});

it('does not time out a passing run while its daemon host ends', async () => {
  lifecycle.host.mockResolvedValueOnce({
    end: async () => new Promise<void>((done) => setTimeout(done, 150)),
  });
  const result = await runCI({ ...options, command: undefined, timeoutMs: 100 });
  expect(result.exitCode).toBe(0);
  expect(result.failure).toBeUndefined();
});

it('reports a failed engine claim release after cleanup', async () => {
  lifecycle.release.mockImplementationOnce(() => {
    throw Object.assign(new Error('claim at /scratch/claim could not be released'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      remedy: 'Restore claim store access',
    });
  });
  const result = await runCI({ ...options, command: undefined });
  expect(result.exitCode).toBe(1);
  expect(result.failure).toMatchObject({
    code: 'STIM_CLAIM_UNAVAILABLE',
    message: expect.stringContaining('/scratch/claim'),
    remedy: 'Restore claim store access',
  });
});

it.each([0, 3])('reports an abnormal daemon exit after a test exits %i', async (testExit) => {
  lifecycle.host.mockResolvedValueOnce({
    end: async () => {
      throw new Error('Attached stimd exited with code 1.');
    },
  });
  options.command = [process.execPath, '-e', `process.exitCode = ${testExit}`];
  const result = await runCI(options);
  expect(result.exitCode).toBe(testExit || 1);
  expect(result.failure?.code).toBe(testExit ? 'STIM_CI_TEST_FAILED' : 'STIM_CI_CLEANUP_FAILED');
  expect(result.cleanup.error?.message).toContain('Attached stimd exited');
});

it('cancels daemon admission before running and ends its owned host', async () => {
  const controller = new AbortController();
  lifecycle.hold.mockImplementation(async (_env, _root, _instance, signal) => {
    controller.abort();
    signal?.throwIfAborted();
    return () => {};
  });
  const result = await runCI({ ...options, signal: controller.signal });
  expect(result.exitCode).toBe(130);
  expect(lifecycle.run).not.toHaveBeenCalled();
  expect(lifecycle.steps).toContain('host ended');
  expect(lifecycle.release).toHaveBeenCalled();
});

it('preserves a selector cleanup refusal when the job is cancelled', async () => {
  const controller = new AbortController();
  lifecycle.host.mockImplementation(async () => {
    controller.abort();
    throw Object.assign(new Error('Selector cleanup could not be verified.'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      remedy: 'Inspect the selector process.',
    });
  });
  const result = await runCI({ ...options, signal: controller.signal });
  expect(result.failure).toMatchObject({ code: 'STIM_CLAIM_UNAVAILABLE', remedy: 'Inspect the selector process.' });
  expect(result.exitCode).not.toBe(0);
  expect(lifecycle.run).not.toHaveBeenCalled();
  expect(lifecycle.release).toHaveBeenCalled();
});
