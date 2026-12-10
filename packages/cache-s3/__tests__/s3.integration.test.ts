import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { create } from 'tar';
import { createCacheProvider, createS3FileCache, type S3FileCacheOptions } from '../index.ts';
import { runCacheProviderContract, loadCacheProvider } from 'stim/plugin';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scopedClientContext } from '../credentials.ts';

interface ObjectEntry {
  body: Buffer;
  digest: string;
  contentMd5?: string;
  slow?: boolean;
}

let directory: string;
let server: Server;
let options: S3FileCacheOptions;
let objects: Map<string, ObjectEntry>;
let slowStarted: (() => void) | undefined;
let finishSlow: (() => void) | undefined;
let resetUploads: number;
let resetAfterCommit: boolean;
let uploadCount: number;
let connectionCount: number;
let openConnections: number;
let onReset: (() => void) | undefined;
let acceptedKeys: string[];
let signedRequests: string[];
let requestedKeys: string[];
let failStatusByKey: Map<string, number>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stim-s3-test-'));
  objects = new Map();
  slowStarted = undefined;
  finishSlow = undefined;
  resetUploads = 0;
  resetAfterCommit = false;
  uploadCount = 0;
  connectionCount = 0;
  openConnections = 0;
  onReset = undefined;
  acceptedKeys = ['test-key'];
  signedRequests = [];
  requestedKeys = [];
  failStatusByKey = new Map();
  vi.stubEnv('AWS_PROFILE', '');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-key');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret');
  vi.stubEnv('AWS_SESSION_TOKEN', '');
  server = createServer(async (request, response) => {
    try {
      if (request.method === 'PUT') uploadCount++;
      const identity = request.headers.authorization?.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\//)?.[1];
      if (!identity || !acceptedKeys.includes(identity)) {
        response.writeHead(403).end('<Error><Code>FixtureCredentialsRequired</Code></Error>');
        return;
      }
      signedRequests.push(identity);
      assert(request.url);
      const key = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      requestedKeys.push(key);
      const forcedStatus = failStatusByKey.get(key);
      if (forcedStatus !== undefined) {
        response.writeHead(forcedStatus).end('<Error><Code>InjectedError</Code></Error>');
        return;
      }
      if (request.method === 'DELETE') {
        objects.delete(key);
        response.writeHead(204).end();
        return;
      }
      if (request.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const contentMd5 = request.headers['content-md5'];
        if (contentMd5 !== createHash('md5').update(body).digest('base64')) {
          response.writeHead(400).end('<Error><Code>BadDigest</Code></Error>');
          return;
        }
        const reset = resetUploads > 0;
        if (reset) resetUploads--;
        if (reset && !resetAfterCommit) {
          request.socket.destroy();
          onReset?.();
          return;
        }
        if (request.headers['if-none-match'] === '*' && objects.has(key)) {
          response.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>');
          return;
        }
        const digest = request.headers['x-amz-meta-sha256'];
        if (typeof digest !== 'string') throw new Error('Missing digest metadata');
        objects.set(key, { body, digest, contentMd5 });
        if (reset) {
          request.socket.destroy();
          onReset?.();
          return;
        }
        response.writeHead(200).end();
        return;
      }
      const stored = objects.get(key);
      if (!stored) {
        response.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      response.writeHead(200, { 'x-amz-meta-sha256': stored.digest, 'content-length': stored.body.length });
      if (request.method === 'HEAD') {
        response.end();
        return;
      }
      if (stored.slow) {
        response.write(stored.body.subarray(0, 1));
        finishSlow = () => {
          response.end(stored.body.subarray(1));
        };
        slowStarted?.();
      } else response.end(stored.body);
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  server.on('connection', (socket) => {
    connectionCount++;
    openConnections++;
    socket.once('close', () => {
      openConnections--;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  options = {
    bucket: 'cache',
    prefix: 'team/v1',
    region: 'auto',
    endpoint: `http://127.0.0.1:${address.port}`,
    forcePathStyle: true,
  };
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

function signal(): AbortSignal {
  return new AbortController().signal;
}

test('concurrent providers sign with their captured environment and credential-file profile', async () => {
  acceptedKeys = ['first-client', 'second-client'];
  const credentials = join(directory, 'credentials');
  const configuration = join(directory, 'config');
  await writeFile(credentials, '[selected]\naws_access_key_id=second-client\naws_secret_access_key=second-secret\n');
  await writeFile(configuration, '');
  const before = { ...process.env };
  const first = await loadCacheProvider({
    projectRoot: directory,
    config: {
      provider: fileURLToPath(new URL('../dist/index.mjs', import.meta.url)),
      options: { ...options },
      baseDir: directory,
    },
    env: { ...process.env, AWS_ACCESS_KEY_ID: 'first-client', AWS_SECRET_ACCESS_KEY: 'first-secret' },
  });
  const second = createCacheProvider({
    projectRoot: directory,
    options: { ...options },
    env: {
      ...process.env,
      AWS_PROFILE: 'selected',
      AWS_SHARED_CREDENTIALS_FILE: credentials,
      AWS_CONFIG_FILE: configuration,
    },
  });
  assert(first.provider?.files);
  assert(second.files);
  const sourcePath = await source('scoped credentials');
  await Promise.all([
    first.provider.files.store({ key: 'first', sourcePath, overwrite: false, signal: signal() }),
    second.files.store({ key: 'second', sourcePath, overwrite: false, signal: signal() }),
  ]);
  expect(signedRequests.toSorted()).toEqual(['first-client', 'second-client']);
  expect(process.env).toEqual(before);
});

test('scoped credential_process uses the client cwd and its complete environment', async () => {
  const configuration = join(directory, 'process-config');
  await writeFile(configuration, `[profile scoped]\ncredential_process = "${process.execPath}" "credential.cjs"\n`);
  await writeFile(
    join(directory, 'credential.cjs'),
    `process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: process.env.CLIENT_TEST_KEY, SecretAccessKey: 'scoped-secret', SessionToken: 'scoped-token', Expiration: '2099-01-01T00:00:00Z' }));`,
  );
  const found = await scopedClientContext(
    {
      ...process.env,
      CLIENT_TEST_KEY: 'process-client',
      AWS_CONFIG_FILE: configuration,
      AWS_SHARED_CREDENTIALS_FILE: join(directory, 'empty-credentials'),
    },
    directory,
    { profile: 'scoped', region: 'auto' },
    signal(),
  );
  expect(found.credentials).toMatchObject({
    accessKeyId: 'process-client',
    sessionToken: 'scoped-token',
    expiration: new Date('2099-01-01T00:00:00Z'),
  });
});

describe.skipIf(process.platform === 'win32')('scoped credential cleanup', () => {
  test('cancellation reaps credential_process and its child before returning', async () => {
    const configuration = join(directory, 'process-config');
    const marker = join(directory, 'credential-pids.json');
    await writeFile(configuration, `[profile scoped]\ncredential_process = "${process.execPath}" "credential.cjs"\n`);
    await writeFile(
      join(directory, 'credential.cjs'),
      `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(process.env.CLIENT_TEST_MARKER, JSON.stringify([process.pid, child.pid])); setInterval(() => {}, 1000);`,
    );
    const controller = new AbortController();
    const resolving = scopedClientContext(
      {
        ...process.env,
        CLIENT_TEST_MARKER: marker,
        AWS_CONFIG_FILE: configuration,
        AWS_SHARED_CREDENTIALS_FILE: join(directory, 'empty-credentials'),
      },
      directory,
      { profile: 'scoped', region: 'auto' },
      controller.signal,
    );
    const failure = resolving.catch((error: unknown) => error);
    try {
      await vi.waitFor(
        async () => {
          expect(JSON.parse(await readFile(marker, 'utf8'))).toHaveLength(2);
        },
        { timeout: 3000 },
      );
      const pids: number[] = JSON.parse(await readFile(marker, 'utf8'));
      controller.abort();
      expect(await failure).toMatchObject({ name: 'AbortError' });
      await vi.waitFor(
        () => {
          for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
        },
        { timeout: 3000 },
      );
    } finally {
      controller.abort();
      await failure;
    }
  });
});

async function source(contents: string, name = 'source'): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, contents);
  return path;
}

async function destination(name = 'destination'): Promise<string> {
  const path = join(directory, name);
  await mkdir(path);
  return path;
}

test('cancellation after a reset prevents another PUT', async () => {
  resetUploads = Infinity;
  const controller = new AbortController();
  let cancel: ReturnType<typeof setTimeout> | undefined;
  onReset = () => {
    cancel = setTimeout(() => controller.abort(), 25);
  };
  try {
    await expect(
      createS3FileCache(options).store({
        key: 'cancelled',
        sourcePath: await source('cancelled-file'),
        overwrite: false,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(uploadCount).toBe(1);
    expect(objects.size).toBe(0);
  } finally {
    clearTimeout(cancel);
  }
});

test('an authorization refusal is not retried', async () => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'invalid-key');
  await expect(
    createS3FileCache(options).store({
      key: 'forbidden',
      sourcePath: await source('private-file'),
      overwrite: false,
      signal: signal(),
    }),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
  expect(uploadCount).toBe(1);
});

test('aborting a download closes the transfer and removes its partial file', async () => {
  const body = Buffer.alloc(1024, 'a');
  objects.set('/cache/team/v1/slow', { body, digest: createHash('sha256').update(body).digest('hex'), slow: true });
  const started = new Promise<void>((resolve) => {
    slowStarted = resolve;
  });
  const controller = new AbortController();
  const dir = await destination();
  const call = createS3FileCache(options).resolve({ key: 'slow', destinationDir: dir, signal: controller.signal });
  const outcome = call.then(
    () => null,
    (error: unknown) => error,
  );
  await started;
  controller.abort();
  expect(await outcome).toMatchObject({ name: 'AbortError' });
  expect(await readdir(dir)).toEqual([]);
});

test.each(['ios', 'android'] as const)(
  'the real S3 transport passes the existing %s build contracts',
  async (platform) => {
    const loaded = await loadCacheProvider({
      projectRoot: directory,
      config: {
        provider: fileURLToPath(new URL('../dist/index.mjs', import.meta.url)),
        options: { ...options },
        baseDir: directory,
      },
    });
    assert(loaded?.provider);
    const results = await runCacheProviderContract({
      provider: loaded.provider,
      projectRoot: directory,
      workDir: directory,
      platform,
    });
    expect(results.filter((result) => !result.passed)).toEqual([]);
  },
);

test('aborting an extraction with an open output descriptor waits for its process to exit', async () => {
  const app = join(directory, 'Large.app');
  await mkdir(app);
  await writeFile(join(app, 'part-0'), Buffer.alloc(1024 * 1024, 'a'));
  const opened = join(directory, 'opened');
  const preload = join(directory, 'pause-open.mjs');
  await writeFile(
    preload,
    `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = function(path, ...args) {
  const callback = args.pop();
  open.call(this, path, ...args, (error, descriptor) => {
    if (!error && String(path).replaceAll('\\\\', '/').endsWith('Large.app/part-0')) {
      fs.writeFileSync(${JSON.stringify(opened)}, String(process.pid));
      setInterval(() => {}, 1000);
      return;
    }
    callback(error, descriptor);
  });
};
syncBuiltinESMExports();
`,
  );
  const builds = createCacheProvider({
    projectRoot: directory,
    options: { ...options },
    env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
  }).builds;
  assert(builds);
  const context = { projectRoot: directory, platform: 'ios' as const, key: 'large' };
  await builds.store({ ...context, sourcePath: app, overwrite: false, signal: signal() });
  const dir = await destination();
  const controller = new AbortController();
  const call = builds.resolve({ ...context, destinationDir: dir, signal: controller.signal });
  const outcome = Promise.resolve(call).then(
    () => null,
    (error: unknown) => error,
  );
  let pid = 0;
  try {
    await vi.waitFor(
      async () => {
        pid = Number(await readFile(opened, 'utf8'));
      },
      { interval: 2, timeout: 3000 },
    );
  } finally {
    controller.abort();
    await outcome;
  }
  expect(await outcome).toMatchObject({ name: 'AbortError' });
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  expect(await readdir(dir)).toEqual([]);
});

test('presence checks report size without downloading and missing objects remain misses', async () => {
  const files = createS3FileCache(options);
  await files.store({ key: 'present', sourcePath: await source('bytes'), overwrite: false, signal: signal() });
  expect(await files.stat({ key: 'present', signal: signal() })).toEqual({ size: 5 });
  expect(await files.stat({ key: 'missing', signal: signal() })).toBeNull();
  await expect(files.stat({ key: 'present', signal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow(
    'cancelled',
  );
});

test.each(['environment', 'profile'] as const)(
  'scoped %s endpoints cannot fall back to the host destination',
  async (mode) => {
    acceptedKeys = ['scoped-client'];
    let trapRequests = 0;
    const trap = createServer((request, response) => {
      trapRequests++;
      request.resume();
      response.writeHead(200).end();
    });
    await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
    const address = trap.address();
    assert(address && typeof address !== 'string');
    const home = join(directory, 'client-home');
    await mkdir(join(home, '.aws'), { recursive: true });
    await writeFile(
      join(home, '.aws', 'credentials'),
      '[captured]\naws_access_key_id=scoped-client\naws_secret_access_key=scoped-secret\naws_session_token=scoped-token\n',
    );
    await writeFile(join(home, '.aws', 'config'), `[profile captured]\nendpoint_url=${options.endpoint}\n`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AWS_PROFILE: '',
      AWS_ACCESS_KEY_ID: 'scoped-client',
      AWS_SECRET_ACCESS_KEY: 'scoped-secret',
      AWS_SESSION_TOKEN: 'scoped-token',
      AWS_ENDPOINT_URL: '',
      AWS_ENDPOINT_URL_S3: mode === 'environment' ? options.endpoint : '',
      AWS_USE_FIPS_ENDPOINT: 'false',
      AWS_USE_DUALSTACK_ENDPOINT: 'false',
    };
    delete env.AWS_CONFIG_FILE;
    delete env.AWS_SHARED_CREDENTIALS_FILE;
    vi.stubEnv('AWS_ENDPOINT_URL_S3', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('AWS_USE_FIPS_ENDPOINT', 'true');
    vi.stubEnv('AWS_USE_DUALSTACK_ENDPOINT', 'true');
    const { endpoint: _endpoint, ...withoutEndpoint } = options;
    const provider = createS3FileCache({
      ...withoutEndpoint,
      env,
      projectRoot: directory,
      ...(mode === 'profile' ? { profile: 'captured' } : {}),
    });
    try {
      await provider.store({
        key: 'scoped-endpoint',
        sourcePath: await source('private fixture'),
        overwrite: false,
        signal: signal(),
      });
      expect(signedRequests).toEqual(['scoped-client']);
      expect(trapRequests).toBe(0);
    } finally {
      trap.closeAllConnections();
      await new Promise<void>((resolve, reject) => trap.close((error) => (error ? reject(error) : resolve())));
    }
  },
);

test.each([{ committed: true, overwrite: false }])(
  'a reset after consuming a file recovers with committed=$committed and overwrite=$overwrite',
  async ({ committed, overwrite }) => {
    resetUploads = 1;
    resetAfterCommit = committed;
    const contents = 'complete-cache-file\n'.repeat(65_536);
    const path = await source(contents);
    const cache = createS3FileCache(options);
    await cache.store({ key: 'reset', sourcePath: path, overwrite, signal: signal() });
    const found = await cache.resolve({ key: 'reset', destinationDir: await destination(), signal: signal() });
    assert(found);
    expect(await readFile(found, 'utf8')).toBe(contents);
    expect(uploadCount).toBe(2);
  },
);

test('misses and corrupt downloads leave no partially reusable file', async () => {
  const cache = createS3FileCache(options);
  const dir = await destination();
  expect(await cache.resolve({ key: 'missing', destinationDir: dir, signal: signal() })).toBeNull();
  objects.set('/cache/team/v1/corrupt', { body: Buffer.from('broken'), digest: '0'.repeat(64) });
  await expect(cache.resolve({ key: 'corrupt', destinationDir: dir, signal: signal() })).rejects.toThrow('SHA-256');
  expect(await readdir(dir)).toEqual([]);
});

describe.skipIf(process.platform === 'win32')('iOS framework link containment', () => {
  test.each(['../../escape'])(
    'iOS framework links survive transfer but outside link %s is rejected',
    async (outside) => {
      const app = join(directory, 'Test.app');
      await mkdir(join(app, 'Frameworks', 'Example.framework', 'Versions', 'A'), { recursive: true });
      await writeFile(join(app, 'Frameworks', 'Example.framework', 'Versions', 'A', 'Example'), 'framework');
      await symlink('A', join(app, 'Frameworks', 'Example.framework', 'Versions', 'Current'));
      await symlink('Versions/Current/Example', join(app, 'Frameworks', 'Example.framework', 'Example'));
      const context = { projectRoot: directory, platform: 'ios' as const, signal: signal() };
      const builds = createCacheProvider({ projectRoot: directory, options: { ...options } }).builds;
      assert(builds);
      await builds.store({ ...context, key: 'linked', sourcePath: app, overwrite: false });
      const restored = await builds.resolve({ ...context, key: 'linked', destinationDir: await destination() });
      assert(restored);
      expect(await readFile(join(restored, 'Frameworks', 'Example.framework', 'Example'), 'utf8')).toBe('framework');
      await symlink(outside, join(app, 'outside'));
      await builds.store({ ...context, key: 'outside', sourcePath: app, overwrite: false });
      const dir = await destination('rejected');
      await expect(builds.resolve({ ...context, key: 'outside', destinationDir: dir })).rejects.toThrow('outside');
      expect(await readdir(dir)).toEqual([]);
    },
  );

  test('chained escaping symlinks in an S3 archive are rejected by the host containment walk', async () => {
    const app = join(directory, 'App.app');
    await mkdir(join(app, 'x', 'y'), { recursive: true });
    await writeFile(join(app, 'Info.plist'), 'plist');
    await writeFile(join(app, 'outside'), 'decoy');
    await symlink('..', join(app, 'x', 'y', 'up'));
    await symlink('x/y/up/../../../outside', join(app, 'escape'));
    const loaded = await loadCacheProvider({
      projectRoot: directory,
      config: {
        provider: fileURLToPath(new URL('../dist/index.mjs', import.meta.url)),
        options: { ...options },
        baseDir: directory,
      },
    });
    assert(loaded.provider?.builds);
    const context = { projectRoot: directory, platform: 'ios' as const, signal: signal() };
    await loaded.provider.builds.store({ ...context, key: 'chained', sourcePath: app, overwrite: false });
    const dir = await destination('chained-rejected');
    await writeFile(join(dir, 'outside'), 'secret');
    await expect(loaded.provider.builds.resolve({ ...context, key: 'chained', destinationDir: dir })).rejects.toThrow(
      'The cache provider returned an artifact with a symbolic link outside its bundle.',
    );
  });
});

async function packPlainTar(sourcePath: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of create({ cwd: dirname(sourcePath), portable: true }, [basename(sourcePath)])) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

test('builds store gzip archives under .tgz with compressed digests and round-trip', async () => {
  const apk = await source('compressed-apk-payload\n'.repeat(256), 'app.apk');
  const builds = createCacheProvider({ projectRoot: directory, options: { ...options } }).builds;
  assert(builds);
  const context = { projectRoot: directory, platform: 'android' as const, key: 'gz-build', signal: signal() };
  await builds.store({ ...context, sourcePath: apk, overwrite: false });

  const tgzKey = '/cache/team/v1/builds/android/.tgz/gz-build';
  const entry = objects.get(tgzKey);
  assert(entry);
  expect(objects.has('/cache/team/v1/builds/android/gz-build')).toBe(false);
  expect(entry.body[0]).toBe(0x1f);
  expect(entry.body[1]).toBe(0x8b);
  expect(entry.digest).toBe(createHash('sha256').update(entry.body).digest('hex'));
  expect(entry.contentMd5).toBe(createHash('md5').update(entry.body).digest('base64'));

  const restored = await builds.resolve({ ...context, destinationDir: await destination() });
  assert(restored);
  expect(await readFile(restored, 'utf8')).toBe('compressed-apk-payload\n'.repeat(256));
});

test('builds resolve falls back to legacy uncompressed tar, prefers .tgz, and surfaces non-404 errors', async () => {
  const legacyApk = await source('legacy-apk-contents', 'legacy.apk');
  const legacyTar = await packPlainTar(legacyApk);
  const legacyEntry = { body: legacyTar, digest: createHash('sha256').update(legacyTar).digest('hex') };
  const legacyKey = '/cache/team/v1/builds/android/shared';
  const tgzKey = '/cache/team/v1/builds/android/.tgz/shared';
  objects.set(legacyKey, legacyEntry);

  const builds = createCacheProvider({ projectRoot: directory, options: { ...options } }).builds;
  assert(builds);
  const context = { projectRoot: directory, platform: 'android' as const, key: 'shared', signal: signal() };

  const fromLegacy = await builds.resolve({ ...context, destinationDir: await destination('legacy-out') });
  assert(fromLegacy);
  expect(await readFile(fromLegacy, 'utf8')).toBe('legacy-apk-contents');

  const freshApk = await source('fresh-tgz-contents', 'fresh.apk');
  await builds.store({ ...context, sourcePath: freshApk, overwrite: false });
  expect(objects.has(tgzKey)).toBe(false);
  await builds.store({ ...context, sourcePath: freshApk, overwrite: true });
  expect(objects.has(legacyKey)).toBe(false);
  expect(objects.has(tgzKey)).toBe(true);

  objects.set(legacyKey, legacyEntry);
  const preferred = await builds.resolve({ ...context, destinationDir: await destination('tgz-out') });
  assert(preferred);
  expect(await readFile(preferred, 'utf8')).toBe('fresh-tgz-contents');

  requestedKeys = [];
  failStatusByKey.set(tgzKey, 500);
  await expect(builds.resolve({ ...context, destinationDir: await destination('error-out') })).rejects.toMatchObject({
    $metadata: { httpStatusCode: 500 },
  });
  expect(requestedKeys).not.toContain(legacyKey);

  failStatusByKey.set(tgzKey, 403);
  const afterForbidden = await builds.resolve({ ...context, destinationDir: await destination('forbidden-out') });
  assert(afterForbidden);
  expect(await readFile(afterForbidden, 'utf8')).toBe('legacy-apk-contents');
  expect(requestedKeys).toContain(legacyKey);
  objects.delete(legacyKey);
  await expect(builds.resolve({ ...context, destinationDir: await destination('denied-out') })).rejects.toMatchObject({
    $metadata: { httpStatusCode: 403 },
  });
});

test('custom keys ending in .tgz do not collide with compressed entries', async () => {
  const builds = createCacheProvider({ projectRoot: directory, options: { ...options } }).builds;
  assert(builds);
  const context = { projectRoot: directory, platform: 'android' as const, signal: signal() };
  const releaseApk = await source('release-contents', 'release.apk');
  const releaseTgzApk = await source('release-tgz-contents', 'release-tgz.apk');

  await builds.store({ ...context, key: 'release', sourcePath: releaseApk, overwrite: false });
  await builds.store({ ...context, key: 'release.tgz', sourcePath: releaseTgzApk, overwrite: false });

  expect(objects.has('/cache/team/v1/builds/android/.tgz/release')).toBe(true);
  expect(objects.has('/cache/team/v1/builds/android/.tgz/release.tgz')).toBe(true);

  const resolvedRelease = await builds.resolve({
    ...context,
    key: 'release',
    destinationDir: await destination('release-out'),
  });
  const resolvedReleaseTgz = await builds.resolve({
    ...context,
    key: 'release.tgz',
    destinationDir: await destination('release-tgz-out'),
  });
  assert(resolvedRelease);
  assert(resolvedReleaseTgz);
  expect(await readFile(resolvedRelease, 'utf8')).toBe('release-contents');
  expect(await readFile(resolvedReleaseTgz, 'utf8')).toBe('release-tgz-contents');
});

test('builds store tolerates 403 on legacy probe and delete while propagating other delete errors', async () => {
  const legacyApk = await source('legacy-perm-contents', 'legacy-perm.apk');
  const legacyTar = await packPlainTar(legacyApk);
  const legacyKey = '/cache/team/v1/builds/android/perm';
  const tgzKey = '/cache/team/v1/builds/android/.tgz/perm';
  objects.set(legacyKey, { body: legacyTar, digest: createHash('sha256').update(legacyTar).digest('hex') });

  const builds = createCacheProvider({ projectRoot: directory, options: { ...options } }).builds;
  assert(builds);
  const context = { projectRoot: directory, platform: 'android' as const, key: 'perm', signal: signal() };

  const probedApk = await source('after-probe-403', 'probed.apk');
  failStatusByKey.set(legacyKey, 403);
  await builds.store({ ...context, sourcePath: probedApk, overwrite: false });
  expect(objects.has(tgzKey)).toBe(true);
  expect(objects.has(legacyKey)).toBe(true);
  const afterProbe = await builds.resolve({ ...context, destinationDir: await destination('probe-403-out') });
  assert(afterProbe);
  expect(await readFile(afterProbe, 'utf8')).toBe('after-probe-403');

  const overwrittenApk = await source('after-delete-403', 'overwritten.apk');
  requestedKeys = [];
  await builds.store({ ...context, sourcePath: overwrittenApk, overwrite: true });
  expect(requestedKeys).toContain(legacyKey);
  expect(objects.has(tgzKey)).toBe(true);
  expect(objects.has(legacyKey)).toBe(true);
  const afterDeleteForbidden = await builds.resolve({
    ...context,
    destinationDir: await destination('delete-403-out'),
  });
  assert(afterDeleteForbidden);
  expect(await readFile(afterDeleteForbidden, 'utf8')).toBe('after-delete-403');

  failStatusByKey.set(legacyKey, 500);
  await expect(builds.store({ ...context, sourcePath: overwrittenApk, overwrite: true })).rejects.toMatchObject({
    $metadata: { httpStatusCode: 500 },
  });

  failStatusByKey.set(legacyKey, 404);
  await builds.store({ ...context, sourcePath: overwrittenApk, overwrite: true });
});

test('corrupt gzip and SHA-256 mismatch fail build resolve without leaving a staging directory', async () => {
  const builds = createCacheProvider({ projectRoot: directory, options: { ...options } }).builds;
  assert(builds);
  const context = { projectRoot: directory, platform: 'android' as const, signal: signal() };

  const corruptGzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
  objects.set('/cache/team/v1/builds/android/.tgz/corrupt-gz', {
    body: corruptGzip,
    digest: createHash('sha256').update(corruptGzip).digest('hex'),
  });
  const corruptDir = await destination('corrupt-gz-out');
  await expect(builds.resolve({ ...context, key: 'corrupt-gz', destinationDir: corruptDir })).rejects.toThrow('zlib');
  expect(await readdir(corruptDir)).toEqual([]);

  const mismatchedDir = await destination('bad-sha-out');
  const legacyApk = await source('should-not-fallback', 'old.apk');
  const legacyTar = await packPlainTar(legacyApk);
  objects.set('/cache/team/v1/builds/android/bad-sha', {
    body: legacyTar,
    digest: createHash('sha256').update(legacyTar).digest('hex'),
  });
  objects.set('/cache/team/v1/builds/android/.tgz/bad-sha', {
    body: corruptGzip,
    digest: '0'.repeat(64),
  });
  await expect(builds.resolve({ ...context, key: 'bad-sha', destinationDir: mismatchedDir })).rejects.toThrow(
    'SHA-256',
  );
  expect(await readdir(mismatchedDir)).toEqual([]);
});

test('scoped S3Client is reused until credentials expire and waits for in-flight calls before destroying', async () => {
  acceptedKeys = ['cred-1', 'cred-2'];
  const configuration = join(directory, 'reuse-config');
  const counterFile = join(directory, 'cred-count');
  await writeFile(configuration, `[profile scoped]\ncredential_process = "${process.execPath}" "cred-rotate.cjs"\n`);
  await writeFile(
    join(directory, 'cred-rotate.cjs'),
    `
const fs = require('node:fs');
const file = process.env.CRED_COUNTER_FILE;
const count = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;
fs.writeFileSync(file, String(count));
const expiration = new Date(Date.now() + (count === 1 ? 60_000 : 3_600_000)).toISOString();
process.stdout.write(JSON.stringify({
  Version: 1,
  AccessKeyId: 'cred-' + count,
  SecretAccessKey: 'secret-' + count,
  SessionToken: 'token-' + count,
  Expiration: expiration,
}));
`,
  );

  const slowBody = Buffer.from('in-flight-payload');
  objects.set('/cache/team/v1/in-flight', {
    body: slowBody,
    digest: createHash('sha256').update(slowBody).digest('hex'),
    slow: true,
  });
  const okBody = Buffer.from('present');
  objects.set('/cache/team/v1/ok', {
    body: okBody,
    digest: createHash('sha256').update(okBody).digest('hex'),
  });

  const cache = createS3FileCache({
    ...options,
    profile: 'scoped',
    projectRoot: directory,
    env: {
      ...process.env,
      CRED_COUNTER_FILE: counterFile,
      AWS_CONFIG_FILE: configuration,
      AWS_SHARED_CREDENTIALS_FILE: join(directory, 'empty-credentials'),
    },
  });

  const started = new Promise<void>((resolve) => {
    slowStarted = resolve;
  });
  const inFlightCall = cache.resolve({
    key: 'in-flight',
    destinationDir: await destination('in-flight-out'),
    signal: signal(),
  });
  await started;

  expect(await cache.stat({ key: 'ok', signal: signal() })).toEqual({ size: okBody.length });
  finishSlow?.();
  const downloaded = await inFlightCall;
  assert(downloaded);
  expect(await readFile(downloaded)).toEqual(slowBody);
  await vi.waitFor(() => {
    expect(openConnections).toBe(1);
  });

  const connectionsAfterRefresh = connectionCount;
  expect(await cache.stat({ key: 'ok', signal: signal() })).toEqual({ size: okBody.length });
  expect(await cache.stat({ key: 'ok', signal: signal() })).toEqual({ size: okBody.length });

  expect(Number(await readFile(counterFile, 'utf8'))).toBe(2);
  expect(signedRequests).toEqual(['cred-1', 'cred-2', 'cred-2', 'cred-2']);
  expect(connectionCount).toBe(connectionsAfterRefresh);
  expect(openConnections).toBe(1);
});
