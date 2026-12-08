import assert from 'node:assert';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceName } from '@stim-cli/core';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { operationState } from '../engine/operation-state.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { testContext } from './_context.ts';
import { acquireWarmClaim } from '../engine/warm-claim.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import {
  PREBUILD_ERROR,
  planPrebuild,
  planPrebuildAsync,
  planUnfingerprintedPrebuild,
  nativeDirCarry,
  prebuildPlanRefusal,
  prebuildRecordStatus,
  recordPrebuild,
  regeneratesClean,
  runPrebuild,
} from '../engine/prebuild.ts';
import { makeChildProcess, makeWriter } from './_factories.ts';
import { FINGERPRINT_SCHEMA } from '../fingerprint/key.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';

type WriteRecord = { src: string; level: string; msg: string; event?: string };

type SpawnCall = { cmd: string; args: string[]; opts: Record<string, unknown> };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-prebuild-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { expo: '52.0.0' } }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function installFakeExpoBin() {
  const dir = join(root, 'node_modules', '.bin');
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'expo');
  writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  chmodSync(bin, 0o755);
  return bin;
}

describe('the decision', () => {
  test.each([planPrebuild, planPrebuildAsync])(
    'prebuild planning compares the recorded fingerprint and refuses a git-tracked or unreadable checkout',
    async (planner) => {
      process.env.STIM_HOME = join(root, 'stim-home');
      try {
        mkdirSync(join(root, 'ios'), { recursive: true });
        writeFileSync(join(root, 'ios', 'Podfile'), '');
        const plan = (fingerprint: string, hash: string | null = null) =>
          planner(root, 'ios', {
            isExpo: true,
            fingerprint,
            native: hash ? 'tracked' : 'generated',
          });
        expect(await plan('abc')).toBe('regenerate');
        expect(await plan('abc', 'native-directory-hash')).toBe('none');
        recordPrebuild(root, 'ios', 'abc');
        recordPrebuild(root, 'android', 'def');
        expect(await plan('abc')).toBe('none');
        expect(await plan('abd')).toBe('regenerate');

        writeFileSync(join(root, '.git'), 'gitdir: /nonexistent/stim-broken-worktree\n');
        expect(await plan('abd')).toBe('refuse');
        rmSync(join(root, '.git'));

        execFileSync('git', ['init', '-q', root]);
        execFileSync('git', ['-C', root, 'add', 'ios/Podfile']);
        expect(await plan('abd')).toBe('refuse');
      } finally {
        delete process.env.STIM_HOME;
      }
    },
  );
});

test.each([
  ['a generated ios/ Stim has no record of', null, 'generated', 'regenerate', true],
  ['a generated ios/ Stim recorded from another fingerprint', 'older-fingerprint', 'generated', 'regenerate', false],
  ['an ios/ git tracks', null, 'tracked', 'none', false],
  ['an ios/ git tracks but the fingerprint leaves out', null, 'generated', 'refuse', false],
] as const)('%s plans %s, clean %s', async (_name, recorded, native, action, clean) => {
  process.env.STIM_HOME = join(root, 'stim-home');
  try {
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'ios'));
    writeFileSync(join(root, 'ios', 'Podfile'), '');
    if (action !== 'regenerate') execFileSync('git', ['-C', root, 'add', 'ios/Podfile']);
    if (recorded) recordPrebuild(root, 'ios', recorded);
    expect(await planPrebuildAsync(root, 'ios', { isExpo: true, fingerprint: 'current-fingerprint', native })).toBe(
      action,
    );
    expect(action === 'regenerate' && regeneratesClean(root, 'ios')).toBe(clean);
  } finally {
    delete process.env.STIM_HOME;
  }
});

test('an uncertain key never regenerates existing generated native files', async () => {
  execFileSync('git', ['init', '-q', root]);
  expect(await planUnfingerprintedPrebuild(root, 'ios', true)).toBe('generate');
  mkdirSync(join(root, 'ios'));
  writeFileSync(join(root, 'ios', 'Podfile'), '');
  expect(await planUnfingerprintedPrebuild(root, 'ios', true)).toBe('refuse');
  execFileSync('git', ['-C', root, 'add', 'ios/Podfile']);
  expect(await planUnfingerprintedPrebuild(root, 'ios', true)).toBe('none');
  expect(await planUnfingerprintedPrebuild(root, 'ios', false)).toBe('none');
});

test.skipIf(process.platform === 'win32')(
  'an uncertain key recognizes tracked native files through a checkout alias',
  async () => {
    const alias = `${root}-alias`;
    try {
      execFileSync('git', ['init', '-q', root]);
      mkdirSync(join(root, 'ios'));
      writeFileSync(join(root, 'ios', 'Podfile'), '');
      execFileSync('git', ['-C', root, 'add', 'ios/Podfile']);
      symlinkSync(root, alias);
      expect(await planUnfingerprintedPrebuild(alias, 'ios', true)).toBe('none');
    } finally {
      rmSync(alias, { force: true });
    }
  },
);

test('an uncertain key refuses an existing native directory outside Git', async () => {
  mkdirSync(join(root, 'ios'));
  expect(await planUnfingerprintedPrebuild(root, 'ios', true)).toBe('refuse');
});

test('unverified Git cleanup refuses prebuild instead of treating tracking as unknown', async () => {
  const failure = Object.assign(new Error('Git cleanup unverified'), {
    code: 'STIM_CLAIM_UNAVAILABLE',
    reportCleanup: true,
  });
  setExecutor({
    ...getExecutor(),
    runFileAsync: async () => {
      throw failure;
    },
  });
  try {
    await expect(planUnfingerprintedPrebuild(root, 'ios', true, new AbortController().signal)).rejects.toBe(failure);
  } finally {
    resetExecutor();
  }
});

test('warm carry does not wait on a source native-run owner', async () => {
  const home = join(root, 'home');
  const claimRoot = join(home, 'workspaces', workspaceName(root), 'native-run.lock');
  const acquired = tryAcquireClaim({ root: claimRoot, mode: 'exclusive' });
  assert(acquired.acquired);
  try {
    const operation = testContext({ home, projectRoot: root });
    const result = await nativeDirCarry(root, 'ios', operation);
    expect(result).toMatchObject({ reason: expect.stringContaining('busy or unresolved') });
  } finally {
    releaseClaim(acquired.acquired);
  }
});

test('independent unresolved source checks retain both transferred native claims', async () => {
  const home = join(root, 'home');
  const apps = ['one', 'two'].map((name) => join(root, name));
  for (const app of apps) mkdirSync(app);
  const operation = testContext({ home, projectRoot: root });
  const releases: ((failures: readonly unknown[]) => void)[] = [];
  await Promise.all(apps.map((app) => nativeDirCarry(app, 'ios', operation, (release) => releases.push(release))));
  const claims = [...operationState(operation).declaring];
  expect(claims).toHaveLength(2);
  const failures = claims.map((claim) => new WorkspaceProcessCleanupError([claim], 'Unverified cleanup', 'Inspect.'));
  try {
    for (const release of releases) release(failures);
    for (const claim of claims)
      expect(readClaimSet(claim.root).live.some((entry) => entry.claimId === claim.claimId)).toBe(true);
  } finally {
    for (const claim of claims) releaseClaim(claim);
  }
});

test('warm carry skips while a build holding native-run waits for the warm claim', async () => {
  const previousHome = process.env.STIM_HOME;
  const home = join(root, 'home');
  process.env.STIM_HOME = home;
  const warm = await acquireWarmClaim({ repositoryRoot: root, phase: 'refresh' });
  const native = tryAcquireClaim({
    root: join(home, 'workspaces', workspaceName(root), 'native-run.lock'),
    mode: 'exclusive',
  }).acquired;
  assert(native);
  let resume!: () => void;
  let waiting!: () => void;
  const waitStarted = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const blocked = acquireWarmClaim({
    repositoryRoot: root,
    phase: 'refresh',
    sleep: () =>
      new Promise<void>((resolve) => {
        resume = resolve;
        waiting();
      }),
  });
  try {
    await Promise.race([
      waitStarted,
      blocked.then(() => {
        throw new Error('warm claim did not wait');
      }),
    ]);
    expect(await nativeDirCarry(root, 'ios', testContext({ home, projectRoot: root }))).toMatchObject({
      reason: expect.stringContaining('busy or unresolved'),
    });
    warm.release();
    resume();
    const acquired = await blocked;
    acquired.release();
  } finally {
    warm.release();
    resume?.();
    try {
      (await blocked).release();
    } finally {
      releaseClaim(native);
      if (previousHome === undefined) delete process.env.STIM_HOME;
      else process.env.STIM_HOME = previousHome;
    }
  }
});

test('a record of an earlier Stim regenerates an untracked directory and a record Stim cannot read refuses', async () => {
  process.env.STIM_HOME = join(root, 'stim-home');
  try {
    mkdirSync(join(root, 'ios'));
    const options = { isExpo: true, fingerprint: 'new-fingerprint', native: 'generated' as const };
    for (const earlier of [
      'a'.repeat(40),
      ...(FINGERPRINT_SCHEMA > 2 ? [{ schema: 2, hash: 'old-fingerprint' }] : []),
    ]) {
      writeWorkspaceState(root, { prebuild: { ios: earlier } });
      expect(await planPrebuildAsync(root, 'ios', options)).toBe('regenerate');
      expect(regeneratesClean(root, 'ios')).toBe(false);
      expect(await planPrebuildAsync(root, 'ios', { ...options, native: 'tracked' })).toBe('none');
    }
    writeWorkspaceState(root, { prebuild: { ios: { schema: FINGERPRINT_SCHEMA + 1, hash: 'future-fingerprint' } } });
    expect(await planPrebuildAsync(root, 'ios', options)).toBe('refuse');
    expect(prebuildPlanRefusal(root, 'ios').remedy).toMatch(/mv ios ios-\d{4}-\d{2}-\d{2}/);
    rmSync(join(root, 'ios'), { recursive: true });
    expect(await planPrebuildAsync(root, 'ios', { ...options, native: 'tracked' })).toBe('refuse');
    expect(await planPrebuildAsync(root, 'ios', options)).toBe('generate');
    mkdirSync(join(root, 'ios'));
    recordPrebuild(root, 'ios', 'new-fingerprint');
    expect(await planPrebuildAsync(root, 'ios', options)).toBe('none');
  } finally {
    delete process.env.STIM_HOME;
  }
});

describe('the prebuild record', () => {
  test.each([
    ['an unfinished prebuild', null, null, { kind: 'unfinished' }],
    ['no record', undefined, null, { kind: 'unrecorded' }],
    ['the bare hash Stim 1.40 wrote', 'a'.repeat(40), 'abc', { kind: 'earlier' }],
    ['a bare string that is not a 1.40 hash', 'abc', 'abc', { kind: 'foreign' }],
    ['a fractional schema', { schema: 2.5, hash: 'abc' }, 'abc', { kind: 'foreign' }],
    ['a schema no Stim shipped', { schema: 1, hash: 'abc' }, 'abc', { kind: 'foreign' }],
    ['a higher schema', { schema: FINGERPRINT_SCHEMA + 1, hash: 'abc' }, 'abc', { kind: 'foreign' }],
    ['a record without a hash', { schema: FINGERPRINT_SCHEMA }, 'abc', { kind: 'foreign' }],
    [
      'a record equal to the fingerprint',
      { schema: FINGERPRINT_SCHEMA, hash: 'abc' },
      'abc',
      { kind: 'current', generatedFrom: 'abc' },
    ],
    [
      'a record of another fingerprint',
      { schema: FINGERPRINT_SCHEMA, hash: 'abc' },
      'abd',
      { kind: 'moved', recorded: 'abc', current: 'abd' },
    ],
    [
      'a fingerprint that could not be computed',
      { schema: FINGERPRINT_SCHEMA, hash: 'abc' },
      null,
      { kind: 'unfingerprintable', recorded: 'abc' },
    ],
  ])('%s', (_name, recorded, current, status) => {
    expect(prebuildRecordStatus(recorded, current)).toEqual(status);
  });
});

function fakeExpoChild({
  lines = [],
  code = 0,
  signal = null,
  error = null,
  onExitSideEffect = null,
}: {
  lines?: string[];
  code?: number;
  signal?: NodeJS.Signals | null;
  error?: Error | null;
  onExitSideEffect?: (() => void) | null;
} = {}) {
  const child = makeChildProcess();
  setImmediate(() => {
    for (const line of lines) child.stdout?.emit('data', `${line}\n`);
    if (error) {
      child.emit('error', error);
      return;
    }
    onExitSideEffect?.();
    child.emit('exit', code, signal);
  });
  return child;
}

function collectingWriter() {
  const records: WriteRecord[] = [];
  const writer = makeWriter({
    write: (r: WriteRecord) => {
      records.push(r);
      return true;
    },
  });
  return Object.assign(writer, { records });
}

describe('runPrebuild', () => {
  test.each([
    ['57.0.26', false, ['--no-clean']],
    ['56.1.16', false, []],
    ['57.0.26', true, ['--clean']],
  ])('a prebuild over an existing ios/ with expo %s and clean %s', async (version, clean, extra) => {
    installFakeExpoBin();
    mkdirSync(join(root, 'node_modules', 'expo'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'expo', 'package.json'), JSON.stringify({ name: 'expo', version }));
    mkdirSync(join(root, 'ios'), { recursive: true });
    const spawnCalls: SpawnCall[] = [];
    const result = await runPrebuild(root, 'ios', collectingWriter(), {
      isExpo: true,
      clean,
      spawnFn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return fakeExpoChild({ lines: ['Error: [ios.dangerous]: withIosDangerousBaseMod'], code: 1 });
      },
    });
    expect(spawnCalls[0]?.args).toEqual(['prebuild', '-p', 'ios', '--no-install', ...extra]);
    expect(result.failed).toBe(true);
    expect(result.remedy ?? '').toMatch(
      clean ? /Fix what.*expo prebuild.*stim logs --source build/ : /delete ios\/ and run again/,
    );
  });

  test.each([
    ['succeeds', 0, false],
    ['fails', 1, false],
    ['writes its own Podfile.lock', 0, true],
  ])('a clean prebuild that %s keeps ios/Pods and Podfile.lock where it can', async (_name, code, writesLock) => {
    installFakeExpoBin();
    mkdirSync(join(root, 'ios', 'Pods'), { recursive: true });
    writeFileSync(join(root, 'ios', 'Pods', 'Manifest.lock'), 'installed');
    writeFileSync(join(root, 'ios', 'Podfile.lock'), 'pinned');
    writeFileSync(join(root, 'ios', 'Old.swift'), '');
    const result = await runPrebuild(root, 'ios', collectingWriter(), {
      isExpo: true,
      clean: true,
      keepPods: true,
      spawnFn: () =>
        fakeExpoChild({
          code,
          onExitSideEffect: () => {
            expect(existsSync(join(root, 'ios', 'Pods'))).toBe(false);
            rmSync(join(root, 'ios'), { recursive: true });
            mkdirSync(join(root, 'ios'));
            writeFileSync(join(root, 'ios', 'Podfile'), '');
            if (writesLock) writeFileSync(join(root, 'ios', 'Podfile.lock'), 'generated');
          },
        }),
    });
    expect(result.failed ?? false).toBe(code !== 0);
    expect(existsSync(join(root, 'ios', 'Old.swift'))).toBe(false);
    expect(readFileSync(join(root, 'ios', 'Pods', 'Manifest.lock'), 'utf8')).toBe('installed');
    expect(readFileSync(join(root, 'ios', 'Podfile.lock'), 'utf8')).toBe(writesLock ? 'generated' : 'pinned');
    expect(/could not keep ios\/Pods and ios\/Podfile.lock/.test(result.podsNote ?? '')).toBe(writesLock);
    expect(readdirSync(root).filter((name) => name.startsWith('.stim-pods-aside-'))).toEqual([]);
  });

  test.each([0, 1])('a fresh prebuild exiting %s without a native directory fails with a remedy', async (code) => {
    installFakeExpoBin();
    const result = await runPrebuild(root, 'ios', collectingWriter(), {
      isExpo: true,
      spawnFn: () => fakeExpoChild({ lines: ['nothing to do'], code }),
    });
    expect(result.failed).toBe(true);
    expect(result.reason).toMatch(code === 0 ? /did not create ios\// : /exit code 1/);
    expect(result.remedy).toMatch(/Fix what.*expo prebuild.*stim logs --source build/);
  });

  test.each([
    'Error: [android.projectBuildGradle]: withAndroidProjectBuildGradleBaseMod: Expected to find the jitpack string in the config.',
    'TypeError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string.',
  ])('a thrown error reports its message line ahead of a long stack: %s', async (message) => {
    installFakeExpoBin();
    const frames = Array.from({ length: 25 }, (_, i) => `    at frame${i} (plugins/withPlugin.js:${i}:1)`);
    const result = await runPrebuild(root, 'android', collectingWriter(), {
      isExpo: true,
      spawnFn: () => fakeExpoChild({ lines: ['- Running prebuild', message, ...frames], code: 1 }),
    });
    expect(result.failed).toBe(true);
    expect(result.diagnosticLines).toEqual([message, ...frames.slice(0, 4)]);
  });

  test('refuses a bare project with no native directory, with a remedy', async () => {
    const result = await runPrebuild(root, 'ios', collectingWriter(), {
      isExpo: false,
      spawnFn: () => {
        throw new Error('must not spawn prebuild for a bare project');
      },
    });
    expect(result.failed).toBe(true);
    expect(result.code).toBe(PREBUILD_ERROR);
    expect(result.reason).toMatch(/not an Expo/);
    expect(result.remedy).toMatch(/react-native-community/);
    assert(result.error);
    expect(result.error.code).toBe(PREBUILD_ERROR);
  });

  test('reports a project from which expo cannot be resolved', async () => {
    const result = await runPrebuild(root, 'ios', collectingWriter(), {
      isExpo: true,
      spawnFn: () => {
        throw new Error('must not spawn');
      },
    });
    expect(result.failed).toBe(true);
    expect(result.reason).toMatch(/not resolvable/);
    expect(result.remedy).not.toMatch(/^Run `npm install`/);
    expect(result.remedy).toMatch(/workspace root/);
  });
});
