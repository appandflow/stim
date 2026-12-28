import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as providers from '@stim-cli/cache';
import { swiftpmArtifactCache } from '../macos/artifact-cache.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { resolveMacosConfiguration } from '../integrations/macos-project.ts';
import { workspaceOutputDir } from '../workspace/paths.ts';
import { swiftpmMacosProject } from '../integrations/swiftpm-macos.ts';
import { makeExecutor } from './_factories.ts';
import { testContext } from './_context.ts';
import { runReport } from '../report-runtime.ts';
import { packMacosArtifact } from '../macos/artifact-file.ts';
import { registeredCaches } from '../cache/cache-manifest.ts';

let root: string;
const settings = { macos: { artifactInputs: { complete: true } } };
const recipe = { product: 'App', bundleId: 'dev.proof', validateFetched: async () => {} };
const build = { product: 'App', infoPlist: 'Info.plist', resources: {}, assetCatalog: null };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-macos-provider-'));
  process.env.STIM_HOME = join(root, 'home');
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { provider: './provider.mjs' } }));
  writeFileSync(join(root, 'Package.swift'), 'pinned package');
  writeFileSync(join(root, 'Info.plist'), 'original plist');
  setExecutor(
    makeExecutor({
      runFile: (file, args) => {
        if (file === 'git') {
          if (args?.includes('-oi')) return '';
          if (args?.includes('ls-files')) return 'Package.swift\0Info.plist\0.stim.json\0';
          return args?.includes('--git-common-dir') ? join(root, '.git') : root;
        }
        if (file === 'swift') return 'Swift 6.4';
        if (file === 'xcodebuild') return 'Xcode 27';
        if (file === 'xcrun') {
          if (args?.[0] === 'lipo') return process.arch === 'x64' ? 'x86_64' : process.arch;
          if (args?.[0] === 'vtool') return 'platform MACOS';
          return '27A266';
        }
        if (file === 'plutil' || file === 'codesign') return '';
        throw new Error(`Unexpected command ${file}`);
      },
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  resetExecutor();
  delete process.env.STIM_HOME;
  rmSync(root, { recursive: true, force: true });
});

test('disabling remote artifact caching keeps local reuse and disables peer inventory', () => {
  const cache = swiftpmArtifactCache(
    testContext(),
    root,
    { ...settings, optimizations: { remoteBuildCache: false } },
    recipe,
    build,
  );
  expect(cache).toBeDefined();
  expect(cache?.peer?.()).toBeNull();
});

test('SwiftPM prefix mapping splits completed app keys only when compilation caching maps paths', async () => {
  const executor = getExecutor();
  let swiftHelp = 'USAGE: swift build';
  setExecutor({
    ...executor,
    runFileAsync: async (file, args, options) =>
      file === 'plutil'
        ? JSON.stringify({ CFBundleIdentifier: 'dev.proof', CFBundleExecutable: 'App' })
        : executor.runFileAsync(file, args, options),
    runFileQuietAsync: async (file, args, options) =>
      file === 'swift' && args?.[0] === 'build' && args?.[1] === '--help'
        ? swiftHelp
        : executor.runFileQuietAsync(file, args, options),
  });
  const project = swiftpmMacosProject(root);
  const macos = { ...settings.macos, product: build.product, infoPlist: build.infoPlist };

  const preCacheMapped = (await project.prepare(testContext(), { macos })).cache;
  const preCacheUnmapped = (
    await project.prepare(testContext(), { macos, optimizations: { ios: { prefixMapping: false } } })
  ).cache;
  assert(preCacheMapped && preCacheUnmapped);
  const preCacheKey = (await preCacheMapped.identity()).key;
  expect(preCacheUnmapped.peer?.()).not.toBeNull();
  expect((await preCacheUnmapped.identity()).key).toBe(preCacheKey);

  swiftHelp =
    'USAGE: swift build --enable-build-caching --build-cache-path <path> --enable-build-cache-prefix-mapping --disable-build-cache-prefix-mapping';
  const mapped = (await project.prepare(testContext(), { macos })).cache;
  const unmapped = (await project.prepare(testContext(), { macos, optimizations: { ios: { prefixMapping: false } } }))
    .cache;
  assert(mapped && unmapped);
  expect((await unmapped.identity()).key).not.toBe((await mapped.identity()).key);
  expect((await unmapped.identity()).key).toBe(preCacheKey);
  expect(unmapped.peer?.()).not.toBeNull();

  const disabledCacheUnmapped = (
    await project.prepare(testContext(), {
      macos,
      optimizations: { ios: { compilationCache: false, prefixMapping: false } },
    })
  ).cache;
  assert(disabledCacheUnmapped);
  expect(disabledCacheUnmapped.peer?.()).not.toBeNull();
  expect((await disabledCacheUnmapped.identity()).key).toBe(preCacheKey);
});

test.skipIf(process.platform === 'win32')('an opt-out reuses only unmapped apps', async () => {
  const bundle = join(root, 'Built.app');
  mkdirSync(join(bundle, 'Contents/MacOS'), { recursive: true });
  writeFileSync(join(bundle, 'Contents/Info.plist'), 'built plist');
  writeFileSync(join(bundle, 'Contents/MacOS/App'), 'compiled bytes');
  chmodSync(join(bundle, 'Contents/MacOS/App'), 0o755);
  const signal = new AbortController().signal;
  let archive = join(root, 'mapped.cache');
  await packMacosArtifact(bundle, 'key', archive, signal, true);
  vi.spyOn(providers, 'loadCacheProvider').mockResolvedValue({
    provider: {
      files: {
        async resolve({ destinationDir }) {
          const path = join(destinationDir, 'download.cache');
          copyFileSync(archive, path);
          return path;
        },
        async store() {},
      },
    },
  });
  const cache = swiftpmArtifactCache(testContext(), root, settings, recipe, build);
  const optedOut = swiftpmArtifactCache(
    testContext(),
    root,
    { ...settings, optimizations: { ios: { prefixMapping: false } } },
    recipe,
    build,
  );
  assert(cache && optedOut);
  expect((await cache.restore('key', join(root, 'mapped')))?.tier).toBe('provider');
  expect(await optedOut.has('key')).toBe(false);
  await expect(optedOut.restore('key', join(root, 'rejected'))).rejects.toThrow('SwiftPM prefix mapping');
  archive = join(root, 'unmapped.cache');
  await packMacosArtifact(bundle, 'key', archive, signal);
  expect((await optedOut.restore('key', join(root, 'first')))?.tier).toBe('provider');
  expect(registeredCaches()).toContainEqual(
    expect.objectContaining({ dir: join(root, 'home/build-cache'), prune: 'entries', entriesDepth: 2 }),
  );
  expect((await optedOut.restore('key', join(root, 'second')))?.tier).toBe('local');
});

describe.skipIf(process.platform === 'win32')('local cache ownership', () => {
  test.each(['restore', 'has'] as const)(
    'local validation cleanup refusal preserves the bundle during %s',
    async (operation) => {
      const lookup = vi.fn<providers.FileCacheCapability['resolve']>().mockResolvedValue(null);
      vi.spyOn(providers, 'loadCacheProvider').mockResolvedValue({
        provider: { files: { resolve: lookup, store: async () => {} } },
      });
      const refusal = Object.assign(new Error('Native validation child cleanup is unresolved'), {
        code: 'STIM_CLAIM_UNAVAILABLE',
        reportCleanup: true,
      });
      let refuse = false;
      let retainedBundle = '';
      const cache = swiftpmArtifactCache(
        testContext(),
        root,
        settings,
        {
          ...recipe,
          validateFetched: async (bundle) => {
            if (refuse) {
              retainedBundle = bundle;
              throw refusal;
            }
          },
        },
        build,
      );
      assert(cache);
      const identity = await cache.identity();
      const bundle = join(root, 'Built.app');
      mkdirSync(join(bundle, 'Contents/MacOS'), { recursive: true });
      writeFileSync(join(bundle, 'Contents/Info.plist'), 'built plist');
      writeFileSync(join(bundle, 'Contents/MacOS/App'), 'compiled bytes');
      chmodSync(join(bundle, 'Contents/MacOS/App'), 0o755);
      const staging = join(root, 'store');
      mkdirSync(staging);
      await cache.store(identity.key, bundle, staging);
      refuse = true;
      try {
        await expect(
          operation === 'has' ? cache.has(identity.key) : cache.restore(identity.key, join(root, 'restore')),
        ).rejects.toBe(refusal);
        expect(existsSync(join(retainedBundle, 'Contents/MacOS/App'))).toBe(true);
        expect(lookup).not.toHaveBeenCalled();
      } finally {
        if (operation === 'has' && retainedBundle) rmSync(dirname(retainedBundle), { recursive: true, force: true });
      }
    },
  );
});

test.each(['timeout', 'cancellation'])('a provider that ignores %s refuses within one cleanup budget', async (mode) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.spyOn(providers, 'loadCacheProvider').mockResolvedValue({
    provider: {
      files: {
        resolve: () => {
          started();
          return new Promise<null>(() => {});
        },
        store: async () => {},
      },
    },
  });
  const controller = new AbortController();
  const context = testContext({
    signal: controller.signal,
    env: {
      ...process.env,
      STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS: mode === 'timeout' ? '10' : '60000',
    },
  });
  const destination = join(root, 'retained');
  let lookupSettled = false;
  const result = runReport(
    context,
    async (operation) => {
      const cache = swiftpmArtifactCache(operation, root, settings, recipe, build);
      assert(cache);
      try {
        return await cache.restore('key', destination);
      } finally {
        lookupSettled = true;
      }
    },
    120_000,
  ).catch((error: unknown) => error);
  try {
    await entered;
    if (mode === 'cancellation') controller.abort(new Error('cancelled'));
    else await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await result).toMatchObject({
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
      message: expect.stringContaining(destination),
    });
    expect(existsSync(destination)).toBe(true);
    expect(lookupSettled).toBe(true);
  } finally {
    vi.clearAllTimers();
  }
});

test.skipIf(process.platform === 'win32')(
  'source changes during cache packing prevent local and shared publication',
  async () => {
    const upload = vi.fn<providers.FileCacheCapability['store']>().mockResolvedValue(undefined);
    vi.spyOn(providers, 'loadCacheProvider').mockResolvedValue({
      provider: {
        files: {
          resolve: async () => null,
          store: upload,
        },
      },
    });
    const cache = swiftpmArtifactCache(
      testContext(),
      root,
      settings,
      {
        ...recipe,
        validateFetched: async () => {
          writeFileSync(join(root, 'Info.plist'), 'changed during packing');
        },
      },
      build,
    );
    assert(cache);
    const identity = await cache.identity();
    const bundle = join(root, 'Built.app');
    mkdirSync(join(bundle, 'Contents/MacOS'), { recursive: true });
    writeFileSync(join(bundle, 'Contents/Info.plist'), 'built plist');
    writeFileSync(join(bundle, 'Contents/MacOS/App'), 'compiled bytes');
    chmodSync(join(bundle, 'Contents/MacOS/App'), 0o755);
    const staging = join(root, 'cache-store');
    mkdirSync(staging);
    await expect(cache.store(identity.key, bundle, staging)).rejects.toThrow('inputs changed');
    expect(upload).not.toHaveBeenCalled();
    expect(await cache.restore(identity.key, join(root, 'cache-read'))).toBeNull();
  },
);

test('a provider cannot return a file outside its download directory', async () => {
  const outside = join(root, 'outside');
  writeFileSync(outside, 'untrusted');
  vi.spyOn(providers, 'loadCacheProvider').mockResolvedValue({
    provider: {
      files: {
        resolve: async () => outside,
        store: async () => {},
      },
    },
  });
  const cache = swiftpmArtifactCache(testContext(), root, settings, recipe, build);
  assert(cache);
  const destination = join(root, 'download');
  mkdirSync(destination);
  await expect(cache.restore('key', destination)).rejects.toThrow('outside its download directory');
});

test('Release macOS builds use an isolated cache key, skip debug-only peer cache, and reject unknown configurations', async () => {
  expect(resolveMacosConfiguration(undefined)).toBe('debug');
  expect(resolveMacosConfiguration('Debug')).toBe('debug');
  expect(resolveMacosConfiguration('Release')).toBe('release');
  expect(resolveMacosConfiguration('release')).toBe('release');
  expect(() => resolveMacosConfiguration('Beta')).toThrow('Unsupported macOS configuration');

  const executor = getExecutor();
  setExecutor({
    ...executor,
    runFileAsync: async (file, args, options) => {
      if (file === 'plutil')
        return JSON.stringify({ CFBundleIdentifier: 'com.example.App', CFBundleExecutable: 'App' });
      if (file === 'swift') return 'Apple Swift version 6.2';
      if (file === 'xcrun') return '25A000';
      if (file === 'xcodebuild') return 'Xcode 26.0';
      return executor.runFileAsync(file, args, options);
    },
    runFileQuietAsync: async (file, args, options) =>
      file === 'swift' && args?.[0] === 'build' && args?.[1] === '--help'
        ? ''
        : executor.runFileQuietAsync(file, args, options),
  });
  const project = swiftpmMacosProject(root);
  const macos = { ...settings.macos, product: build.product, infoPlist: build.infoPlist };
  const debugRecipe = await project.prepare(testContext(), { macos }, { configuration: 'debug' });
  expect(debugRecipe.outputPath?.()).toBe(workspaceOutputDir(root));
  const releaseRecipe = await project.prepare(testContext(), { macos }, { configuration: 'release' });
  assert(debugRecipe.cache && releaseRecipe.cache);
  assert(!('unsupported' in debugRecipe.offload) && !('unsupported' in releaseRecipe.offload));

  const debugIdentity = await debugRecipe.cache.identity();
  const releaseIdentity = await releaseRecipe.cache.identity();
  expect(releaseIdentity.hash).not.toBe(debugIdentity.hash);
  expect(releaseIdentity.key).not.toBe(debugIdentity.key);
  expect(debugRecipe.cache.peer?.()).not.toBeNull();
  expect(releaseRecipe.cache.peer?.()).toBeNull();
  expect(debugRecipe.offload.request('com.example.App').configuration).toBeUndefined();
  expect(releaseRecipe.offload.request('com.example.App').configuration).toBe('release');
});
