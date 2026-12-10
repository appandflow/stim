import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { runOffloadWorker } from '../job/offload/worker.ts';
import { manifestDigest } from '../offload/manifest.ts';

test.skipIf(process.platform === 'win32')(
  'the SwiftPM worker uses the host CAS and keeps its scratch and dependency paths',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'stim-worker-swiftpm-')));
    const area = join(root, 'area');
    const home = join(root, 'home');
    const blobs = join(root, 'blobs');
    const bin = join(root, 'bin');
    const swiftpmCache = join(root, 'dependencies');
    const cas = join(home, 'compilation-cache.noindex');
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
      swiftpmCompilationCacheHome: home,
      project: '',
      expectedFingerprint: manifestDigest(manifest),
      optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping: false },
    };
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
    if (!stdin) throw new Error('Expected process.stdin to have a descriptor.');
    const executor = getExecutor();
    const calls: string[][] = [];
    const lines: string[] = [];
    vi.stubEnv('STIM_HOME', join(area, 'home'));
    try {
      await mkdir(join(blobs, sha256.slice(0, 2)), { recursive: true });
      await writeFile(join(blobs, sha256.slice(0, 2), sha256), plist);
      await mkdir(bin);
      await mkdir(area);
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
          const output = args.includes('--show-bin-path') ? bin : 'compiling';
          return executor.spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', output], options);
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
      expect(lines.map((line) => JSON.parse(line)).find((line) => line.type === 'result')).toMatchObject({ ok: true });
      const scratch = join(area, 'macos', 'root');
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
          '--disable-build-cache-prefix-mapping',
        ],
        ['build', '-c', 'debug', '--scratch-path', scratch, '--cache-path', swiftpmCache, '--show-bin-path'],
      ]);
      expect(JSON.parse(await readFile(join(home, 'caches.json'), 'utf8')).caches).toContainEqual(
        expect.objectContaining({ dir: cas, prune: 'atomic' }),
      );
    } finally {
      Object.defineProperty(process, 'stdin', stdin);
      resetExecutor();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
