import { SLOW, temps, write, expoApp, baseEnv, key, refusal } from './fingerprint-evaluate-harness.ts';
import {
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
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { getExecutor, setExecutor } from '../exec.ts';
import { readFingerprint, runFingerprintVerification } from '../fingerprint-precompute.ts';
import { fingerprintPendingVerifyDir } from '@stim-cli/core/state';
import { indexDir, recordFiles, writeWorkspaceEnv, type EvalRecord } from '../fingerprint/index-store.ts';
import { workspaceEnv } from '../fingerprint/env.ts';
import { captureProcessIdentity, inspectProcessIdentity } from '../process-identity.ts';
import { runReport } from '../report-runtime.ts';
import { reactNativeProjectDoctor } from '../integrations/react-native-doctor.ts';
import { testContext } from './_context.ts';
import { makeChildProcess } from './_factories.ts';
import { fingerprint, fingerprintRuntime } from '../fingerprint/evaluate.ts';
import { fingerprintSyncFiles } from '../fingerprint/replay.ts';
import { fingerprintOffloadInputs } from '../fingerprint/operation.ts';
import { isUncertain } from '../fingerprint/key.ts';
import { withAmbientContext, workspaceName } from '@stim-cli/core';
import { NATIVE_RUN_LOCK } from '../engine/native-run.ts';
import { workspaceProcessLockPath } from '../engine/workspace-process-lock.ts';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { waitForPid } from './_pid-file.ts';

test('evaluates with the selected operation environment and home when ambient context differs', SLOW, async () => {
  const selectedHome = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-selected-context-')));
  const selectedTemp = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-selected-temp-')));
  temps.push(selectedHome, selectedTemp);
  const observation = join(selectedHome, 'observation.json');
  const root = expoApp({
    'app.config.js': `require('node:fs').writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ flag: process.env.FP_SELECTED, cwd: process.cwd() })); module.exports = { expo: { name: 'fp', slug: 'fp' } };`,
  });
  const env = baseEnv({ STIM_HOME: selectedHome, STIM_TMPDIR: selectedTemp, FP_SELECTED: 'selected' });
  const selected = testContext({ home: selectedHome, projectRoot: root, cwd: root, env });
  const ambient = testContext({ env: baseEnv({ FP_SELECTED: 'ambient' }) });
  let result;
  try {
    result = await withAmbientContext(ambient, () =>
      fingerprint(root, { platform: 'ios' }, { env, operation: selected, embedMode: 'development' }),
    );
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'reportCleanup' in error)
      for (const path of [root, selectedHome, selectedTemp]) {
        const index = temps.indexOf(path);
        if (index >= 0) temps.splice(index, 1);
      }
    throw error;
  }
  expect(isUncertain(result)).toBe(false);
  expect(JSON.parse(readFileSync(observation, 'utf8'))).toEqual({ flag: 'selected', cwd: root });
  expect(existsSync(join(selectedHome, 'fingerprint'))).toBe(true);
  expect(readdirSync(selectedTemp)).toEqual([]);
});

test('honors an operation cancellation when no separate fingerprint signal is supplied', SLOW, async () => {
  const root = expoApp({});
  const controller = new AbortController();
  const reason = new Error('selected operation cancelled');
  const operation = testContext({ projectRoot: root, env: baseEnv(), signal: controller.signal });
  controller.abort(reason);
  await expect(
    fingerprint(root, { platform: 'ios' }, { env: operation.env, operation, embedMode: 'development' }),
  ).rejects.toBe(reason);
});

test('honors a distinct cancelled fingerprint signal before acquiring ownership', SLOW, async () => {
  const root = expoApp({});
  const controller = new AbortController();
  const reason = new Error('fingerprint cancelled');
  const operation = testContext({ projectRoot: root, env: baseEnv() });
  controller.abort(reason);
  await expect(
    fingerprint(
      root,
      { platform: 'ios' },
      { env: operation.env, operation, signal: controller.signal, embedMode: 'development' },
    ),
  ).rejects.toBe(reason);
  const lock = workspaceProcessLockPath(join(operation.home, 'workspaces', workspaceName(root)), NATIVE_RUN_LOCK, true);
  expect(readClaimSet(lock).live).toEqual([]);
});

test('honors a standalone fingerprint signal without an operation', SLOW, async () => {
  const root = expoApp({});
  const controller = new AbortController();
  const reason = new Error('standalone fingerprint cancelled');
  controller.abort(reason);
  await expect(
    fingerprint(root, { platform: 'ios' }, { env: baseEnv(), signal: controller.signal, embedMode: 'development' }),
  ).rejects.toBe(reason);
});

test('the report child uses the selected operation temp root and environment', SLOW, async () => {
  const selectedHome = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-report-home-')));
  const selectedTemp = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-report-temp-')));
  temps.push(selectedHome, selectedTemp);
  const observation = join(selectedHome, 'observation.json');
  const root = expoApp({
    'app.config.js': `require('node:fs').writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ flag: process.env.FP_SELECTED, cwd: process.cwd() })); module.exports = { expo: { name: 'fp', slug: 'fp' } };`,
  });
  const env = baseEnv({ STIM_HOME: selectedHome, STIM_TMPDIR: selectedTemp, FP_SELECTED: 'selected' });
  const selected = testContext({ home: selectedHome, projectRoot: root, cwd: root, env });
  const ambient = testContext({ env: baseEnv({ FP_SELECTED: 'ambient' }) });
  const executor = getExecutor();
  let ownerDirectory = '';
  setExecutor({
    ...executor,
    runFileAsync: (file, args, options) => {
      if (options.input) ownerDirectory = JSON.parse(options.input).ownership.directory;
      return executor.runFileAsync(file, args, options);
    },
  });
  let result;
  try {
    result = await withAmbientContext(ambient, () =>
      readFingerprint(selected, { root, platform: 'ios', embedMode: 'development' }),
    );
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'reportCleanup' in error)
      for (const path of [root, selectedHome, selectedTemp]) {
        const index = temps.indexOf(path);
        if (index >= 0) temps.splice(index, 1);
      }
    throw error;
  }
  expect(result && !isUncertain(result)).toBe(true);
  expect(JSON.parse(readFileSync(observation, 'utf8'))).toEqual({ flag: 'selected', cwd: root });
  expect(dirname(ownerDirectory)).toBe(selectedTemp);
  expect(readdirSync(selectedTemp)).toEqual([]);
});

test('a supplied environment selects the ownership home without an operation', SLOW, async () => {
  const root = expoApp({});
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-selected-home-')));
  temps.push(home);
  const lock = workspaceProcessLockPath(join(home, 'workspaces', workspaceName(root)), NATIVE_RUN_LOCK, true);
  const attempt = tryAcquireClaim({ root: lock, mode: 'exclusive' });
  if (!attempt.acquired) throw new Error('fixture did not acquire the selected home claim');
  try {
    await expect(
      fingerprint(
        root,
        { platform: 'ios' },
        {
          env: baseEnv({ STIM_HOME: home }),
          embedMode: 'development',
          index: 'skip',
        },
      ),
    ).rejects.toMatchObject({ code: 'STIM_LOCK_REFUSED' });
  } finally {
    releaseClaim(attempt.acquired);
  }
});

test('a clean report result after its deadline remains a timeout', async () => {
  const root = expoApp({});
  const context = testContext({ projectRoot: root, env: baseEnv() });
  let now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileAsync: async (_file, _args, options) => {
      const request: { ownership: { acknowledgement: string; nonce: string } } = JSON.parse(String(options.input));
      options.onSpawn?.(makeChildProcess());
      writeFileSync(
        request.ownership.acknowledgement,
        JSON.stringify({ nonce: request.ownership.nonce, settled: true }),
      );
      now += 120_001;
      return JSON.stringify({ uncertain: 'fixture' });
    },
  });
  try {
    await expect(readFingerprint(context, { root, platform: 'ios', embedMode: 'development' })).rejects.toMatchObject({
      code: 'ETIMEDOUT',
    });
    const lock = workspaceProcessLockPath(join(context.home, 'workspaces', workspaceName(root)), NATIVE_RUN_LOCK, true);
    const claims = readClaimSet(lock);
    expect(claims.live).toEqual([]);
    expect(claims.unresolved).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

test('an unacknowledged late report retains ownership rather than returning an ordinary timeout', async () => {
  const root = expoApp({});
  const context = testContext({ projectRoot: root, env: baseEnv() });
  let now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileAsync: async (_file, _args, options) => {
      const request: { ownership: { directory: string } } = JSON.parse(String(options.input));
      temps.push(request.ownership.directory);
      writeFileSync(join(request.ownership.directory, 'group-0.json'), JSON.stringify({ record: null }));
      options.onSpawn?.(makeChildProcess());
      now += 120_001;
      return JSON.stringify({ uncertain: 'fixture' });
    },
  });
  try {
    await expect(readFingerprint(context, { root, platform: 'ios', embedMode: 'development' })).rejects.toMatchObject({
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
    });
    const lock = workspaceProcessLockPath(join(context.home, 'workspaces', workspaceName(root)), NATIVE_RUN_LOCK, true);
    expect(readClaimSet(lock).live.some((claim) => claim.childDeclared)).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test.each([
  ['plain object', () => ({ reportCleanup: true, remedy: 'inspect the child' })],
  ['Error', () => Object.assign(new Error('unverified'), { reportCleanup: true, remedy: 'inspect the child' })],
] as const)('a marked %s outer cleanup failure overrides an acknowledgement', async (_kind, failure) => {
  const root = expoApp({});
  const context = testContext({ projectRoot: root, env: baseEnv() });
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileAsync: async (_file, _args, options) => {
      const request: {
        ownership: { directory: string; acknowledgement: string; nonce: string };
      } = JSON.parse(String(options.input));
      temps.push(request.ownership.directory);
      options.onSpawn?.(makeChildProcess());
      writeFileSync(
        request.ownership.acknowledgement,
        JSON.stringify({ nonce: request.ownership.nonce, settled: true }),
      );
      throw failure();
    },
  });
  await expect(readFingerprint(context, { root, platform: 'ios', embedMode: 'development' })).rejects.toMatchObject({
    code: 'STIM_CLAIM_UNAVAILABLE',
    reportCleanup: true,
  });
  const lock = workspaceProcessLockPath(join(context.home, 'workspaces', workspaceName(root)), NATIVE_RUN_LOCK, true);
  expect(readClaimSet(lock).live.some((claim) => claim.childDeclared)).toBe(true);
});

test('a verification child refuses a queued item for a different fenced workspace', SLOW, async () => {
  const first = expoApp({});
  const second = expoApp({});
  const context = testContext({ projectRoot: first, env: baseEnv() });
  const directory = fingerprintPendingVerifyDir();
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'pending.json'),
    JSON.stringify({
      root: second,
      target: { platform: 'ios' },
      embedMode: 'development',
      hash: 'a',
      inputs: [],
      envRef: { id: 'fixture', digest: 'fixture' },
    }),
  );
  expect(
    await runFingerprintVerification(context, { root: first, platform: 'ios', pendingFile: 'pending.json' }),
  ).toEqual({ verified: 0 });
  expect(readdirSync(directory)).toHaveLength(1);
  for (const root of [first, second]) {
    const lock = workspaceProcessLockPath(join(context.home, 'workspaces', workspaceName(root)), NATIVE_RUN_LOCK, true);
    expect(readClaimSet(lock).live).toEqual([]);
  }
});

test.skipIf(process.platform === 'win32')(
  'a killed verification child has its evaluator stopped by the owner and releases the exact workspace claim',
  { timeout: 30_000 },
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-verify-project-')));
    temps.push(root);
    const marker = join(root, 'evaluator-pid');
    write(join(root, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { 'react-native': '*' } }));
    write(
      join(root, 'node_modules/react-native/package.json'),
      JSON.stringify({ name: 'react-native', version: '0.81.0', main: 'index.js' }),
    );
    write(join(root, 'node_modules/react-native/index.js'), 'module.exports = {};');
    write(
      join(root, 'node_modules/@react-native-community/cli/package.json'),
      JSON.stringify({ name: '@react-native-community/cli', version: '1.0.0' }),
    );
    write(
      join(root, 'node_modules/@react-native-community/cli-config/package.json'),
      JSON.stringify({ name: '@react-native-community/cli-config', version: '1.0.0', main: 'index.js' }),
    );
    write(
      join(root, 'node_modules/@react-native-community/cli-config/index.js'),
      `
    exports.loadConfigAsync = () => {
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
      return { platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } } };
    };
  `,
    );
    const temporary = mkdtempSync(join(tmpdir(), 'stim-fp-verify-temp-'));
    temps.push(temporary);
    const previousTemporary = process.env.STIM_TMPDIR;
    process.env.STIM_TMPDIR = temporary;
    const env = baseEnv({ STIM_TMPDIR: temporary });
    const controller = new AbortController();
    const context = testContext({ projectRoot: root, env, signal: controller.signal });
    const directory = fingerprintPendingVerifyDir();
    mkdirSync(directory, { recursive: true });
    const digest = writeWorkspaceEnv(root, workspaceEnv(env));
    writeFileSync(
      join(directory, 'pending.json'),
      JSON.stringify({
        root,
        target: { platform: 'ios' },
        embedMode: 'development',
        hash: 'a'.repeat(64),
        inputs: [],
        envRef: { id: 'fixture', digest },
      }),
    );
    const real = getExecutor();
    const children: { outer: { pid: number; processToken: string } | null } = { outer: null };
    setExecutor({
      ...real,
      runFileAsync: (file, args, options) =>
        real.runFileAsync(file, args, {
          ...options,
          onSpawn: (child) => {
            options.onSpawn?.(child);
            if (args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs')) && child.pid) {
              const identity = captureProcessIdentity(child.pid);
              if (identity.ok) children.outer = { pid: child.pid, processToken: identity.token };
            }
          },
        }),
    });
    const running = runFingerprintVerification(context, { root, platform: 'ios', pendingFile: 'pending.json' });
    const settled = running.catch((error: unknown) => error);
    let evaluator: { pid: number; processToken: string } | null = null;
    let testFailure: { error: unknown } | undefined;
    try {
      const until = Date.now() + 10_000;
      while ((!children.outer || !existsSync(marker)) && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 25));
      const outer = children.outer;
      if (!outer || !existsSync(marker)) throw new Error('verification evaluator did not start');
      const pid = await waitForPid(marker);
      const identity = captureProcessIdentity(pid);
      if (!identity.ok) throw new Error('evaluator identity unavailable');
      evaluator = { pid, processToken: identity.token };
      if (inspectProcessIdentity(outer) !== 'same') throw new Error('verification child identity changed');
      process.kill(outer.pid, 'SIGKILL');
      expect(await settled).toMatchObject({ message: expect.stringContaining('Command failed') });
      expect(inspectProcessIdentity(evaluator)).toBe('gone');
      const lock = workspaceProcessLockPath(
        join(context.home, 'workspaces', workspaceName(root)),
        NATIVE_RUN_LOCK,
        true,
      );
      expect(readClaimSet(lock)).toMatchObject({ live: [], dead: [], unresolved: [] });
      expect(readdirSync(directory)).toHaveLength(1);
    } catch (error) {
      testFailure = { error };
    }
    try {
      controller.abort();
      if (children.outer && inspectProcessIdentity(children.outer) === 'same')
        process.kill(children.outer.pid, 'SIGKILL');
      await settled;
      if (!evaluator && existsSync(marker)) {
        const pid = Number(readFileSync(marker, 'utf8'));
        const identity = captureProcessIdentity(pid);
        if (identity.ok) evaluator = { pid, processToken: identity.token };
        else {
          for (const path of [root, temporary, context.home]) {
            const index = temps.indexOf(path);
            if (index >= 0) temps.splice(index, 1);
          }
          throw new Error(`Could not verify evaluator cleanup; retained ${root}, ${temporary}, and ${context.home}.`);
        }
      }
      if (!evaluator) {
        for (const path of [root, temporary, context.home]) {
          const index = temps.indexOf(path);
          if (index >= 0) temps.splice(index, 1);
        }
        throw new Error(`Could not verify evaluator cleanup; retained ${root}, ${temporary}, and ${context.home}.`);
      }
      if (inspectProcessIdentity(evaluator) === 'same') process.kill(-evaluator.pid, 'SIGKILL');
      const until = Date.now() + 5000;
      while (inspectProcessIdentity(evaluator) === 'same' && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 25));
      const outerStatus = children.outer ? inspectProcessIdentity(children.outer) : 'unknown';
      if (inspectProcessIdentity(evaluator) !== 'gone' || (outerStatus !== 'gone' && outerStatus !== 'different')) {
        for (const path of [root, temporary, context.home]) {
          const index = temps.indexOf(path);
          if (index >= 0) temps.splice(index, 1);
        }
        throw new Error(`Could not verify child cleanup; retained ${root}, ${temporary}, and ${context.home}.`);
      }
    } finally {
      if (previousTemporary === undefined) delete process.env.STIM_TMPDIR;
      else process.env.STIM_TMPDIR = previousTemporary;
    }
    if (testFailure) throw testFailure.error;
  },
);

test.skipIf(process.platform === 'win32')(
  'a killed report child has its evaluator stopped by the owner and releases the workspace ownership',
  { timeout: 30_000 },
  async () => {
    const root = expoApp({});
    const marker = join(root, 'evaluator-pid');
    write(
      join(root, 'app.config.js'),
      `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    module.exports = { name: 'fp', slug: 'fp' };
  `,
    );
    const controller = new AbortController();
    const operation = testContext({ projectRoot: root, env: baseEnv(), signal: controller.signal });
    const real = getExecutor();
    const children: { outer: { pid: number; processToken: string } | null } = { outer: null };
    setExecutor({
      ...real,
      runFileAsync: (file, args, options) =>
        real.runFileAsync(file, args, {
          ...options,
          onSpawn: (child) => {
            options.onSpawn?.(child);
            if (args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs')) && child.pid) {
              const identity = captureProcessIdentity(child.pid);
              if (identity.ok) children.outer = { pid: child.pid, processToken: identity.token };
            }
          },
        }),
    });
    const pending = readFingerprint(operation, { root, platform: 'ios', embedMode: 'development' });
    const settled = pending.catch((error: unknown) => error);
    let evaluator: { pid: number; processToken: string } | null = null;
    try {
      const until = Date.now() + 10_000;
      while ((!children.outer || !existsSync(marker)) && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(children.outer).not.toBeNull();
      expect(existsSync(marker)).toBe(true);
      const outer = children.outer;
      if (!outer) throw new Error('report child did not start');
      const pid = await waitForPid(marker);
      const identity = captureProcessIdentity(pid);
      if (!identity.ok) throw new Error('evaluator identity unavailable');
      evaluator = { pid, processToken: identity.token };
      expect(inspectProcessIdentity(outer)).toBe('same');
      process.kill(outer.pid, 'SIGKILL');
      expect(await settled).toMatchObject({ message: expect.stringContaining('Command failed') });
      expect(inspectProcessIdentity(evaluator)).toBe('gone');
      const lock = workspaceProcessLockPath(
        join(operation.home, 'workspaces', workspaceName(root)),
        NATIVE_RUN_LOCK,
        true,
      );
      expect(readClaimSet(lock)).toMatchObject({ live: [], dead: [], unresolved: [] });
    } finally {
      controller.abort();
      if (children.outer && inspectProcessIdentity(children.outer) === 'same')
        process.kill(children.outer.pid, 'SIGKILL');
      if (evaluator && inspectProcessIdentity(evaluator) === 'same') process.kill(-evaluator.pid, 'SIGKILL');
      await settled;
      if (evaluator) {
        const until = Date.now() + 5000;
        while (inspectProcessIdentity(evaluator) === 'same' && Date.now() < until)
          await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(evaluator ? inspectProcessIdentity(evaluator) : null).toBe(evaluator ? 'gone' : null);
    }
  },
);

test(
  'normal doctor evaluates project config in the fingerprint child and reports unsupported options',
  SLOW,
  async () => {
    const root = expoApp({
      'fingerprint.config.js': 'module.exports = { preset: "strict" };',
    });
    const marker = join(root, 'doctor-config-ran');
    write(
      join(root, 'app.config.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''); module.exports = { name: 'fp', slug: 'fp' };`,
    );
    const operation = testContext({
      projectRoot: root,
      cwd: root,
      env: baseEnv(),
      signal: new AbortController().signal,
    });
    const doctor = reactNativeProjectDoctor(root);
    if (!doctor.inspectAsync) throw new Error('The fixture has no asynchronous doctor.');
    const findings = await doctor.inspectAsync({
      root,
      settings: {},
      repoRoot: root,
      optimizations: null,
      platforms: ['ios'],
      options: { platform: 'ios', host: 'linux', operation },
    });
    expect(existsSync(marker)).toBe(true);
    expect(findings.some((finding) => finding.detail.includes('fingerprint.config.js preset is ignored'))).toBe(true);
  },
);

test('private evaluator paths never enter the project env or change a repeated key', SLOW, async () => {
  const root = expoApp({
    'app.config.js': `
      if (process.env.STIM_FP_CONTROL !== undefined && process.env.STIM_FP_CONTROL !== 'user value') throw new Error('private evaluator paths leaked');
      module.exports = { name: 'fp', slug: 'fp', extra: { names: Object.keys(process.env).sort() } };
    `,
  });
  const options = {
    env: baseEnv({ APP_FLAG: 'stable', STIM_FP_CONTROL: 'user value' }),
    embedMode: 'development' as const,
    index: 'skip' as const,
  };
  const first = await fingerprint(root, { platform: 'ios' }, options);
  const second = await fingerprint(root, { platform: 'ios' }, options);
  expect(isUncertain(first)).toBe(false);
  expect(isUncertain(second)).toBe(false);
  if (isUncertain(first) || isUncertain(second)) throw new Error('fingerprint unavailable');
  expect(second.hash).toBe(first.hash);
});

test.skipIf(process.platform === 'win32').each(['direct', 'report-child'] as const)(
  '%s fingerprint timeout joins the evaluator descendant',
  { timeout: 30_000 },
  async (mode) => {
    const root = expoApp({});
    const marker = join(root, 'child-pid');
    write(
      join(root, 'app.config.js'),
      `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(marker)}, String(child.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
      module.exports = { name: 'fp', slug: 'fp' };
    `,
    );
    const real = getExecutor();
    setExecutor({
      ...real,
      runFileAsync: (file, args, options) =>
        real.runFileAsync(file, args, {
          ...options,
          timeoutMs: args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs')) ? 'unbounded' : 6000,
        }),
    });
    const controller = new AbortController();
    const context = testContext({
      projectRoot: root,
      env: baseEnv(),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
    });
    const pending =
      mode === 'direct'
        ? fingerprint(
            root,
            { platform: 'ios' },
            { env: context.env, signal: context.signal, operation: context, embedMode: 'development' },
          )
        : runReport(
            context,
            (operation) => readFingerprint(operation, { root, platform: 'ios', embedMode: 'development' }),
            20_000,
          );
    let child: { pid: number; processToken: string } | null = null;
    const settled = pending.catch(() => null);
    try {
      const until = Date.now() + 5000;
      while (!existsSync(marker) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
      const pid = await waitForPid(marker);
      const captured = captureProcessIdentity(pid);
      expect(captured.ok).toBe(true);
      if (!captured.ok) throw new Error('could not capture fixture child identity');
      child = { pid, processToken: captured.token };
      await settled;
      expect(inspectProcessIdentity(child)).toBe('gone');
    } finally {
      controller.abort();
      await settled;
      if (child && inspectProcessIdentity(child) === 'same') process.kill(child.pid, 'SIGKILL');
    }
  },
);

test('worker runtime identity changes when the resolved evaluator package changes', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-runtime-')));
  temps.push(root);
  const cli = join(root, 'node_modules', '@react-native-community', 'cli');
  const config = join(cli, 'node_modules', '@react-native-community', 'cli-config');
  write(join(cli, 'package.json'), JSON.stringify({ name: '@react-native-community/cli', version: '15.0.0' }));
  write(
    join(config, 'package.json'),
    JSON.stringify({ name: '@react-native-community/cli-config', version: '15.1.0' }),
  );
  const first = fingerprintRuntime(root, baseEnv());
  write(
    join(config, 'package.json'),
    JSON.stringify({ name: '@react-native-community/cli-config', version: '16.0.0' }),
  );
  const second = fingerprintRuntime(root, baseEnv());
  expect(first).not.toEqual(second);
});

/** A bare app whose community CLI is a stand-in exporting only the sync `loadConfig`, under pnpm's isolated layout. */
function bareApp(platforms: Record<string, unknown>, project: Record<string, unknown>, cliVersion = '14.0.0'): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-bare-')));
  temps.push(root);
  write(join(root, 'package.json'), JSON.stringify({ name: 'bare', version: '1.0.0' }));
  write(join(root, 'package-lock.json'), '{}\n');
  const cli = join(root, 'node_modules', '@react-native-community', 'cli');
  write(join(cli, 'package.json'), JSON.stringify({ name: '@react-native-community/cli', version: cliVersion }));
  const config = join(cli, 'node_modules', '@react-native-community', 'cli-config');
  write(
    join(config, 'package.json'),
    JSON.stringify({ name: '@react-native-community/cli-config', version: cliVersion, main: 'index.js' }),
  );
  const load = cliVersion.startsWith('13.')
    ? "(projectRoot) => { if (typeof projectRoot !== 'string') throw new TypeError('expected filepath to be a string'); return"
    : '({ projectRoot }) => { return';
  write(
    join(config, 'index.js'),
    `exports.loadConfig = ${load} { root: projectRoot, platforms: ${JSON.stringify(platforms)}, project: ${JSON.stringify(project)}, dependencies: {} }; };\n`,
  );
  write(join(root, 'ios', 'App', 'AppDelegate.swift'), '// app\n');
  return root;
}

const settleBareIndex = () => new Promise((resolve) => setTimeout(resolve, 2100));

describe('fingerprint evaluators on a bare React Native app', () => {
  test('linked react-native-config adds root dotenv files and ENVFILE to a bare build', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    getExecutor().runFile('git', ['init', '--quiet', root], { timeoutMs: 20_000 });
    write(join(root, '.gitignore'), 'node_modules/\n.env*\nconfig/\n');
    const files = ['.env', '.env.staging', 'config/custom'];
    const excluded = ['.env.example', '.env.sentry-build-plugin', '.envrc', '.env.keys', '.env.vault'];
    for (const file of [...files, ...excluded]) write(join(root, file), 'API=one\n');
    const env = baseEnv({ ENVFILE: 'config/custom' });
    const names = async () => (await key(root, env)).inputs.map((row) => row.name);
    expect((await names()).filter((name) => files.includes(name))).toEqual([]);
    const dependency = join(root, 'node_modules/react-native-config');
    write(join(dependency, 'package.json'), '{"name":"react-native-config","version":"1.0.0"}');
    write(join(dependency, 'android/dotenv.gradle'), 'def file = System.env["ENVFILE"] ?: ".env"');
    write(
      join(root, 'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js'),
      `exports.loadConfig = () => ({ platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: { 'react-native-config': { root: ${JSON.stringify(dependency)}, platforms: { ios: {} } } } });`,
    );
    const linked = await key(root, env);
    expect(linked.inputs.map((row) => row.name)).toEqual(expect.arrayContaining(files));
    expect(linked.inputs.filter((row) => excluded.includes(row.name))).toEqual([]);
    const synced = fingerprintSyncFiles(root, linked.inputs, linked.syncFiles);
    expect(synced).toEqual(expect.arrayContaining(files.map((file) => join(root, file))));
    for (const file of excluded) expect(synced).not.toContain(join(root, file));
    write(join(root, '.fingerprintignore'), '.env*\nconfig/custom\n');
    expect((await names()).filter((name) => files.includes(name))).toEqual([]);
  });

  test('an app Gradle script reading .env adds the file', SLOW, async () => {
    const root = bareApp({ android: {} }, { android: { sourceDir: 'android' } });
    write(join(root, '.env'), 'API=one\n');
    write(join(root, 'android/app/build.gradle'), 'def api = file("../../.env").text');
    const result = await key(root, baseEnv(), 'development', 'android');
    expect(result.inputs.map((row) => row.name)).toContain('.env');
  });

  test('Sentry upload scripts leave dotenv files out of the key', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    write(join(root, '.env'), 'API=one\n');
    write(join(root, '.env.sentry-build-plugin'), 'SENTRY_AUTH_TOKEN=test');
    write(
      join(root, 'ios/sentry-xcode.sh'),
      '# load .env files\nexport SENTRY_DOTENV_PATH="$ROOT/.env.sentry-build-plugin"',
    );
    write(
      join(root, 'ios/sentry.gradle.kts'),
      'if (System.getenv("SENTRY_DOTENV_PATH") == null) File("$root/.env.sentry-build-plugin")',
    );
    const result = await key(root, baseEnv());
    expect(
      result.inputs
        .map((row) => row.name)
        .filter((name) => name.startsWith('.env') || name === 'env:SENTRY_DOTENV_PATH'),
    ).toEqual([]);
  });

  test('a nested content module keys locally but refuses unresolvable worker replay', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    const dependency = join(root, 'node_modules', 'container', 'node_modules', 'nested-plugin');
    const plugin = join(dependency, 'index.js');
    write(
      join(dependency, 'package.json'),
      JSON.stringify({ name: 'nested-plugin', version: '1.0.0', main: 'index.js' }),
    );
    write(join(dependency, 'ios', 'Module.m'), '// native\n');
    write(plugin, 'module.exports = () => "first";\n');
    write(join(root, 'node_modules', '.package-lock.json'), '{}');
    const config = join(
      root,
      'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js',
    );
    write(
      config,
      `const plugin = require(${JSON.stringify(plugin)}); exports.loadConfig = ({ projectRoot }) => ({ root: projectRoot, platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: { 'nested-plugin': { root: ${JSON.stringify(dependency)}, callback: plugin, platforms: { ios: {} } } } });`,
    );
    const env = baseEnv();
    const target = { platform: 'ios' as const };
    const compute = (index: 'use' | 'skip') => fingerprint(root, target, { env, embedMode: 'development', index });
    await settleBareIndex();
    const before = await compute('skip');
    const indexed = await compute('use');
    const warm = await compute('use');
    if (isUncertain(before) || isUncertain(indexed) || isUncertain(warm))
      throw new Error('The nested fixture did not produce a fingerprint.');
    expect(before.portable).toBe(false);
    expect(indexed).toMatchObject({ hash: before.hash, portable: false });
    expect(warm).toMatchObject({ hash: before.hash, portable: false, from: 'index' });
    expect(fingerprintOffloadInputs(root, target, before, env)).toMatchObject({ uncertain: expect.any(String) });
    write(plugin, 'module.exports = () => "changed";\n');
    const after = await compute('skip');
    const indexedAfter = await compute('use');
    if (isUncertain(after) || isUncertain(indexedAfter))
      throw new Error('The nested plugin edit produced no fingerprint.');
    expect(after.hash).not.toBe(before.hash);
    expect(indexedAfter).toMatchObject({ hash: after.hash, portable: false });
  });
  function colorApp(copies: Record<string, string>, direct: boolean): string {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    write(join(root, 'node_modules', '.package-lock.json'), '{}');
    write(join(root, 'node_modules/owner/package.json'), JSON.stringify({ name: 'owner', version: '1.0.0' }));
    write(join(root, 'node_modules/owner/index.js'), "module.exports = require('color');\n");
    for (const [dir, version] of Object.entries(copies)) {
      write(join(root, dir, 'package.json'), JSON.stringify({ name: 'color', version }));
      write(join(root, dir, 'index.js'), `module.exports = ${JSON.stringify(version)};\n`);
    }
    write(
      join(root, 'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js'),
      `require('owner');${direct ? " require('color');" : ''} exports.loadConfig = ({ projectRoot }) => ({ root: projectRoot, platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: {} });\n`,
    );
    return root;
  }

  test.skipIf(process.platform === 'win32')(
    'an offload names the project links that point outside the project, never their targets',
    SLOW,
    async () => {
      const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
      const keys = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-keys-')));
      temps.push(keys);
      for (const name of ['a.p8', 'b.p8', 'c.p8', 'd.p8', 'e.p8']) write(join(keys, name), name);
      for (const name of ['a.p8', 'b.p8', 'c.p8', 'd.p8']) symlinkSync(join(keys, name), join(root, 'ios', name));
      write(join(root, 'ios', 'Podfile'), "signing = ENV['SIGNING_DIR']\n");
      mkdirSync(join(root, 'signing'));
      symlinkSync(join(keys, 'e.p8'), join(root, 'signing', 'e.p8'));
      const env = { ...baseEnv(), SIGNING_DIR: join(root, 'signing') };
      const target = { platform: 'ios' as const };
      const result = await fingerprint(root, target, { env, embedMode: 'development', index: 'skip' });
      if (isUncertain(result)) throw new Error(result.uncertain);
      expect(fingerprintOffloadInputs(root, target, result, env)).toEqual({
        uncertain:
          'these links point outside the project, so the fingerprint cannot be mapped to this worker: ios/a.p8, ios/b.p8, ios/c.p8 and 2 more',
      });
    },
  );

  test('npm registry packages keep a portable fingerprint through a shared node_modules symlink', SLOW, async () => {
    const root = colorApp({ 'node_modules/color': '1.0.0', 'node_modules/owner/node_modules/color': '2.0.0' }, true);
    const packages = Object.fromEntries(
      [
        'node_modules/@react-native-community/cli',
        'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config',
        'node_modules/owner',
        'node_modules/color',
        'node_modules/owner/node_modules/color',
      ].map((path) => {
        const { name, version } = JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
        return [
          path,
          { version, resolved: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity: `sha512-${name}` },
        ];
      }),
    );
    write(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
    const clean = realpathSync(mkdtempSync(join(tmpdir(), 'stim-fp-bare-')));
    temps.push(clean);
    for (const path of ['package.json', 'package-lock.json', 'ios'])
      cpSync(join(root, path), join(clean, path), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(clean, 'node_modules'), 'junction');
    const compute = (directory: string, index: 'use' | 'skip' = 'skip') =>
      fingerprint(directory, { platform: 'ios' }, { env: baseEnv(), embedMode: 'development', index });
    const checkout = await compute(root);
    const shared = await compute(clean);
    if (isUncertain(checkout) || isUncertain(shared)) throw new Error('The npm fixture did not produce a fingerprint.');
    expect(checkout.portable).toBe(true);
    expect(shared).toMatchObject({ portable: true, hash: checkout.hash });
    await settleBareIndex();
    await compute(clean, 'use');
    expect(await compute(clean, 'use')).toMatchObject({ portable: true, hash: shared.hash, from: 'index' });
    const files = recordFiles(indexDir('ios', clean, { projectPath: 'ios', gradleRoot: null, module: null }));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const record: EvalRecord = JSON.parse(readFileSync(file, 'utf8'));
      record.format = 4;
      for (const part of Object.values(record.parts)) part.derived.portable = false;
      writeFileSync(file, JSON.stringify(record));
    }
    const refreshed = await compute(clean, 'use');
    expect(refreshed).toMatchObject({ portable: shared.portable, hash: shared.hash, from: 'evaluated' });
  });

  test('two loaded versions of one content package are two inputs, each in the key', SLOW, async () => {
    const root = colorApp({ 'node_modules/color': '1.0.0', 'node_modules/owner/node_modules/color': '2.0.0' }, true);
    const compute = async (index: 'use' | 'skip' = 'skip') => {
      const result = await fingerprint(root, { platform: 'ios' }, { env: baseEnv(), embedMode: 'development', index });
      if (isUncertain(result)) throw new Error(result.uncertain);
      return result;
    };
    const colors = (result: { inputs: { name: string }[] }) =>
      result.inputs.filter((input) => input.name.startsWith('npm:color')).map((input) => input.name);
    await settleBareIndex();
    const first = await compute();
    expect(colors(first)).toEqual(['npm:color@1.0.0/index.js', 'npm:color@2.0.0/index.js']);
    expect((await compute('use')).hash).toBe(first.hash);
    const warm = await compute('use');
    expect(warm).toMatchObject({ hash: first.hash, from: 'index' });
    expect(colors(warm)).toEqual(colors(first));
    write(join(root, 'node_modules/owner/node_modules/color/index.js'), 'module.exports = "nested edit";\n');
    const nested = await compute();
    expect(nested.hash).not.toBe(first.hash);
    write(join(root, 'node_modules/color/index.js'), 'module.exports = "top edit";\n');
    expect((await compute()).hash).not.toBe(nested.hash);
  });

  test('one loaded copy of a content package keys the same hoisted or nested', SLOW, async () => {
    const keyOf = async (dir: string) => {
      const result = await fingerprint(
        colorApp({ [dir]: '1.0.0' }, false),
        { platform: 'ios' },
        { env: baseEnv(), embedMode: 'development', index: 'skip' },
      );
      if (isUncertain(result)) throw new Error(result.uncertain);
      expect(result.inputs.map((input) => input.name)).toContain('npm:color/index.js');
      return result.hash;
    };
    expect(await keyOf('node_modules/owner/node_modules/color')).toBe(await keyOf('node_modules/color'));
  });

  test(
    'a content dependency changes the full and indexed keys when its loaded plugin callback changes',
    SLOW,
    async () => {
      const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
      const dependency = join(root, 'node_modules', 'local-plugin');
      const plugin = join(dependency, 'app.plugin.js');
      write(
        join(dependency, 'package.json'),
        JSON.stringify({ name: 'local-plugin', version: '1.0.0', main: 'app.plugin.js' }),
      );
      write(join(dependency, 'ios', 'Module.m'), '// unchanged native file\n');
      write(plugin, 'module.exports = () => "first";\n');
      write(join(root, 'node_modules', '.package-lock.json'), '{}');
      const config = join(
        root,
        'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js',
      );
      write(
        config,
        `const plugin = require(${JSON.stringify(plugin)}); exports.loadConfig = ({ projectRoot }) => ({ root: projectRoot, platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: { 'local-plugin': { root: ${JSON.stringify(dependency)}, callback: plugin, platforms: { ios: {} } } } });`,
      );
      const compute = (index: 'use' | 'skip') =>
        fingerprint(root, { platform: 'ios' }, { env: baseEnv(), embedMode: 'development', index });
      await settleBareIndex();
      const before = await compute('skip');
      const indexed = await compute('use');
      const warm = await compute('use');
      if (isUncertain(before) || isUncertain(indexed) || isUncertain(warm))
        throw new Error('The fixture did not produce a fingerprint.');
      expect(indexed.hash).toBe(before.hash);
      expect(warm).toMatchObject({ hash: before.hash, from: 'index' });
      write(plugin, 'module.exports = () => "changed";\n');
      const after = await compute('skip');
      const indexedAfter = await compute('use');
      if (isUncertain(after) || isUncertain(indexedAfter)) throw new Error('The plugin edit produced no fingerprint.');
      expect(after.hash).not.toBe(before.hash);
      expect(indexedAfter.hash).toBe(after.hash);
    },
  );
  test.each(['--patch-dir "vendor patches"', "--patch-dir='vendor patches'"])(
    'full and indexed keys follow a quoted patch-package directory: %s',
    SLOW,
    async (flag) => {
      const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
      write(
        join(root, 'package.json'),
        JSON.stringify({ name: 'bare', version: '1.0.0', scripts: { postinstall: `patch-package ${flag}` } }),
      );
      const patch = join(root, 'vendor patches', 'nested', 'fixture.patch');
      write(patch, 'first patch');
      write(join(root, 'node_modules', '.package-lock.json'), '{}');
      const compute = (index: 'use' | 'skip') =>
        fingerprint(root, { platform: 'ios' }, { env: baseEnv(), embedMode: 'development', index });
      await settleBareIndex();
      const before = await compute('skip');
      const indexedBefore = await compute('use');
      const warm = await compute('use');
      if (isUncertain(before) || isUncertain(indexedBefore) || isUncertain(warm))
        throw new Error('The fixture did not produce a fingerprint.');
      expect(indexedBefore.hash).toBe(before.hash);
      expect(warm).toMatchObject({ hash: before.hash, from: 'index' });
      write(patch, 'changed patch');
      const after = await compute('skip');
      const indexedAfter = await compute('use');
      if (isUncertain(after) || isUncertain(indexedAfter)) throw new Error('The patch edit produced no fingerprint.');
      expect(after.hash).not.toBe(before.hash);
      expect(indexedAfter.hash).toBe(after.hash);
    },
  );

  test.each(['cd vendor && patch-package'])(
    'an unsupported patch-package invocation is uncertain: %s',
    SLOW,
    async (script) => {
      const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
      write(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'bare',
          version: '1.0.0',
          scripts: { postinstall: script },
        }),
      );
      const result = await fingerprint(root, { platform: 'ios' }, { env: baseEnv(), embedMode: 'development' });
      expect(isUncertain(result) && result.uncertain).toContain('patch-package');
    },
  );

  test('autolinking keys agree with linked node_modules and a missing generated CMake file', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    const dependency = join(root, 'node_modules', 'local-module');
    const source = join(dependency, 'android');
    const cmake = join(source, 'build', 'generated', 'source', 'codegen', 'jni', 'CMakeLists.txt');
    write(join(dependency, 'package.json'), JSON.stringify({ name: 'local-module', version: '1.0.0' }));
    write(join(source, 'build.gradle'), '');
    write(
      join(root, 'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js'),
      `exports.loadConfig = ({ projectRoot }) => ({ root: projectRoot, platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: { 'local-module': { root: ${JSON.stringify(dependency)}, platforms: { android: { sourceDir: ${JSON.stringify(source)}, cmakeListsPath: ${JSON.stringify(cmake)} } } } } });`,
    );
    const linked = realpathSync(mkdtempSync(join(dirname(root), 'stim-fp-linked-')));
    temps.push(linked);
    for (const file of ['package.json', 'package-lock.json', 'ios/App/AppDelegate.swift'])
      write(join(linked, file), readFileSync(join(root, file), 'utf8'));
    symlinkSync(join(root, 'node_modules'), join(linked, 'node_modules'), 'junction');
    const hashes = [];
    for (const app of [root, linked]) {
      const result = await fingerprint(
        app,
        { platform: 'ios' },
        { env: baseEnv(), embedMode: 'development', index: 'skip' },
      );
      if (isUncertain(result)) throw new Error(result.uncertain);
      const row = result.inputs.find((input) => input.name === 'autolinking:rn');
      if (!row) throw new Error('The fixture did not produce an autolinking:rn input.');
      hashes.push(row.hash);
    }
    expect(hashes[1]).toBe(hashes[0]);
  });

  test('full and indexed keys follow autolinked native source and CMake paths', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    const dependency = join(root, 'local-module');
    const source = join(dependency, 'platforms', 'android');
    const cmake = join(dependency, 'native', 'CMakeLists.txt');
    const sibling = join(dependency, 'native', 'implementation.cpp');
    const cxx = join(dependency, 'cxx', 'CMakeLists.txt');
    const cxxSibling = join(dependency, 'cxx', 'implementation.cpp');
    const generated = join(root, 'generated-module');
    const generatedSource = join(generated, 'android', 'build', 'generated');
    write(join(dependency, 'package.json'), JSON.stringify({ name: 'local-module', version: '1.0.0' }));
    write(join(dependency, 'ios', 'Module.m'), '// ios\n');
    write(join(source, 'native.cpp'), '// first\n');
    write(cmake, '# first\n');
    write(sibling, '// first\n');
    write(cxx, '# first\n');
    write(cxxSibling, '// first\n');
    write(join(generated, 'package.json'), JSON.stringify({ name: 'generated-module', version: '1.0.0' }));
    write(join(generated, 'android', 'build.gradle'), '');
    write(join(generatedSource, 'CMakeLists.txt'), '# generated first\n');
    write(join(root, 'node_modules', '.package-lock.json'), '{}');
    const config = join(
      root,
      'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js',
    );
    write(
      config,
      `exports.loadConfig = ({ projectRoot }) => ({ root: projectRoot, platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: { 'local-module': { root: ${JSON.stringify(dependency)}, platforms: { android: { sourceDir: ${JSON.stringify(source)}, cmakeListsPath: ${JSON.stringify(cmake)}, cxxModuleCMakeListsPath: ${JSON.stringify(cxx)} } } }, 'generated-module': { root: ${JSON.stringify(generated)}, platforms: { android: { sourceDir: ${JSON.stringify(generatedSource)} } } } } });`,
    );
    const compute = (index: 'use' | 'skip') =>
      fingerprint(root, { platform: 'ios' }, { env: baseEnv(), embedMode: 'development', index });
    await settleBareIndex();
    const before = await compute('skip');
    const indexedBefore = await compute('use');
    const warm = await compute('use');
    if (isUncertain(before) || isUncertain(indexedBefore) || isUncertain(warm))
      throw new Error('The fixture did not produce a fingerprint.');
    expect(indexedBefore.hash).toBe(before.hash);
    expect(warm).toMatchObject({ hash: before.hash, from: 'index' });
    write(join(generatedSource, 'CMakeLists.txt'), '# generated changed\n');
    const afterGenerated = await compute('skip');
    const indexedGenerated = await compute('use');
    if (isUncertain(afterGenerated) || isUncertain(indexedGenerated))
      throw new Error('The generated edit produced no fingerprint.');
    expect(afterGenerated.inputs).toEqual(before.inputs);
    expect(afterGenerated.hash).toBe(before.hash);
    expect(indexedGenerated.hash).toBe(before.hash);
    write(join(source, 'native.cpp'), '// changed\n');
    const afterSource = await compute('skip');
    const indexedSource = await compute('use');
    if (isUncertain(afterSource) || isUncertain(indexedSource))
      throw new Error('The source edit produced no fingerprint.');
    expect(afterSource.hash).not.toBe(before.hash);
    expect(indexedSource.hash).toBe(afterSource.hash);
    write(cmake, '# changed\n');
    const afterCmake = await compute('skip');
    const indexedCmake = await compute('use');
    if (isUncertain(afterCmake) || isUncertain(indexedCmake))
      throw new Error('The CMake edit produced no fingerprint.');
    expect(afterCmake.hash).not.toBe(afterSource.hash);
    expect(indexedCmake.hash).toBe(afterCmake.hash);
    write(sibling, '// changed\n');
    const afterSibling = await compute('skip');
    const indexedSibling = await compute('use');
    if (isUncertain(afterSibling) || isUncertain(indexedSibling))
      throw new Error('The CMake sibling produced no fingerprint.');
    expect(afterSibling.hash).not.toBe(afterCmake.hash);
    expect(indexedSibling.hash).toBe(afterSibling.hash);
    write(cxxSibling, '// changed\n');
    const afterCxx = await compute('skip');
    const indexedCxx = await compute('use');
    if (isUncertain(afterCxx) || isUncertain(indexedCxx))
      throw new Error('The C++ module sibling produced no fingerprint.');
    expect(afterCxx.hash).not.toBe(afterSibling.hash);
    expect(indexedCxx.hash).toBe(afterCxx.hash);
  });

  test('keys the config the community CLI resolves from the app', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    const result = await key(root, baseEnv());
    expect(result.native).toBe('tracked');
    expect(result.inputs.map((input) => input.name)).toEqual(
      expect.arrayContaining(['autolinking:rn', 'ios/App/AppDelegate.swift']),
    );
  });

  test('passes the project root positionally to the cli-config 13 loader of React Native 0.74', SLOW, async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } }, '13.6.9');
    const result = await key(root, baseEnv());
    expect(result.inputs.map((input) => input.name)).toContain('autolinking:rn');
  });

  test('seeds bundled iOS and Android platforms in a single cli-config 21 loadConfigAsync call', SLOW, async () => {
    const root = bareApp({}, {}, '21.0.0');
    const cli = join(root, 'node_modules', '@react-native-community', 'cli');
    for (const [name, sourceDir] of [
      ['ios', 'ios'],
      ['android', 'android'],
    ] as const) {
      const pkg = join(cli, 'node_modules', '@react-native-community', `cli-platform-${name}`);
      write(
        join(pkg, 'package.json'),
        JSON.stringify({ name: `@react-native-community/cli-platform-${name}`, version: '21.0.0', main: 'index.js' }),
      );
      write(
        join(pkg, 'index.js'),
        `exports.projectConfig = (projectRoot) => ({ sourceDir: ${JSON.stringify(sourceDir)}, root: projectRoot });\nexports.dependencyConfig = () => null;\n`,
      );
    }
    write(
      join(cli, 'node_modules', '@react-native-community', 'cli-config', 'index.js'),
      [
        'let calls = 0;',
        'exports.loadConfigAsync = async ({ projectRoot, platforms }) => {',
        '  calls += 1;',
        "  if (calls > 1 || !platforms) throw new Error('expected a single seeded loadConfigAsync call');",
        "  for (const name of ['ios', 'android']) {",
        "    if (typeof platforms[name]?.projectConfig !== 'function' || typeof platforms[name]?.dependencyConfig !== 'function')",
        '      throw new Error(`missing bundled platform ${name}`);',
        '  }',
        '  const project = {};',
        '  for (const [name, platform] of Object.entries(platforms)) {',
        '    Object.defineProperty(project, name, { enumerable: true, get: () => platform.projectConfig(projectRoot) });',
        '  }',
        '  return { root: projectRoot, platforms, project, dependencies: {} };',
        '};',
        '',
      ].join('\n'),
    );
    const result = await key(root, baseEnv());
    expect(result.native).toBe('tracked');
    expect(result.inputs.map((input) => input.name)).toEqual(
      expect.arrayContaining(['autolinking:rn', 'ios/App/AppDelegate.swift']),
    );
  });

  test('keeps a single loadConfigAsync call without seeding when platforms are already resolved', SLOW, async () => {
    const root = bareApp({}, {}, '20.0.0');
    write(
      join(root, 'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js'),
      [
        'let calls = 0;',
        'exports.loadConfigAsync = async ({ projectRoot, platforms }) => {',
        '  calls += 1;',
        "  if (calls > 1 || platforms !== undefined) throw new Error('unexpected reload or platform seed');",
        "  return { root: projectRoot, platforms: { ios: {} }, project: { ios: { sourceDir: 'ios' } }, dependencies: {} };",
        '};',
        '',
      ].join('\n'),
    );
    const result = await key(root, baseEnv());
    expect(result.inputs.map((input) => input.name)).toContain('autolinking:rn');
  });

  test('refuses cli-config 21 evaluation when bundled platform packages are absent', SLOW, async () => {
    const root = bareApp({}, {}, '21.0.0');
    write(
      join(root, 'node_modules/@react-native-community/cli/node_modules/@react-native-community/cli-config/index.js'),
      'exports.loadConfigAsync = async ({ projectRoot, platforms }) => ({ root: projectRoot, platforms: platforms ?? {}, project: {}, dependencies: {} });\n',
    );
    const result = await refusal(root);
    expect(result.evaluator).toBe('rnConfig');
    expect(result.stderrTail?.join('\n')).toMatch(/Cannot find module.*@react-native-community\/cli-platform-ios/);
  });

  test('surfaces a missing dependency thrown inside an installed bundled platform package', SLOW, async () => {
    const root = bareApp({}, {}, '21.0.0');
    const cli = join(root, 'node_modules', '@react-native-community', 'cli');
    const pkg = join(cli, 'node_modules', '@react-native-community', 'cli-platform-ios');
    write(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@react-native-community/cli-platform-ios', version: '21.0.0', main: 'index.js' }),
    );
    write(join(pkg, 'index.js'), "require('missing-internal-platform-dep');\n");
    write(
      join(cli, 'node_modules', '@react-native-community', 'cli-config', 'index.js'),
      'exports.loadConfigAsync = async ({ projectRoot, platforms }) => ({ root: projectRoot, platforms: platforms ?? {}, project: {}, dependencies: {} });\n',
    );
    const result = await refusal(root);
    expect(result.evaluator).toBe('rnConfig');
    expect(result.stderrTail?.join('\n')).toMatch(/missing-internal-platform-dep/);
  });

  test('refuses a config without the platform, which a wrong cwd silently produces', SLOW, async () => {
    const root = bareApp({}, {});
    const result = await refusal(root);
    expect(result.evaluator).toBe('rnConfig');
    expect(result.stderrTail?.join('\n')).toMatch(/no ios platform/);
  });

  test('reports an evaluator timeout with a wrapper exit status without exposing subprocess details', async () => {
    const root = bareApp({ ios: {} }, { ios: { sourceDir: 'ios' } });
    const executor = getExecutor();
    setExecutor({
      ...executor,
      runFileAsync: async (file, args, options) => {
        if (basename(args[2] ?? '') === 'fp-eval.cjs' && args[3] === 'rn')
          throw Object.assign(new Error(`executor timed out: ${file} ${args.join(' ')}`), {
            code: 'ETIMEDOUT',
            status: 1,
            stdout: 'partial private stdout',
            stderr: 'partial private stderr',
          });
        return executor.runFileAsync(file, args, options);
      },
    });

    const result = await fingerprint(
      root,
      { platform: 'ios' },
      { env: baseEnv(), embedMode: 'development', index: 'skip' },
    );

    expect(result).toEqual({
      uncertain: 'rnConfig (React Native autolinking config) timed out',
      evaluator: 'rnConfig',
      remedy: 'npx react-native config',
    });
  });
});

test(
  'an app config error prints short values, and masks secret-looking names and long values from the env and .env on every stderr line',
  SLOW,
  async () => {
    const root = expoApp({
      '.env': 'DOTENV_API_KEY=dot5\nDOTENV_PLAIN=dotenv-plain-value\nDOTENV_SHORT=ok\n',
      'app.config.js': [
        'const e = process.env;',
        "console.error('logged ' + e.DOTENV_PLAIN);",
        "throw new Error(['FUZZ_REQUIRED_KEY is not set', e.SHORT_FLAG, e.MY_API_TOKEN, e.SIGNING_KEY, e.LONG_VALUE, e.DOTENV_API_KEY, e.DOTENV_PLAIN, e.DOTENV_SHORT].join(' | '));",
      ].join('\n'),
    });
    const result = await refusal(
      root,
      baseEnv({
        SHORT_FLAG: '1',
        MY_API_TOKEN: 'abc12',
        SIGNING_KEY: 'k3y',
        LONG_VALUE: 'long-abc12-value',
        OTP_DIGITS: '6',
      }),
    );
    const tail = result.stderrTail?.join('\n');
    expect(tail).toContain('logged ***');
    expect(tail).toContain('FUZZ_REQUIRED_KEY is not set | 1 | *** | *** | *** | *** | *** | ok');
  },
);

test(
  'cache.ignoreEnv and cache.fingerprintEnv keep enumerated ambient host vars out of the key and unblock offload',
  SLOW,
  async () => {
    const root = expoApp({
      'app.config.js': [
        'const copy = { ...process.env };',
        "module.exports = { name: 'demo', slug: 'demo', extra: { variant: copy.APP_VARIANT ?? 'default' } };",
      ].join('\n'),
    });
    getExecutor().runFile('git', ['init', '--quiet', root], { timeoutMs: 20_000 });
    const env = baseEnv({
      APP_VARIANT: 'development',
      TOOL_CLI_PATH: '/outside/bin/tool',
      TOOL_SESSION_ID: 'session-1',
    });
    const unconfigured = await fingerprint(root, { platform: 'ios' }, { env, embedMode: 'development', index: 'skip' });
    if (isUncertain(unconfigured)) throw new Error(unconfigured.uncertain);
    expect(unconfigured.portable).toBe(false);
    expect(unconfigured.outsideEnv).toContain('TOOL_CLI_PATH');
    expect(unconfigured.envEnumerators).toContain('app.config.js');
    const offloadRefusal = fingerprintOffloadInputs(root, { platform: 'ios' }, unconfigured, env);
    expect(offloadRefusal).toMatchObject({
      uncertain: expect.stringMatching(/TOOL_CLI_PATH.*app\.config\.js/),
      remedy: expect.stringContaining('cache.ignoreEnv'),
    });

    const ignoredTarget = { platform: 'ios' as const, ignoreEnv: ['TOOL_*'] };
    const ignored = await fingerprint(root, ignoredTarget, { env, embedMode: 'development', index: 'skip' });
    const ignoredMoved = await fingerprint(root, ignoredTarget, {
      env: baseEnv({
        APP_VARIANT: 'development',
        TOOL_CLI_PATH: '/other/outside/tool',
        TOOL_SESSION_ID: 'session-2',
      }),
      embedMode: 'development',
      index: 'skip',
    });
    if (isUncertain(ignored) || isUncertain(ignoredMoved)) throw new Error('expected fingerprint');
    expect(ignored.portable).toBe(true);
    expect(ignored.hash).toBe(ignoredMoved.hash);
    const offloadIgnored = fingerprintOffloadInputs(root, ignoredTarget, ignored, env);
    if (isUncertain(offloadIgnored)) throw new Error(offloadIgnored.uncertain);
    expect(offloadIgnored.env.set.TOOL_CLI_PATH).toBeUndefined();
    expect(offloadIgnored.env.set.TOOL_SESSION_ID).toBeUndefined();

    const allowedTarget = { platform: 'ios' as const, fingerprintEnv: ['APP_VARIANT'] };
    const allowed = await fingerprint(root, allowedTarget, { env, embedMode: 'development', index: 'skip' });
    const allowedPreview = await fingerprint(root, allowedTarget, {
      env: baseEnv({
        APP_VARIANT: 'preview',
        TOOL_CLI_PATH: '/outside/bin/tool',
        TOOL_SESSION_ID: 'session-3',
      }),
      embedMode: 'development',
      index: 'skip',
    });
    if (isUncertain(allowed) || isUncertain(allowedPreview)) throw new Error('expected fingerprint');
    expect(allowed.portable).toBe(true);
    expect(allowed.hash).not.toBe(allowedPreview.hash);
    const offloadAllowed = fingerprintOffloadInputs(root, allowedTarget, allowed, env);
    if (isUncertain(offloadAllowed)) throw new Error(offloadAllowed.uncertain);
    expect(offloadAllowed.env.set).toEqual({ APP_VARIANT: 'development' });
  },
);
