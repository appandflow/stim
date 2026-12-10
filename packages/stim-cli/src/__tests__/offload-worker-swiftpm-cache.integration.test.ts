import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { register } from '../cache/cache-manifest.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { runOffloadWorker } from '../job/offload/worker.ts';
import { manifestDigest } from '../offload/manifest.ts';

async function buildOnWorker({ corrupt = false, prefixMapping = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stim-worker-swiftpm-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const area = join(root, 'area');
  const ownerHome = join(root, 'home');
  const home = join(area, 'home');
  const blobs = join(root, 'blobs');
  const bin = join(root, 'bin');
  const swiftpmCache = join(root, 'dependencies');
  const cas = join(home, 'compilation-cache.noindex');
  const ownerCas = join(ownerHome, 'compilation-cache.noindex');
  const corruption = 'LLVM ERROR: OnDiskCAS: corrupt internal reference';
  const plist = JSON.stringify({ CFBundleIdentifier: 'dev.example.app', CFBundleExecutable: 'App' });
  const sha256 = createHash('sha256').update(plist).digest('hex');
  const manifest = [{ path: 'Info.plist', kind: 'file' as const, sha256 }];
  const job = {
    job: 'job-id',
    area,
    blobs,
    manifest,
    platform: 'macos',
    macos: { product: 'App', infoPlist: 'Info.plist', bundleId: 'dev.example.app' },
    swiftpmCache,
    project: '',
    expectedFingerprint: manifestDigest(manifest),
    optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping },
  };
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  if (!stdin) throw new Error('Expected process.stdin to have a descriptor.');
  const executor = getExecutor();
  const calls: string[][] = [];
  const lines: string[] = [];
  vi.stubEnv('STIM_HOME', home);
  try {
    await mkdir(join(blobs, sha256.slice(0, 2)), { recursive: true });
    await writeFile(join(blobs, sha256.slice(0, 2), sha256), plist);
    await mkdir(bin);
    await mkdir(ownerCas, { recursive: true });
    await writeFile(join(ownerCas, 'keep'), 'owner cache entry');
    register({ dir: ownerCas, prune: 'atomic' }, join(ownerHome, 'caches.json'));
    await mkdir(cas, { recursive: true });
    if (corrupt) await writeFile(join(cas, 'damaged'), 'worker cache entry');
    await writeFile(join(bin, 'App'), 'compiled executable');
    setExecutor({
      ...executor,
      runFileQuietAsync: async (file, args, options) =>
        file === 'swift'
          ? '--enable-build-caching/--disable-build-caching\n--build-cache-path <path>\n--enable-build-cache-prefix-mapping/--disable-build-cache-prefix-mapping'
          : executor.runFileQuietAsync(file, args, options),
      runFileAsync: async (file, args, options) => {
        if (file === 'plutil') return plist;
        if (file === '/usr/libexec/PlistBuddy' || file === 'codesign') return '';
        return executor.runFileAsync(file, args, options);
      },
      spawn: (file, args = [], options) => {
        if (file !== 'swift') return executor.spawn(file, args, options);
        calls.push([...args]);
        return args.includes('--show-bin-path')
          ? executor.spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', bin], options)
          : executor.spawn(
              process.execPath,
              corrupt
                ? ['-e', 'console.error(process.argv[1]); process.exitCode = 1', corruption]
                : ['-e', "console.log('compiling')"],
              options,
            );
      },
    });
    Object.defineProperty(process, 'stdin', {
      value: Readable.from([Buffer.from(JSON.stringify(job))]),
      configurable: true,
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      await runOffloadWorker('build');
    } finally {
      stdout.mockRestore();
    }
    return {
      calls,
      result: lines.map((line) => JSON.parse(line)).find((line) => line.type === 'result'),
      home,
      cas,
      ownerCas,
      scratch: join(area, 'macos', 'root'),
      swiftpmCache,
    };
  } finally {
    Object.defineProperty(process, 'stdin', stdin);
    resetExecutor();
    vi.unstubAllEnvs();
  }
}

describe.skipIf(process.platform === 'win32')('offloaded SwiftPM compilation', () => {
  test.each([false, true])(
    'uses the checkout CAS and reports prefix mapping=%s in the artifact',
    async (prefixMapping) => {
      const { calls, result, home, cas, scratch, swiftpmCache } = await buildOnWorker({ prefixMapping });
      expect(result).toMatchObject({ ok: true });
      expect(result.artifact.prefixMapped).toBe(prefixMapping);
      expect(calls).toEqual([
        [
          'build',
          '-c',
          'debug',
          '--product',
          'App',
          '--scratch-path',
          scratch,
          '--cache-path',
          swiftpmCache,
          '--enable-build-caching',
          '--build-cache-path',
          cas,
          prefixMapping ? '--enable-build-cache-prefix-mapping' : '--disable-build-cache-prefix-mapping',
        ],
        ['build', '-c', 'debug', '--scratch-path', scratch, '--cache-path', swiftpmCache, '--show-bin-path'],
      ]);
      expect(JSON.parse(await readFile(join(home, 'caches.json'), 'utf8')).caches).toContainEqual(
        expect.objectContaining({ dir: cas, prune: 'atomic' }),
      );
    },
  );

  test('empties only the worker checkout CAS after compiler corruption', async () => {
    const { result, home, cas, ownerCas } = await buildOnWorker({ corrupt: true });
    expect(result).toMatchObject({
      ok: false,
      code: 'STIM_COMPILATION_CACHE_CORRUPT',
      message: expect.stringContaining('Stim emptied it'),
    });
    expect(await readdir(cas)).toEqual([]);
    expect(await readFile(join(ownerCas, 'keep'), 'utf8')).toBe('owner cache entry');
    const log = await readFile(join(home, 'gc', 'gc.ndjson'), 'utf8');
    expect(JSON.parse(log)).toMatchObject({ event: 'maintenance_action', target: cas, via: 'macos build' });
  });
});
