import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { readEasBuildLedger, type EasBuildClaim } from '@stim-cli/core/state';
import { captureProcessToken } from '@stim-cli/core/process-identity';
import { withAmbientContext, type StimContext } from '@stim-cli/core';
import { processOperation } from '../cli-operation.ts';
import { readIosBuildPlan } from '../commands/ios/next-build.ts';
import { testContext } from './_context.ts';
import { asProcessExit } from './_factories.ts';
import {
  buildOnEas,
  easBuildFallbackProfile,
  planEasDevelopmentBuild,
  resolveEasDevelopmentBuild,
} from '../engine/eas-build.ts';
import * as locks from '../engine/build-lock.ts';
import { requestNativeRunCancel, runCancellationSignal, withNativeBuildRun } from '../engine/native-run.ts';
import { operationState } from '../engine/operation-state.ts';
import { refuseDeclaredSpawns } from '../engine/spawn-claims.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { ClaimUnavailableError } from '../ownership-claim.ts';

const hooks = vi.hoisted(() => ({ ownTokenFails: false, afterLedgerWrite: () => {}, submitExited: false }));

vi.mock('@stim-cli/core/process-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stim-cli/core/process-identity')>();
  return {
    ...actual,
    captureProcessToken: (pid: number) =>
      hooks.ownTokenFails && pid === process.pid ? null : actual.captureProcessToken(pid),
    inspectProcessIdentity: (record: Parameters<typeof actual.inspectProcessIdentity>[0]) => {
      if (record?.pid === 888_888) return hooks.submitExited ? 'gone' : 'same';
      return record?.pid === 999_999 ? 'gone' : actual.inspectProcessIdentity(record);
    },
  };
});

vi.mock('../engine/eas-build-ledger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/eas-build-ledger.ts')>();
  return {
    changeEasBuildLedger: async (...args: Parameters<typeof actual.changeEasBuildLedger>) => {
      await actual.changeEasBuildLedger(...args);
      hooks.afterLedgerWrite();
    },
  };
});

const fingerprint = 'a'.repeat(40);
const projectId = 'project-1';
const profile = 'development';
const listedBuild = {
  id: 'build-1',
  status: 'FINISHED',
  platform: 'IOS',
  fingerprint: { hash: fingerprint },
  app: { id: projectId },
  isForIosSimulator: true,
  distribution: 'INTERNAL',
  artifacts: { applicationArchiveUrl: 'https://example.com/app.tar.gz' },
};
const build = { ...listedBuild, buildProfile: profile };
let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-eas-test-'));
  root = join(home, 'project');
  mkdirSync(root);
  process.env.STIM_HOME = home;
  vi.spyOn(locks, 'acquireBuildLock').mockReturnValue({ acquired: true });
  vi.spyOn(locks, 'releaseBuildLock').mockReturnValue(true);
});
afterEach(() => {
  hooks.ownTokenFails = false;
  hooks.afterLedgerWrite = () => {};
  hooks.submitExited = false;
  resetExecutor();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function fixture({
  platform = 'ios',
  builds = [build],
  config = {},
  failCommand = '',
  projectFromEnv = false,
  physical = false,
  easCliVersion = 'eas-cli/24.8.0 darwin-arm64 node-v22.22.2',
  viewStatuses = ['FINISHED'],
  onBuild = () => {},
  listed = [],
  listFails = '',
}: {
  platform?: 'ios' | 'android';
  builds?: unknown;
  config?: Record<string, unknown>;
  failCommand?: string;
  projectFromEnv?: boolean;
  physical?: boolean;
  easCliVersion?: string | null;
  viewStatuses?: string[];
  onBuild?: (args: string[]) => void;
  listed?: { id: string; status: string; message: string }[];
  listFails?: string;
} = {}) {
  const calls: string[][] = [];
  const real = getExecutor();
  setExecutor({
    runQuiet: () => '/eas',
    findExecutable: () => '/eas',
    runFile: (file, args, options) => {
      if (file === 'git') return real.runFile(file, args, options);
      expect(file).toBe('/eas');
      if (args[0] === '--version') return easCliVersion ?? '';
      expect(options.cwd).toBe(root);
      const refusal = options.declareFor ? operationState(options.declareFor).refusal : null;
      if (refusal !== null) throw new Error(refusal);
      expect(args.includes('--json')).toBe(args[0] !== 'build:cancel');
      expect(args.includes('--non-interactive')).toBe(args[0] !== 'build:view');
      expect(options.ownProcessGroup === true).toBe(args[0] === 'build' || args[0] === 'build:cancel');
      calls.push(args);
      if (args[0] === failCommand) throw new Error('private environment value');
      switch (args[0]) {
        case 'config':
          return JSON.stringify({
            buildProfile: { developmentClient: true, distribution: 'internal', simulator: !physical, ...config },
            appConfig: { extra: { eas: { projectId } } },
          });
        case 'fingerprint:generate':
          if (projectFromEnv && options.env?.APP_VARIANT !== 'development')
            throw new Error('Fingerprint would be uploaded to the wrong project');
          return JSON.stringify({ hash: fingerprint, sources: [] });
        case 'build:list':
          if (args[args.indexOf('--status') + 1] !== 'finished') {
            const status = args[args.indexOf('--status') + 1];
            hooks.submitExited = true;
            if (status === listFails) throw new Error('EAS is unavailable');
            return JSON.stringify(listed.filter((entry) => entry.status.toLowerCase().replaceAll('_', '-') === status));
          }
          return JSON.stringify(projectFromEnv && options.env?.APP_VARIANT !== 'development' ? [] : builds);
        case 'build':
          options.onSpawn?.(Object.assign(new ChildProcess(), { pid: process.pid }));
          onBuild(args);
          return JSON.stringify([{ id: 'started-1', status: 'IN_QUEUE' }]);
        case 'build:view': {
          if (args[1] === 'missing-1') throw new Error('build not found');
          if (args[1]?.startsWith('orphan')) return JSON.stringify({ id: args[1], status: 'IN_PROGRESS' });
          if (args[1]?.startsWith('done')) return JSON.stringify({ id: args[1], status: 'FINISHED' });
          const status = viewStatuses.shift() ?? 'FINISHED';
          const error =
            status === 'ERRORED'
              ? { errorCode: 'EAS_BUILD_UNKNOWN_GRADLE_ERROR', message: 'Gradle build failed.' }
              : null;
          return JSON.stringify({ id: args[1], status, error });
        }
        case 'build:cancel':
          return '';
        case 'build:download': {
          const path = join(home, 'eas-run-cache', `${args[2]}.${platform === 'ios' ? 'app' : 'apk'}`);
          mkdirSync(join(home, 'eas-run-cache'), { recursive: true });
          if (platform === 'ios') mkdirSync(path, { recursive: true });
          else if (!existsSync(path)) writeFileSync(path, 'apk bytes');
          return JSON.stringify({ path });
        }
        default:
          throw new Error(`Unexpected EAS command ${args[0]}`);
      }
    },
  });
  const resolve = () =>
    resolveEasDevelopmentBuild({
      root,
      platform,
      profile,
      physical,
      note: () => {},
      readEasCliVersion: () => easCliVersion,
    });
  const fallBack = (
    options: {
      signal?: AbortSignal;
      sleep?: () => Promise<void>;
      loggedIn?: boolean;
      context?: StimContext;
      note?: (line: string) => void;
    } = {},
  ) =>
    buildOnEas({
      ...(options.context ? { context: options.context } : {}),
      root,
      platform,
      profile,
      note: options.note ?? (() => {}),
      readEasCliVersion: () => easCliVersion,
      auth: async () =>
        options.loggedIn === false
          ? { failed: true, code: 'logged-out', reason: 'eas-cli is not logged in', remedy: 'Run eas login.' }
          : { ok: true },
      sleep: options.sleep ?? (async () => {}),
      easLedgerRoot: join(home, 'eas-ledger'),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  return { calls, resolve, fallBack };
}

test.each([
  { status: 'ERRORED' },
  { platform: 'ANDROID' },
  { buildProfile: 'production' },
  { fingerprint: { hash: 'b'.repeat(40) } },
  { app: { id: 'another-project' } },
  { app: undefined },
  { app: undefined, project: { id: 'another-project' } },
  { app: { id: 'another-project' }, project: { id: projectId } },
  { app: { id: '' }, project: { id: projectId } },
  { isForIosSimulator: false },
  { artifacts: {} },
])('does not select an incompatible EAS artifact: %j', async (change) => {
  const { plan } = planFixture([{ ...build, ...change }]);
  expect(await plan).toMatchObject({ buildId: null, missing: { code: 'STIM_EAS_BUILD_MISSING' } });
});

test.each([['eas-cli/18.8.0 darwin-arm64 node-v22.22.2', 'eas-cli 18.8.0 (/eas) cannot download a build by ID']])(
  'an eas-cli without build:download --build-id refuses before any EAS command (%s)',
  async (easCliVersion, message) => {
    const { resolve, calls } = fixture({ easCliVersion });
    const result = await resolve();
    expect(result).toMatchObject({ ok: false, code: 'STIM_EAS_UNAVAILABLE' });
    if (result?.ok !== false) throw new Error('Expected a refusal');
    expect(result.message).toContain(message);
    expect(result.message).toContain('needs eas-cli 18.9.0 or later');
    expect(result.remedy).toContain('npm install --global eas-cli@latest');
    expect(calls).toEqual([]);
  },
);

test('the first eas-cli release with build:download --build-id downloads the build', async () => {
  const { resolve } = fixture({ easCliVersion: 'eas-cli/18.9.0 linux-x64 node-v22.18.0' });
  expect(await resolve()).toMatchObject({ ok: true, cacheHit: 'remote' });
});

test.each(['config'])('a failed %s is not a cache miss and does not expose command output', async (failCommand) => {
  const result = await fixture({ failCommand }).resolve();
  expect(result).toMatchObject({ ok: false, code: 'STIM_EAS_UNAVAILABLE' });
  expect(JSON.stringify(result)).not.toContain('private environment value');
});

test.each([{ developmentClient: false }, { distribution: 'store' }, { simulator: false }])(
  'rejects a profile that cannot produce simulator development builds: %j',
  async (config) => {
    const { resolve, calls } = fixture({ config });
    expect(await resolve()).toMatchObject({ ok: false, code: 'STIM_BAD_ARG' });
    expect(calls.map((call) => call[0])).toEqual(['config']);
  },
);

test.each([
  { platform: 'ios' as const, config: { buildConfiguration: 'Release' } },
  { platform: 'android' as const, config: { gradleCommand: ':app:assembleRelease' } },
  { platform: 'android' as const, config: { gradleCommand: ':app:bundleDebug' } },
])('refuses incompatible development profile overrides: %j', async ({ platform, config }) => {
  const { resolve, calls } = fixture({ platform, config });
  expect(await resolve()).toMatchObject({ ok: false, code: 'STIM_BAD_ARG' });
  expect(calls.map((call) => call[0])).toEqual(['config']);
});

test.each([
  { platform: 'ios' as const, config: { buildConfiguration: 'Debug' } },
  { platform: 'android' as const, config: { gradleCommand: ':app:assembleDevelopmentDebug' } },
])('accepts explicit development profile overrides: %j', async ({ platform, config }) => {
  const { resolve } = fixture({ platform, config, builds: [{ ...build, platform: platform.toUpperCase() }] });
  expect(await resolve()).toMatchObject({ ok: true, cacheHit: 'remote' });
});

test('a held claim prevents downloading or storing an artifact', async () => {
  const { resolve, calls } = fixture();
  vi.mocked(locks.acquireBuildLock).mockReturnValue({
    path: '/claim',
    held: { pid: 12, projectRoot: root, startedAt: null, logFile: null },
  });
  expect(await resolve()).toMatchObject({ ok: false, code: 'STIM_EAS_UNAVAILABLE' });
  expect(calls.map((call) => call[0])).toEqual(['config', 'fingerprint:generate', 'build:list']);
});

test('a failed device claim preserves the original device selection in its retry guidance', async () => {
  const { resolve } = fixture({ physical: true, builds: [{ ...build, isForIosSimulator: false }] });
  vi.mocked(locks.acquireBuildLock).mockImplementation(() => {
    throw new ClaimUnavailableError('identity unavailable');
  });
  const result = await resolve();
  expect(result).toMatchObject({ ok: false, code: 'STIM_CLAIM_UNAVAILABLE' });
  if (result?.ok !== false) throw new Error('Expected a refusal');
  expect(result.remedy).toContain('retry the same Stim command');
  expect(result.remedy).not.toContain('--device');
});

function planFixture(builds: unknown[]) {
  const { calls } = fixture({ builds });
  const plan = planEasDevelopmentBuild({
    root,
    platform: 'ios',
    profile,
    note: () => {},
    readEasCliVersion: () => 'eas-cli/24.8.0 darwin-arm64 node-v22.22.2',
  });
  return { calls, plan };
}

test('a remote-device plan finds the EAS build without downloading, claiming or asserting a local device', async () => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '55.0.0' } }));
  writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'fixture', slug: 'fixture' } }));
  root = realpathSync(root);
  const { calls } = fixture({ builds: [build] });
  const context = testContext({ projectRoot: root, output: () => {} });
  const plan = await withAmbientContext(context, () =>
    readIosBuildPlan(context, { easProfile: profile, remote: 'build-mini' }),
  );
  expect(plan).toMatchObject({
    fingerprint,
    cacheKey: expect.stringMatching(/^eas-[a-f0-9]{64}-debug-sim$/),
    cacheHit: 'remote',
    provider: 'eas',
    placement: 'unknown; device placement is selected when the command runs',
    buildPlacement: { preference: 'auto', reason: 'cache hit; no compilation expected' },
  });
  expect(calls.map((args) => args[0])).toEqual(['config', 'fingerprint:generate', 'build:list']);
  expect(locks.acquireBuildLock).not.toHaveBeenCalled();
});

test('a plan reports an EAS miss as the refusal the run would print', async () => {
  const { plan } = planFixture([]);
  expect(await plan).toEqual({
    ok: true,
    fingerprint,
    buildId: null,
    cacheKey: null,
    missing: expect.objectContaining({ code: 'STIM_EAS_BUILD_MISSING' }),
  });
});

describe('remote.easBuildFallback', () => {
  const eligible = {
    profile: 'development-simulator',
    buildMachine: 'auto',
    eas: true,
    isExpo: true,
    release: false,
    physical: false,
    selectors: [null, undefined],
  };

  test('an automatic Debug simulator build of an Expo app falls back with the setting profile', () => {
    expect(easBuildFallbackProfile(eligible)).toBe('development-simulator');
  });

  test.each([
    ['the setting is unset', { profile: null }],
    ['--eas-profile already names a build', { easProfile: 'development' }],
    ['--remote-build local', { buildMachine: 'local' }],
    ['--remote-build remote', { buildMachine: 'remote' }],
    ['--remote-build remote-only', { buildMachine: 'remote-only' }],
    ['a named build machine', { buildMachine: 'mini' }],
    ['the integration has no EAS builds', { eas: false }],
    ['a bare React Native app', { isExpo: false }],
    ['a release build', { release: true }],
    ['a physical device', { physical: true }],
    ['a scheme or variant selection', { selectors: ['Staging'] }],
    ['an iOS configuration other than Debug', { configuration: 'Staging' }],
    ['--no-build-cache', { buildCache: false }],
  ])('never falls back when %s', (_case, change) => {
    expect(easBuildFallbackProfile({ ...eligible, ...change })).toBeNull();
  });

  test('downloads a finished EAS build of the same fingerprint without starting one', async () => {
    const { fallBack, calls } = fixture();
    expect(await fallBack()).toMatchObject({ ok: true, buildId: 'build-1', started: false });
    expect(calls.map((call) => call[0])).toEqual(['config', 'fingerprint:generate', 'build:list', 'build:download']);
  });

  test('starts a build when EAS has none, waits for it to finish, then downloads it', async () => {
    const { fallBack, calls } = fixture({ builds: [], viewStatuses: ['IN_QUEUE', 'IN_PROGRESS', 'FINISHED'] });
    const result = await fallBack();
    expect(result).toMatchObject({ ok: true, buildId: 'started-1', started: true, fingerprint });
    expect(calls.map((call) => call[0])).toEqual([
      'config',
      'fingerprint:generate',
      'build:list',
      'build',
      'build:view',
      'build:view',
      'build:view',
      'build:download',
    ]);
    expect(calls[3]).toEqual(expect.arrayContaining(['--platform', 'ios', '--profile', profile, '--no-wait']));
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['--build-id', 'started-1']));
  });

  test('a build that errors on EAS is a refusal, not an artifact', async () => {
    const { fallBack } = fixture({ builds: [], viewStatuses: ['ERRORED'] });
    expect(await fallBack()).toMatchObject({
      ok: false,
      code: 'STIM_EAS_UNAVAILABLE',
      message: 'EAS build started-1 ended errored: EAS_BUILD_UNKNOWN_GRADLE_ERROR: Gradle build failed.',
    });
  });

  test('a logged-out eas-cli runs no EAS command', async () => {
    const { fallBack, calls } = fixture({ builds: [] });
    expect(await fallBack({ loggedIn: false })).toMatchObject({
      ok: false,
      code: 'STIM_EAS_UNAVAILABLE',
      message: 'eas-cli is not logged in',
    });
    expect(calls).toEqual([]);
  });

  test('cancelling the run cancels the EAS build it started', async () => {
    const { fallBack, calls } = fixture({ builds: [] });
    const abort = new AbortController();
    const context = testContext({ projectRoot: root });
    let drainingOnAbort = false;
    await expect(
      fallBack({
        context,
        signal: abort.signal,
        sleep: async () => {
          abort.abort();
          refuseDeclaredSpawns(context, 'the run was cancelled');
          drainingOnAbort = operationState(context).draining;
        },
      }),
    ).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
    expect(drainingOnAbort).toBe(true);
    expect(calls.at(-1)).toEqual(['build:cancel', 'started-1', '--non-interactive']);
  });

  test('terminating the process cancels the EAS build it started', async () => {
    const { fallBack, calls } = fixture({ builds: [] });
    const terminate = new AbortController();
    const context = testContext({ projectRoot: root, signal: terminate.signal });
    let drainingOnAbort = false;
    await expect(
      fallBack({
        context,
        sleep: async () => {
          terminate.abort('SIGTERM');
          drainingOnAbort = operationState(context).draining;
        },
      }),
    ).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
    expect(drainingOnAbort).toBe(true);
    expect(operationState(context).cancelled).toBe('terminated by SIGTERM');
    expect(calls.at(-1)).toEqual(['build:cancel', 'started-1', '--non-interactive']);
  });

  test('a cancel while EAS accepts the build still cancels it once its ID is known', async () => {
    const abort = new AbortController();
    const { fallBack, calls } = fixture({ builds: [], onBuild: () => abort.abort() });
    await expect(fallBack({ signal: abort.signal })).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
    expect(calls.map(([command]) => command).slice(-2)).toEqual(['build', 'build:cancel']);
  });

  test.skipIf(process.platform === 'win32')(
    'a pending stop request does not block interrupting an EAS submit',
    async () => {
      const operation = processOperation(root);
      const exit = vi.spyOn(process, 'exit').mockImplementation(asProcessExit(() => {}));
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
      const notes: string[] = [];
      let exitedAfterFirst = false;
      await withNativeBuildRun(
        operation.context,
        root,
        { command: 'ios' },
        async (claim) => {
          const { fallBack } = fixture({
            builds: [],
            onBuild: () => {
              operation.cancel('SIGINT');
              exitedAfterFirst = exit.mock.calls.length > 0;
              requestNativeRunCancel(root, claim.claimId);
              operation.cancel('SIGINT');
            },
          });
          await expect(
            fallBack({
              context: operation.context,
              signal: runCancellationSignal(operation.context),
              note: (line) => notes.push(line),
            }),
          ).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
        },
        { write: () => {} },
      );
      expect(notes).toContainEqual(expect.stringContaining('interrupt again to stop now'));
      expect(exitedAfterFirst).toBe(false);
      expect(kill).toHaveBeenCalledWith(-process.pid, 'SIGINT');
      expect(exit).toHaveBeenCalledExactlyOnceWith(130);
    },
  );

  test('a build Stim stops polling is cancelled, not left running', async () => {
    const { fallBack, calls } = fixture({ builds: [], failCommand: 'build:view' });
    expect(await fallBack()).toMatchObject({ ok: false, code: 'STIM_EAS_UNAVAILABLE' });
    expect(calls.at(-1)).toEqual(['build:cancel', 'started-1', '--non-interactive']);
  });

  test('a failed submit is a sanitized refusal that says a build may exist', async () => {
    const { fallBack } = fixture({ builds: [], failCommand: 'build' });
    const notes: string[] = [];
    const result = await fallBack({ note: (line) => notes.push(line) });
    expect(result).toMatchObject({ ok: false, code: 'STIM_EAS_UNAVAILABLE' });
    expect(JSON.stringify(result)).not.toContain('private environment value');
    expect(notes.at(-1)).toContain('EAS may have accepted the build');
  });

  test('an expo-updates project whose native project Git does not ignore never starts a build', async () => {
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), '');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'expo-updates': '1.0.0' } }));
    const { fallBack, calls } = fixture({ platform: 'android', builds: [] });
    expect(await fallBack()).toMatchObject({
      ok: false,
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('android/app/build.gradle'),
    });
    expect(calls.map(([command]) => command)).not.toContain('build');
  });

  test.each([
    {
      case: 'whose native project Git ignores starts a build',
      gitignore: 'android/\n',
      easignore: null,
      expected: { ok: true },
    },
    {
      case: 'whose manifest Git does not ignore never starts a build',
      gitignore: 'android/app/build.gradle\n',
      easignore: null,
      expected: {
        ok: false,
        code: 'STIM_BAD_ARG',
        message: expect.stringContaining('android/app/src/main/AndroidManifest.xml is not ignored by Git'),
      },
    },
    {
      case: 'with a .easignore never starts a build, even when it lists the native project',
      gitignore: 'android/\n',
      easignore: 'android/\n',
      expected: {
        ok: false,
        code: 'STIM_BAD_ARG',
        message: expect.stringContaining('the project has a .easignore, which Stim does not evaluate'),
      },
    },
  ])('an expo-updates native project $case', async ({ gitignore, easignore, expected }) => {
    mkdirSync(join(root, 'android', 'app', 'src', 'main'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), '');
    writeFileSync(join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), '');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'expo-updates': '1.0.0' } }));
    writeFileSync(join(root, '.gitignore'), gitignore);
    if (easignore !== null) writeFileSync(join(root, '.easignore'), easignore);
    getExecutor().runFile('git', ['init', '-q'], { cwd: root, timeoutMs: 30_000 });
    const { fallBack, calls } = fixture({ platform: 'android', builds: [] });
    expect(await fallBack()).toMatchObject(expected);
    expect(calls.map(([command]) => command).includes('build')).toBe(expected.ok);
  });

  test('a started EAS build stays in the EAS builds ledger, keyed in its message, until it ends', async () => {
    let submitting: EasBuildClaim[] = [];
    let polling: EasBuildClaim[] = [];
    let message = '';
    const entries = () => [...readEasBuildLedger(join(home, 'eas-ledger')).claims.values()];
    const { fallBack } = fixture({
      builds: [],
      viewStatuses: ['IN_PROGRESS', 'FINISHED'],
      onBuild: (args) => {
        submitting = entries();
        message = args[args.indexOf('--message') + 1] ?? '';
      },
    });
    expect(
      await fallBack({
        sleep: async () => {
          polling = entries();
        },
      }),
    ).toMatchObject({ ok: true, buildId: 'started-1' });
    expect(submitting).toEqual([
      expect.objectContaining({ easProjectId: projectId, profile, buildId: null, ownerPid: process.pid }),
    ]);
    expect(message).toBe(`Stim: no build slot was free (${submitting[0]?.key})`);
    expect(polling).toEqual([expect.objectContaining({ submitPid: process.pid, buildId: 'started-1' })]);
    expect(readEasBuildLedger(join(home, 'eas-ledger')).claims.size).toBe(0);
  });

  test.each([
    { why: 'an unreadable ledger', ledger: '{', ownTokenFails: false },
    { why: 'no process identity of its own', ledger: null, ownTokenFails: true },
  ])('with $why, the fallback starts no EAS build', async ({ ledger, ownTokenFails }) => {
    mkdirSync(join(home, 'eas-ledger'), { recursive: true });
    if (ledger !== null) writeFileSync(join(home, 'eas-ledger', 'builds.json'), ledger);
    hooks.ownTokenFails = ownTokenFails;
    const { fallBack, calls } = fixture({ builds: [] });
    expect(await fallBack()).toMatchObject({ ok: false, code: 'STIM_CLAIM_UNAVAILABLE' });
    expect(calls.map(([command]) => command)).not.toContain('build');
  });

  test('a cancel that lands while the ledger entry is written starts no build and leaves no entry', async () => {
    const abort = new AbortController();
    hooks.afterLedgerWrite = () => abort.abort();
    const { fallBack, calls } = fixture({ builds: [] });
    await expect(fallBack({ signal: abort.signal })).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
    expect(calls.map(([command]) => command)).not.toContain('build');
    expect(readEasBuildLedger(join(home, 'eas-ledger')).claims.size).toBe(0);
  });

  test.each([
    { cancel: 'succeeds', failCommand: '', left: [] },
    { cancel: 'fails', failCommand: 'build:cancel', left: ['started-1'] },
  ])(
    'when Stim cancels the build it started and the cancel $cancel, the ledger keeps $left',
    async ({ failCommand, left }) => {
      const abort = new AbortController();
      const { fallBack } = fixture({ builds: [], failCommand });
      await expect(fallBack({ signal: abort.signal, sleep: async () => abort.abort() })).rejects.toMatchObject({
        code: 'STIM_CANCELLED',
      });
      expect([...readEasBuildLedger(join(home, 'eas-ledger')).claims.values()].map((entry) => entry.buildId)).toEqual(
        left,
      );
    },
  );

  const seed = (claims: EasBuildClaim[]) => {
    mkdirSync(join(home, 'eas-ledger'), { recursive: true });
    writeFileSync(
      join(home, 'eas-ledger', 'builds.json'),
      JSON.stringify({ version: 1, claims: Object.fromEntries(claims.map((entry) => [entry.key, entry])) }),
    );
  };
  const claim = (
    key: string,
    {
      owner = 999_999,
      submit = null,
      buildId = null,
      easProjectId = projectId,
    }: Partial<{
      owner: number;
      submit: number | null;
      buildId: string | null;
      easProjectId: string;
    }> = {},
  ): EasBuildClaim => {
    const token = (pid: number) => (pid === process.pid ? (captureProcessToken(process.pid) ?? '') : 'dead');
    return {
      key,
      ownerPid: owner,
      ownerToken: token(owner),
      projectRoot: join(home, 'removed-worktree'),
      easProjectId,
      platform: 'ios',
      profile,
      startedAt: new Date().toISOString(),
      submitPid: submit,
      submitToken: submit === null ? null : token(submit),
      buildId,
    };
  };

  test('a run cancels the running EAS builds of its EAS project that ended runs left, and settles their entries', async () => {
    seed([
      claim('withid', { buildId: 'orphan-1' }),
      claim('finished', { buildId: 'done-1' }),
      claim('gone', { buildId: 'missing-1' }),
      claim('noid', { submit: 999_999 }),
      claim('unmatched'),
      claim('uploading', { submit: process.pid }),
      claim('live', { owner: process.pid, buildId: 'live-1' }),
      claim('elsewhere', { easProjectId: 'project-2', buildId: 'orphan-3' }),
    ]);
    const notes: string[] = [];
    const { fallBack, calls } = fixture({
      listed: [
        { id: 'orphan-2', status: 'IN_QUEUE', message: 'Stim: no build slot was free (noid)' },
        { id: 'other', status: 'IN_QUEUE', message: 'Stim: no build slot was free (someone-else)' },
      ],
    });
    expect(await fallBack({ note: (line) => notes.push(line) })).toMatchObject({ ok: true, buildId: 'build-1' });
    expect(calls.filter(([command]) => command === 'build:cancel').map(([, id]) => id)).toEqual([
      'orphan-1',
      'orphan-2',
    ]);
    expect(notes).toContainEqual(expect.stringContaining('run npx eas-cli build:cancel missing-1'));
    expect(notes.join('\n')).not.toContain('build not found');
    expect([...readEasBuildLedger(join(home, 'eas-ledger')).claims.keys()].toSorted()).toEqual([
      'elsewhere',
      'live',
      'uploading',
    ]);
  });

  test.each([
    { why: 'one status lookup fails', listFails: 'in-queue', listed: [] },
    {
      why: 'a status lists a full page',
      listFails: '',
      listed: Array.from({ length: 50 }, (_, index) => ({ id: `b${index}`, status: 'IN_QUEUE', message: 'other' })),
    },
  ])('when $why, every entry without a build ID stays', async ({ listFails, listed }) => {
    seed([claim('first'), claim('second')]);
    const notes: string[] = [];
    const { fallBack, calls } = fixture({ listFails, listed });
    expect(await fallBack({ note: (line) => notes.push(line) })).toMatchObject({ ok: true, buildId: 'build-1' });
    expect([...readEasBuildLedger(join(home, 'eas-ledger')).claims.keys()].toSorted()).toEqual(['first', 'second']);
    const running = calls.filter(
      (args) => args[0] === 'build:list' && args[args.indexOf('--status') + 1] !== 'finished',
    );
    expect(running).toHaveLength(listFails ? 2 : 3);
    expect(notes.join('\n')).not.toContain('EAS is unavailable');
  });

  test.each([
    { entry: 'with a build ID', seeded: { buildId: 'orphan-1' }, left: [] },
    { entry: 'found by its key', seeded: {}, left: ['orphan'] },
  ])('a failed cancel of an orphan $entry prints no eas-cli output', async ({ seeded, left }) => {
    seed([claim('orphan', seeded)]);
    const notes: string[] = [];
    const { fallBack } = fixture({
      failCommand: 'build:cancel',
      listed: [{ id: 'orphan-2', status: 'IN_QUEUE', message: 'Stim: no build slot was free (orphan)' }],
    });
    expect(await fallBack({ note: (line) => notes.push(line) })).toMatchObject({ ok: true, buildId: 'build-1' });
    expect(notes.join('\n')).not.toContain('private environment value');
    expect([...readEasBuildLedger(join(home, 'eas-ledger')).claims.keys()]).toEqual(left);
  });

  test('an eas build that exits after the sweep listed the running builds keeps its entry', async () => {
    seed([claim('first'), claim('uploading', { submit: 888_888 })]);
    const { fallBack } = fixture();
    expect(await fallBack()).toMatchObject({ ok: true, buildId: 'build-1' });
    expect([...readEasBuildLedger(join(home, 'eas-ledger')).claims.keys()]).toEqual(['uploading']);
  });

  test('a run that finds other runs downloading the same EAS build waits until it holds the download', async () => {
    vi.spyOn(locks, 'acquireBuildLock')
      .mockReturnValueOnce({ held: { pid: 1, projectRoot: null, startedAt: null, logFile: null } })
      .mockReturnValueOnce({ held: { pid: 2, projectRoot: null, startedAt: null, logFile: null } })
      .mockReturnValue({ acquired: true });
    const wait = vi.spyOn(locks, 'waitForBuild').mockResolvedValue({ lockReleased: true });
    const { fallBack, calls } = fixture();
    expect(await fallBack()).toMatchObject({ ok: true, buildId: 'build-1', started: false });
    expect(wait).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)?.[0]).toBe('build:download');
  });

  test('a native project without expo-updates still starts a build', async () => {
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), '');
    const { fallBack, calls } = fixture({ platform: 'android', builds: [] });
    expect(await fallBack()).toMatchObject({ ok: true, started: true });
    expect(calls.map(([command]) => command)).toContain('build');
  });

  test('a profile with autoIncrement never starts a build', async () => {
    const { fallBack, calls } = fixture({ builds: [], config: { autoIncrement: true } });
    expect(await fallBack()).toMatchObject({ ok: false, code: 'STIM_BAD_ARG' });
    expect(calls.map(([command]) => command)).not.toContain('build');
  });
});
