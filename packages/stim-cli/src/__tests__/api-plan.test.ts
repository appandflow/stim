import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStim, runOp } from '../api.ts';
import { bindCIEngine } from '../stimd/attached.ts';
import { saveConfig } from '../workspace/config.ts';
import { entryDir } from '../cache/build-cache.ts';
import { planCachedBuild } from '../commands/build-plan.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { makeExecutor } from './_factories.ts';
import { testContext } from './_context.ts';
import { writeNativeXcodeProject } from './_native-xcode-project.ts';
import { withAmbientContext } from '@stim-cli/core';
import { runReport } from '../report-runtime.ts';
import * as temporary from '../temporary.ts';

const engine = vi.hoisted((): { runOp: typeof runOp | null } => ({ runOp: null }));
vi.mock('../api/engine-route.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/engine-route.ts')>()),
  engineRunOp: () => Promise.resolve(engine.runOp),
}));

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-api-plan-')));
  vi.stubEnv('STIM_HOME', join(scratch, 'caller-home'));
});
afterEach(() => {
  engine.runOp = null;
  resetExecutor();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

test.each(['windows', 'linux'] as const)(
  '%s previews retain placement without sending the configured command or launch arguments to Desktop',
  async (platform) => {
    writeFileSync(
      join(scratch, '.stim.json'),
      JSON.stringify({
        [platform]: {
          product: 'Notes',
          executable: platform === 'linux' ? 'out/Notes' : 'out/Notes.exe',
          buildCommand: 'dotnet publish',
          remote: 'worker',
          arguments: ['--example'],
        },
      }),
    );
    const plan = await createStim({ projectRoot: scratch }).plan({ platform });
    expect(plan).toMatchObject({
      platform,
      product: 'Notes',
      remote: 'worker',
      configuration: 'Debug',
      cacheSkipped: true,
    });
    expect(plan).not.toHaveProperty('arguments');
    expect(plan).not.toHaveProperty('buildCommand');
  },
);

test('concurrent plan clients isolate cache homes without changing caller context or starting a runtime', async () => {
  const root = join(scratch, 'app');
  mkdirSync(root);
  writeNativeXcodeProject(root);
  const first = { home: join(scratch, 'first'), buildCacheDir: join(scratch, 'first-cache') };
  const second = { home: join(scratch, 'second'), buildCacheDir: join(scratch, 'second-cache') };
  setExecutor(
    makeExecutor({
      runFile: () => {
        throw new Error('Planning cannot run a synchronous probe.');
      },
      runFileAsync: async (file) => {
        if (file === 'git') throw new Error('Fixture is not a Git checkout.');
        return 'Fixture toolchain';
      },
      spawn: () => {
        throw new Error('Planning cannot start a runtime or build.');
      },
    }),
  );
  const env = { ...process.env };
  const cwd = process.cwd();
  const exit = process.exitCode;
  const signals = ['SIGINT', 'SIGTERM', 'exit'].map((name) => process.rawListeners(name));
  const log = vi.spyOn(console, 'log');
  const error = vi.spyOn(console, 'error');
  const firstClient = createStim({ projectRoot: root, ...first });
  const secondClient = createStim({ projectRoot: root, ...second });
  const [one, two] = await Promise.all([firstClient.plan({ platform: 'ios' }), secondClient.plan({ platform: 'ios' })]);
  assert(one.cacheKey);
  expect(one).toEqual(two);
  const oldWire = { projectRoot: root, home: first.home, buildCache: first.buildCacheDir };
  await expect(runOp('plan', [{ platform: 'ios' }], oldWire)).resolves.toEqual(one);
  const artifact = join(entryDir('ios', one.cacheKey, first.buildCacheDir), 'Fixture.app');
  mkdirSync(artifact, { recursive: true });
  writeFileSync(join(artifact, 'Fixture'), 'fixture artifact');
  const [hit, miss] = await Promise.all([
    firstClient.plan({ platform: 'ios' }),
    secondClient.plan({ platform: 'ios' }),
  ]);
  expect(hit.cacheHit).toBe('local');
  expect(miss.cacheHit).toBe(false);
  expect([first, second].map(({ home }) => existsSync(join(home, 'created-devices.json')))).toEqual([false, false]);
  expect(log).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  expect(process.env).toEqual(env);
  expect(process.cwd()).toBe(cwd);
  expect(process.exitCode).toBe(exit);
  expect(['SIGINT', 'SIGTERM', 'exit'].map((name) => process.rawListeners(name))).toEqual(signals);
});

test.skipIf(process.platform === 'win32')(
  'built-in SDK plans accept a canonically resolvable path without verified lexical evidence',
  async () => {
    const root = join(scratch, 'app');
    mkdirSync(root);
    writeNativeXcodeProject(root);
    const child = join(scratch, 'other', 'child');
    mkdirSync(child, { recursive: true });
    symlinkSync(child, join(scratch, 'jump'), 'dir');
    const projectRoot = join(scratch, 'jump') + '/../app';
    setExecutor(
      makeExecutor({
        runFileAsync: async (file) => {
          if (file === 'git') throw new Error('Fixture is not a Git checkout.');
          return 'Fixture toolchain';
        },
      }),
    );
    engine.runOp = runOp;
    for (const admission of ['none', 'command'] as const) {
      const client = createStim({ projectRoot, admission });
      expect(client.projectRoot).toBe(root);
      await expect(client.plan({ platform: 'ios' })).resolves.toMatchObject({ platform: 'ios' });
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'run-op v1 requires verified paths only for module-backed iOS operations',
  async () => {
    const owner = join(scratch, 'app');
    const destination = join(scratch, 'external');
    const alias = join(owner, 'ios');
    const plugin = join(scratch, 'plugin');
    const home = join(scratch, 'home');
    const sentinel = join(scratch, 'imported');
    for (const dir of [owner, destination, plugin, home]) mkdirSync(dir);
    symlinkSync(destination, alias, 'dir');
    writeFileSync(join(owner, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
    writeFileSync(join(destination, 'fixture.marker'), '');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: [plugin] }));
    writeFileSync(
      join(plugin, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        stimPlugin: {
          kinds: { project: 2 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: ['fixture.marker'],
            module: 'plugin.mjs',
            targets: { ios: {}, android: { build: { debug: ['fixture', '{output}'], output: 'apk' } } },
          },
        },
      }),
    );
    writeFileSync(
      join(plugin, 'plugin.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, ''); throw new Error('fixture imported');`,
    );

    const env = { ...process.env, PWD: destination, STIM_NO_UPDATE_CHECK: '1' };
    const oldWire = { home, env, projectRoot: destination };
    const ios = { platform: 'ios' } as const;
    const upgrade = expect.stringContaining('Upgrade the stim package in the SDK caller');
    for (const op of ['plan', 'build', 'run']) {
      await expect(runOp(op, [ios], oldWire)).rejects.toMatchObject({
        code: 'STIM_NO_PROJECT',
        remedy: upgrade,
      });
    }
    await expect(runOp('doctor', [ios], oldWire)).resolves.toMatchObject({
      findings: expect.arrayContaining([expect.objectContaining({ fix: upgrade })]),
    });
    await expect(runOp('plan', [{ platform: 'android' }], oldWire)).resolves.toMatchObject({
      platform: 'android',
      missReason: { summary: expect.stringContaining('fixture') },
    });
    await expect(runOp('plan', [ios], { ...oldWire, lexicalProjectPath: owner })).rejects.toMatchObject({
      code: 'STIM_NO_PROJECT',
      remedy: upgrade,
    });
    expect(existsSync(sentinel)).toBe(false);

    engine.runOp = runOp;
    const routed = { home, env };
    const client = createStim({ ...routed, projectRoot: alias });
    expect(client.projectRoot).toBe(destination);
    const refusal = 'owned by a React Native or Expo project';
    await expect(client.plan(ios)).rejects.toThrow(refusal);
    await expect(client.build(ios)).rejects.toThrow(refusal);
    await expect(client.run(ios)).rejects.toThrow(refusal);
    await expect(client.doctor(ios)).resolves.toMatchObject({
      project: destination,
      findings: expect.arrayContaining([expect.objectContaining({ detail: expect.stringContaining(refusal) })]),
    });
    expect(existsSync(sentinel)).toBe(false);

    mkdirSync(join(destination, 'child'));
    symlinkSync(join(destination, 'child'), join(owner, 'jump'), 'dir');
    symlinkSync(destination, join(owner, 'external'), 'dir');
    const ambiguous = join(owner, 'jump') + '/../external';
    for (const admission of ['none', 'command'] as const) {
      const unverified = createStim({ ...routed, projectRoot: ambiguous, admission });
      expect(unverified.projectRoot).toBe(destination);
      await expect(unverified.plan(ios)).rejects.toMatchObject({ code: 'STIM_NO_PROJECT', remedy: upgrade });
    }
    expect(existsSync(sentinel)).toBe(false);

    const direct = createStim({ ...routed, projectRoot: destination });
    await expect(direct.plan(ios)).rejects.toThrow('fixture imported');
    expect(existsSync(sentinel)).toBe(true);

    rmSync(sentinel);
    const binding = await bindCIEngine({ STIM_HOME: home });
    try {
      const boundAlias = binding.client({ ...oldWire, lexicalProjectPath: alias });
      expect(boundAlias.projectRoot).toBe(destination);
      await expect(boundAlias.plan(ios)).rejects.toMatchObject({
        code: 'STIM_NO_PROJECT',
        message: expect.stringContaining(refusal),
      });
      const boundUnverified = binding.client({ ...oldWire, lexicalProjectPath: ambiguous });
      expect(boundUnverified.projectRoot).toBe(destination);
      await expect(boundUnverified.plan(ios)).rejects.toMatchObject({ code: 'STIM_NO_PROJECT', remedy: upgrade });
      expect(existsSync(sentinel)).toBe(false);

      const boundDirect = binding.client({ ...routed, projectRoot: destination });
      expect(boundDirect.projectRoot).toBe(destination);
      await expect(boundDirect.plan(ios)).rejects.toMatchObject({
        message: expect.stringContaining('fixture imported'),
      });
      expect(existsSync(sentinel)).toBe(true);
    } finally {
      binding.release();
    }
  },
);

test.each([
  { setting: 'remote-only', env: undefined, preference: 'remote-only' },
  { setting: 'remote-only', env: 'local', preference: 'local' },
] as const)(
  'API plans resolve build preference from settings and environment (%j)',
  async ({ setting, env, preference }) => {
    const root = join(scratch, 'app');
    mkdirSync(root);
    writeNativeXcodeProject(root);
    const home = join(scratch, 'home');
    await withAmbientContext(testContext({ home }), async () => {
      saveConfig({ version: 2, projects: {}, repos: {}, remote: { build: setting } });
    });
    setExecutor(
      makeExecutor({
        runFileAsync: async (file) => {
          if (file === 'git') throw new Error('Fixture is not a Git checkout.');
          return 'Fixture toolchain';
        },
        spawn: () => {
          throw new Error('Planning cannot start a runtime or build.');
        },
      }),
    );
    const plan = await createStim({ projectRoot: root, home, env: { ...process.env, STIM_REMOTE_BUILD: env } }).plan({
      platform: 'ios',
    });
    expect(plan).toMatchObject({ placement: 'this machine', buildPlacement: { preference } });
  },
);

test.skipIf(process.platform !== 'darwin')(
  'a macOS plan validates the configured app without building or launching',
  async () => {
    const root = join(scratch, 'swift-app');
    mkdirSync(root);
    writeFileSync(join(root, 'Package.swift'), '// swift-tools-version: 6.0\n');
    writeFileSync(
      join(root, 'Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.fixture.app</string><key>CFBundleExecutable</key><string>Example</string></dict></plist>',
    );
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ macos: { product: 'Example', infoPlist: 'Info.plist' } }));
    setExecutor(
      makeExecutor({
        runFile: () => {
          throw new Error('Planning cannot run a synchronous probe.');
        },
        runFileAsync: async (file) => {
          expect(file).toBe('plutil');
          return JSON.stringify({ CFBundleIdentifier: 'dev.fixture.app', CFBundleExecutable: 'Example' });
        },
        spawn: () => {
          throw new Error('Planning cannot compile or launch.');
        },
      }),
    );
    const home = join(scratch, 'swift-home');
    expect(
      await createStim({ projectRoot: root, home, env: { ...process.env, STIM_REMOTE_BUILD: 'local' } }).plan({
        platform: 'macos',
      }),
    ).toMatchObject({
      platform: 'macos',
      product: 'Example',
      buildMachine: 'local',
      fingerprint: null,
      cacheHit: false,
      expectedMs: null,
    });
    expect(existsSync(join(root, '.build'))).toBe(false);
    expect(existsSync(join(home, 'created-devices.json'))).toBe(false);
  },
);

test.each(['caller', 'timeout'] as const)(
  'a %s cancellation drains a provider before removing its download directory',
  async (mode) => {
    vi.stubEnv('STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS', '60000');
    const root = join(scratch, 'app');
    mkdirSync(root);
    const controller = new AbortController();
    let downloading = '';
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let stopped!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled = false;
    const lookup = planCachedBuild(
      {
        root,
        platform: 'ios',
        slot: 'default',
        projectKey: root,
        isExpo: false,
        fingerprint: 'identity',
        sources: [],
        cacheKey: 'pending-provider',
        cachePolicy: { read: true, remote: true },
        expoRemote: null,
        providerConfig: { provider: 'fixture', options: {}, baseDir: root },
      },
      {
        ...DEFAULT_DEPS,
        operation: testContext({
          home: join(scratch, 'home'),
          projectRoot: root,
          signal: controller.signal,
          env: { ...process.env, STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS: '20' },
        }),
        note: () => {},
        planPrebuild: () => 'none',
        loadCacheProvider: async () => ({
          name: 'fixture',
          provider: {
            builds: {
              store: async () => null,
              resolve: async ({ destinationDir, signal }) => {
                downloading = destinationDir;
                signal.addEventListener('abort', stopped, { once: true });
                entered();
                await gate;
                writeFileSync(join(destinationDir, 'cleanup-proof'), 'last write before settling');
                return null;
              },
            },
          },
        }),
      },
    );
    const outcome = lookup
      .then(
        () => ({ ok: true }),
        () => ({ ok: false }),
      )
      .finally(() => {
        settled = true;
      });
    try {
      await ready;
      if (mode === 'caller') controller.abort();
      else await vi.advanceTimersByTimeAsync(20);
      await cancelled;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(existsSync(downloading)).toBe(true);
      release();
      expect(await outcome).toEqual({ ok: mode === 'timeout' });
      expect(existsSync(downloading)).toBe(false);
    } finally {
      release();
      await outcome;
    }
  },
);

test.each([
  { mode: 'api', hasStimProvider: false },
  { mode: 'cli', hasStimProvider: true },
])('the $mode plan ignores custom Expo cache plugins', async ({ mode, hasStimProvider }) => {
  const root = join(scratch, 'expo-app');
  mkdirSync(root);
  const evaluated = join(scratch, 'evaluated');
  const resolved = join(scratch, 'resolved');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { buildCacheProvider: { plugin: './cache.cjs' } } }));
  writeFileSync(
    join(root, 'cache.cjs'),
    `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(evaluated)}, 'loaded');
module.exports = {
  resolveBuildCache: async () => {
    fs.writeFileSync(${JSON.stringify(resolved)}, 'resolved');
    return null;
  },
  uploadBuildCache: async () => null,
};
`,
  );
  const context = testContext({ home: join(scratch, 'home'), projectRoot: root });
  const notes: string[] = [];
  const read = (operation = context) =>
    planCachedBuild(
      {
        root,
        platform: 'ios',
        slot: 'default',
        projectKey: root,
        isExpo: true,
        fingerprint: 'identity',
        sources: [],
        cacheKey: 'custom-expo',
        cachePolicy: { read: true, remote: false },
        providerConfig: hasStimProvider ? { provider: 'fixture', options: {}, baseDir: root } : null,
        expoRemote: { runOptions: null },
      },
      { ...DEFAULT_DEPS, operation, note: (line) => notes.push(line), planPrebuild: () => 'none' },
    );
  const plan =
    mode === 'api'
      ? await runReport(context, (operation) => withAmbientContext(operation, () => read(operation)))
      : await withAmbientContext(context, () => read());
  expect(notes.join('\n').includes('Custom Expo buildCacheProvider')).toBe(!hasStimProvider);
  expect(plan.cacheHit).toBe(false);
  expect(existsSync(evaluated)).toBe(false);
  expect(existsSync(resolved)).toBe(false);
});

test('a provider that ignores cancellation refuses bounded cleanup and retains its download directory', async () => {
  vi.useFakeTimers();
  const root = join(scratch, 'app');
  mkdirSync(root);
  let downloading = '';
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const pending = new Promise<null>((resolve) => {
    release = () => resolve(null);
  });
  const lookup = planCachedBuild(
    {
      root,
      platform: 'ios',
      slot: 'default',
      projectKey: root,
      isExpo: false,
      fingerprint: 'identity',
      sources: [],
      cacheKey: 'uncooperative-provider',
      cachePolicy: { read: true, remote: true },
      expoRemote: null,
      providerConfig: { provider: 'fixture', options: {}, baseDir: root },
    },
    {
      ...DEFAULT_DEPS,
      operation: testContext({ env: { ...process.env, STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS: '5' } }),
      note: () => {},
      planPrebuild: () => 'none',
      loadCacheProvider: async () => ({
        name: 'fixture',
        provider: {
          builds: {
            store: async () => null,
            resolve: ({ destinationDir }) => {
              downloading = destinationDir;
              entered();
              return pending;
            },
          },
        },
      }),
    },
  );
  const failure = lookup.catch((error: unknown) => error);
  try {
    await ready;
    await vi.advanceTimersByTimeAsync(35_005);
    expect(await failure).toMatchObject({ code: 'STIM_CLAIM_UNAVAILABLE', reportCleanup: true });
    expect(existsSync(downloading)).toBe(true);
  } finally {
    release();
    await failure;
    if (downloading) rmSync(downloading, { recursive: true, force: true });
    vi.clearAllTimers();
  }
});

test.each([
  'early cancellation',
  'late drain',
  'removal failure',
  'removal stalls',
  'provider cleanup failure',
] as const)('a cleanup refusal survives cancellation with %s', async (mode) => {
  vi.useFakeTimers();
  const root = join(scratch, 'app');
  mkdirSync(root);
  writeNativeXcodeProject(root);
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { provider: './cache.cjs' } }));
  writeFileSync(join(root, 'cache.cjs'), 'exports.apiVersion = 1;');
  setExecutor(
    makeExecutor({
      runFileAsync: async (file) => {
        if (file === 'git') throw new Error('Fixture is not a Git checkout.');
        return 'Fixture toolchain';
      },
    }),
  );
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const pending = new Promise<null>((resolve) => {
    release = () => resolve(null);
  });
  let downloading = '';
  vi.spyOn(DEFAULT_DEPS, 'loadCacheProvider').mockResolvedValue({
    name: 'fixture',
    provider: {
      builds: {
        store: async () => null,
        resolve: ({ destinationDir }) => {
          downloading = destinationDir;
          entered();
          if (mode === 'provider cleanup failure')
            throw Object.assign(
              new Error(`Provider cleanup failed. Retained ${destinationDir}.`, {
                cause: Object.assign(new Error('Fixture permissions changed.'), { code: 'EACCES' }),
              }),
              {
                code: 'STIM_CLAIM_UNAVAILABLE',
                reportCleanup: true,
                remedy: 'Inspect and remove the retained directory.',
              },
            );
          return pending;
        },
      },
    },
  });
  const controller = new AbortController();
  const plan = createStim({
    projectRoot: root,
    home: join(scratch, 'home'),
    env: { ...process.env, STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS: '30000' },
  }).plan({ platform: 'ios', signal: controller.signal });
  const failure = plan.catch((error: unknown) => error);
  let releaseCleanup = () => {};
  let cleanupDone = Promise.resolve();
  try {
    await ready;
    if (mode === 'late drain') await vi.advanceTimersByTimeAsync(70_000);
    else if (mode === 'early cancellation') {
      controller.abort();
      await vi.advanceTimersByTimeAsync(35_000);
    } else if (mode === 'removal stalls') {
      const cleanupGate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      const remove = temporary.removeTemporaryEntryAsync;
      vi.spyOn(temporary, 'removeTemporaryEntryAsync').mockImplementation((path) => {
        cleanupDone = cleanupGate.then(() => remove(path));
        return cleanupDone;
      });
      controller.abort();
      release();
      await vi.advanceTimersByTimeAsync(35_000);
    } else if (mode === 'removal failure') {
      vi.spyOn(temporary, 'removeTemporaryEntryAsync').mockRejectedValue(
        Object.assign(new Error('Fixture permissions changed.'), { code: 'EACCES' }),
      );
      controller.abort();
    }
    release();
    const error = await failure;
    const cleanupCause = expect.any(Error);
    expect(error).toMatchObject({
      code: 'STIM_CLAIM_UNAVAILABLE',
      message: expect.stringContaining(`Retained ${downloading}`),
      remedy: expect.stringMatching(/\S/),
      cause:
        mode === 'removal failure' || mode === 'provider cleanup failure'
          ? { cause: { code: 'EACCES' } }
          : cleanupCause,
    });
    expect(existsSync(downloading)).toBe(true);
  } finally {
    release();
    releaseCleanup();
    await failure;
    await cleanupDone;
    if (downloading) rmSync(downloading, { recursive: true, force: true });
    vi.clearAllTimers();
  }
});
