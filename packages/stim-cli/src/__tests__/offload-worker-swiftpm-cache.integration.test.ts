import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { workerBuildFailedRemedy, workerFailureReason } from '../build-placement.ts';
import { register } from '../cache/cache-manifest.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { runOffloadWorker } from '../job/offload/worker.ts';
import { manifestDigest } from '../offload/manifest.ts';

async function buildOnWorker({
  corrupt = false,
  prefixMapping = false,
  failure,
  metalStatus = null,
}: { corrupt?: boolean; prefixMapping?: boolean; failure?: string; metalStatus?: string | null } = {}) {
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
  const buildError = corrupt ? 'LLVM ERROR: OnDiskCAS: corrupt internal reference' : failure;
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
  const xcodebuild: string[][] = [];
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
      runFileQuietAsync: async (file, args, options) => {
        if (file === 'xcodebuild') {
          xcodebuild.push(args);
          return metalStatus;
        }
        return file === 'swift'
          ? '--enable-build-caching/--disable-build-caching\n--build-cache-path <path>\n--enable-build-cache-prefix-mapping/--disable-build-cache-prefix-mapping'
          : executor.runFileQuietAsync(file, args, options);
      },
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
              buildError
                ? ['-e', 'console.error(process.argv[1]); process.exitCode = 1', buildError]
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
      xcodebuild,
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
  const metalFailure = 'error: CompileMetalFile Shader.metal failed with a nonzero exit code.';

  test('a failed Metal task outside the output tail names the missing component and the worker to repair', async () => {
    const { result, xcodebuild } = await buildOnWorker({
      failure: `${metalFailure}\nCommand line:\n    cd /project\n    metal -c Shader.metal\nerror: Build failed`,
      metalStatus: 'Build Version: 27A266a\nStatus: uninstalled\nToolchain Identifier: com.apple.dt.toolchain.Metal',
    });
    expect(xcodebuild).toEqual([['-showComponent', 'MetalToolchain']]);
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/missing the Metal Toolchain/i) });
    const remedy = workerBuildFailedRemedy('studio', workerFailureReason(result.code, result.message));
    expect(remedy).toContain('studio');
    expect(remedy).toContain('xcodebuild -downloadComponent MetalToolchain');
  });

  test.each(['Status: installed', null])(
    'keeps the Metal compiler error when the probe returns %s',
    async (metalStatus) => {
      const { result } = await buildOnWorker({ failure: metalFailure, metalStatus });
      expect(result).toMatchObject({ ok: false, code: 'swift-failed', message: metalFailure });
    },
  );

  test('a successful Metal step before a Swift failure does not trigger a component check', async () => {
    const diagnostic = "App.swift:2:3: error: cannot find 'Foo' in scope";
    const { result, xcodebuild } = await buildOnWorker({ failure: `CompileMetalFile Shader.metal\n${diagnostic}` });
    expect(xcodebuild).toEqual([]);
    expect(result).toMatchObject({ ok: false, code: 'swift-failed', message: diagnostic });
  });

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

  test('cancelling a worker aborts an in-flight Metal Toolchain probe before its timeout', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'stim-worker-metal-cancel-')));
    let workerPid: number | undefined;
    let probePid: number | undefined;
    const probePidFile = join(root, 'xcodebuild.pid');
    const killQuietly = (pid: number | undefined, signal: NodeJS.Signals) => {
      if (!pid) return;
      try {
        process.kill(pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    onTestFinished(async () => {
      if (probePid === undefined) {
        try {
          const parsed = Number((await readFile(probePidFile, 'utf8')).trim());
          if (Number.isInteger(parsed) && parsed > 0) probePid = parsed;
        } catch {}
      }
      killQuietly(probePid, 'SIGKILL');
      killQuietly(workerPid, 'SIGKILL');
      await rm(root, { recursive: true, force: true });
    });

    const area = join(root, 'area');
    const home = join(area, 'home');
    const blobs = join(root, 'blobs');
    const fakeBin = join(root, 'bin');
    const swiftpmCache = join(root, 'dependencies');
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
      optimizations: { compilationCache: false, swiftCompilationCache: null, prefixMapping: false },
    };

    await mkdir(join(blobs, sha256.slice(0, 2)), { recursive: true });
    await writeFile(join(blobs, sha256.slice(0, 2), sha256), plist);
    await mkdir(home, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    const swiftScript = join(fakeBin, 'swift');
    await writeFile(swiftScript, `#!/bin/sh\necho '${metalFailure}' >&2\nexit 1\n`);
    await chmod(swiftScript, 0o755);
    const xcodebuildScript = join(fakeBin, 'xcodebuild');
    await writeFile(
      xcodebuildScript,
      `#!/bin/sh\necho "$$" > "$PROBE_PID_FILE.tmp"\nmv "$PROBE_PID_FILE.tmp" "$PROBE_PID_FILE"\nexec sleep 30\n`,
    );
    await chmod(xcodebuildScript, 0o755);

    const cli = resolve(import.meta.dirname, '../../bin/cli.ts');
    const child = getExecutor().spawn(
      process.execPath,
      [...process.execArgv, cli, '__job', 'offload-worker', 'build'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
          STIM_HOME: home,
          PROBE_PID_FILE: probePidFile,
        },
      },
    );
    workerPid = child.pid;
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const exited = new Promise<number | null>((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('close', (code) => resolveExit(code));
    });
    child.stdin?.end(JSON.stringify(job));

    await vi.waitFor(
      async () => {
        const text = (await readFile(probePidFile, 'utf8')).trim();
        const pid = Number(text);
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        probePid = pid;
      },
      { timeout: 10_000, interval: 25 },
    );

    const startedCancel = Date.now();
    child.kill('SIGTERM');
    const code = await exited;
    const elapsedMs = Date.now() - startedCancel;

    expect({ code, stderr }).toMatchObject({ code: 143 });
    expect(elapsedMs).toBeLessThan(5_000);
    const messages = stdout
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'result',
        ok: false,
        code: 'cancelled',
        fingerprintSettled: true,
      }),
    );
    expect(() => process.kill(probePid ?? 0, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  }, 20_000);
});
