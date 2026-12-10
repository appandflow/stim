import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { debuglog } from 'node:util';
import { createGzip } from 'node:zlib';
import { create } from 'tar';
import type { CacheProvider, FileCacheCapability } from 'stim/plugin';
import { scopedClientContext, type ScopedClientContext } from './credentials.ts';
import { scopedWorker } from './worker.ts';

export const apiVersion = 1 as const;

const debug = debuglog('stim-cache-s3');

function buildResolveTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS?.trim();
  const parsed = Number(raw);
  return raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(parsed) ? parsed : 30_000;
}

export interface S3FileCacheOptions {
  bucket: string;
  prefix?: string | undefined;
  endpoint?: string | undefined;
  region?: string | undefined;
  profile?: string | undefined;
  forcePathStyle?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  projectRoot?: string | undefined;
}

async function fileDigests(path: string, signal: AbortSignal): Promise<{ sha256: string; md5: string }> {
  const sha256 = createHash('sha256');
  const md5 = createHash('md5');
  for await (const chunk of createReadStream(path, { signal })) {
    sha256.update(chunk);
    md5.update(chunk);
  }
  return { sha256: sha256.digest('hex'), md5: md5.digest('base64') };
}

function status(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('$metadata' in error)) return undefined;
  const metadata = error.$metadata;
  if (!metadata || typeof metadata !== 'object' || !('httpStatusCode' in metadata)) return undefined;
  return typeof metadata.httpStatusCode === 'number' ? metadata.httpStatusCode : undefined;
}

function isAccessDenied(error: unknown): boolean {
  if (status(error) === 403) return true;
  if (!error || typeof error !== 'object') return false;
  return ('name' in error && error.name === 'AccessDenied') || ('Code' in error && error.Code === 'AccessDenied');
}

interface ScopedClientEntry {
  context: ScopedClientContext;
  client: S3Client;
  inFlight: number;
  retired: boolean;
}

function retireClient(entry: ScopedClientEntry): void {
  if (entry.retired) return;
  entry.retired = true;
  if (entry.inFlight === 0) entry.client.destroy();
}

/** Stores opaque files; each cache adapter owns its key and serialization. Credentials use the AWS SDK chain. */
export function createS3FileCache(options: S3FileCacheOptions): FileCacheCapability &
  Required<Pick<FileCacheCapability, 'stat'>> & {
    delete(input: { key: string; signal: AbortSignal }): Promise<void>;
  } {
  if (!options.bucket) throw new Error('The S3 cache needs a bucket.');
  const config: S3ClientConfig = {
    ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    region: options.region ?? 'us-east-1',
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
    ...(options.forcePathStyle !== undefined ? { forcePathStyle: options.forcePathStyle } : {}),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const environment = options.env === undefined ? undefined : { ...options.env };
  const defaultClient = environment ? undefined : new S3Client(config);
  let scoped: ScopedClientEntry | undefined;
  async function withClient<T>(signal: AbortSignal, run: (client: S3Client) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (defaultClient) return run(defaultClient);
    let entry = scoped;
    if (
      !entry ||
      (entry.context.credentials.expiration && entry.context.credentials.expiration.getTime() - Date.now() < 300_000)
    ) {
      const context = await scopedClientContext(
        environment ?? {},
        options.projectRoot ?? process.cwd(),
        { profile: options.profile, region: options.region ?? 'us-east-1', endpoint: options.endpoint },
        signal,
      );
      signal.throwIfAborted();
      const client = new S3Client({
        ...config,
        ...context.requestConfig,
        credentials: context.credentials,
        ignoreConfiguredEndpointUrls: true,
        useArnRegion: async () => context.requestConfig.useArnRegion,
        disableS3ExpressSessionAuth: async () => context.requestConfig.disableS3ExpressSessionAuth,
        sigv4aSigningRegionSet: async () => context.requestConfig.sigv4aSigningRegionSet,
        userAgentAppId: async () => context.requestConfig.userAgentAppId,
      });
      const previous = scoped;
      entry = { context, client, inFlight: 0, retired: false };
      scoped = entry;
      if (previous) retireClient(previous);
    }
    entry.inFlight++;
    try {
      return await run(entry.client);
    } finally {
      entry.inFlight--;
      if (entry.retired && entry.inFlight === 0) entry.client.destroy();
    }
  }
  const prefix = (options.prefix ?? 'stim/v1').replace(/^\/+|\/+$/g, '');
  const objectKey = (key: string) => `${prefix}/${key}`;
  return {
    async stat({ key, signal }) {
      return withClient(signal, async (client) => {
        signal.throwIfAborted();
        try {
          const object = await client.send(new HeadObjectCommand({ Bucket: options.bucket, Key: objectKey(key) }), {
            abortSignal: signal,
          });
          return typeof object.ContentLength === 'number' ? { size: object.ContentLength } : null;
        } catch (error) {
          if (status(error) === 404) return null;
          throw error;
        }
      });
    },
    async delete({ key, signal }) {
      return withClient(signal, async (client) => {
        signal.throwIfAborted();
        try {
          await client.send(new DeleteObjectCommand({ Bucket: options.bucket, Key: objectKey(key) }), {
            abortSignal: signal,
          });
        } catch (error) {
          if (status(error) === 404) return;
          throw error;
        }
      });
    },
    async resolve({ key, destinationDir, signal }) {
      return withClient(signal, async (client) => {
        signal.throwIfAborted();
        let object;
        try {
          object = await client.send(new GetObjectCommand({ Bucket: options.bucket, Key: objectKey(key) }), {
            abortSignal: signal,
          });
        } catch (error) {
          if (status(error) === 404) return null;
          throw error;
        }
        const expected = object.Metadata?.sha256;
        if (!(object.Body instanceof Readable) || !expected || !/^[a-f0-9]{64}$/.test(expected)) {
          if (object.Body instanceof Readable) object.Body.destroy();
          throw new Error('The S3 cache entry has no SHA-256 metadata.');
        }
        const temporary = join(destinationDir, `${randomUUID()}.partial`);
        const complete = join(destinationDir, `${randomUUID()}.cache`);
        const digest = createHash('sha256');
        try {
          await mkdir(destinationDir, { recursive: true });
          await pipeline(
            object.Body,
            new Transform({
              transform(chunk: Buffer, _encoding, callback) {
                digest.update(chunk);
                callback(null, chunk);
              },
            }),
            createWriteStream(temporary, { flags: 'wx' }),
            { signal },
          );
          if (digest.digest('hex') !== expected) throw new Error('The S3 cache entry failed SHA-256 verification.');
          signal.throwIfAborted();
          await rename(temporary, complete);
          return complete;
        } finally {
          object.Body.destroy();
          await rm(temporary, { force: true });
        }
      });
    },
    async store({ key, sourcePath, overwrite, signal }) {
      return withClient(signal, async (client) => {
        signal.throwIfAborted();
        const digests = await fileDigests(sourcePath, signal);
        const size = (await stat(sourcePath)).size;
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          const body = createReadStream(sourcePath, { signal });
          try {
            await client.send(
              new PutObjectCommand({
                Bucket: options.bucket,
                Key: objectKey(key),
                Body: body,
                ContentLength: size,
                ContentMD5: digests.md5,
                Metadata: { sha256: digests.sha256 },
                IfNoneMatch: overwrite ? undefined : '*',
              }),
              { abortSignal: signal },
            );
            return;
          } catch (error) {
            if (!overwrite && status(error) === 412) return;
            if (
              attempt === 2 ||
              signal.aborted ||
              !(error instanceof Error) ||
              !('code' in error) ||
              error.code !== 'ECONNRESET'
            )
              throw error;
          } finally {
            body.destroy();
          }
          await sleep(100 * 2 ** attempt, undefined, { signal });
        }
      });
    },
  };
}

function cleanupFailure(path: string, cause: unknown): Error {
  return Object.assign(new Error(`S3 cache cleanup failed. Retained ${path}.`, { cause }), {
    code: 'STIM_CLAIM_UNAVAILABLE',
    reportCleanup: true,
    remedy: 'Check the retained directory permissions and remove it before retrying.',
  });
}

async function scratch<T>(run: (dir: string) => Promise<T>, parent?: string): Promise<T> {
  if (parent) await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent ?? tmpdir(), 'stim-s3-cache-'));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(async () => {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (cause) {
        throw cleanupFailure(parent ?? dir, cause);
      }
    });
}

export function createCacheProvider({
  options,
  projectRoot,
  env,
}: {
  projectRoot: string;
  options: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}): CacheProvider {
  const environment = env === undefined ? undefined : { ...env };
  const files = createS3FileCache({
    env: environment,
    projectRoot,
    bucket: typeof options.bucket === 'string' ? options.bucket : '',
    prefix: typeof options.prefix === 'string' ? options.prefix : undefined,
    endpoint: typeof options.endpoint === 'string' ? options.endpoint : undefined,
    region: typeof options.region === 'string' ? options.region : undefined,
    profile: typeof options.profile === 'string' ? options.profile : undefined,
    forcePathStyle: typeof options.forcePathStyle === 'boolean' ? options.forcePathStyle : undefined,
  });
  return {
    files,
    builds: {
      async resolve({ platform, key, destinationDir, signal }) {
        return scratch(async (dir) => {
          const legacy = () => files.resolve({ key: `builds/${platform}/${key}`, destinationDir: dir, signal });
          let archive: string | null = null;
          let denied: unknown;
          try {
            archive = await files.resolve({ key: `builds/${platform}/.tgz/${key}`, destinationDir: dir, signal });
          } catch (error) {
            if (status(error) !== 403) throw error;
            denied = error;
          }
          archive ??= await legacy();
          if (!archive && denied) throw denied;
          if (!archive) return null;
          const staging = await mkdtemp(join(destinationDir, 's3-'));
          try {
            await scopedWorker<boolean>(
              new URL(
                import.meta.url.endsWith('.ts') ? './extract-worker.ts' : './extract-worker.mjs',
                import.meta.url,
              ),
              { archive, staging },
              {
                env: { ...(environment ?? process.env) },
                cwd: projectRoot,
                signal,
                timeoutMs: buildResolveTimeoutMs(environment),
                name: 'S3 archive extraction',
              },
            );
            signal.throwIfAborted();
            const entries = await readdir(staging);
            const [entry] = entries;
            if (entries.length !== 1 || entry === undefined)
              throw new Error('The S3 build entry must contain one artifact.');
            const path = join(staging, entry);
            const info = await lstat(path);
            if (
              platform === 'ios'
                ? !info.isDirectory() || !path.endsWith('.app')
                : !info.isFile() || !path.endsWith('.apk')
            ) {
              throw new Error('The S3 build entry has the wrong artifact type.');
            }
            return path;
          } catch (error) {
            try {
              await rm(staging, { recursive: true, force: true });
            } catch (cause) {
              throw cleanupFailure(destinationDir, cause);
            }
            throw error;
          }
        }, destinationDir);
      },
      async store({ platform, key, sourcePath, overwrite, signal }) {
        const legacyKey = `builds/${platform}/${key}`;
        if (!overwrite) {
          const legacy = await files
            .stat({ key: legacyKey, signal })
            .catch((error: unknown) => (status(error) === 403 ? null : Promise.reject(error)));
          if (legacy) return;
        }
        await scratch(async (dir) => {
          signal.throwIfAborted();
          const archive = join(dir, 'artifact.tgz');
          await pipeline(
            create({ cwd: dirname(sourcePath), portable: true }, [basename(sourcePath)]),
            createGzip(),
            createWriteStream(archive, { flags: 'wx' }),
            { signal },
          );
          signal.throwIfAborted();
          await files.store({ key: `builds/${platform}/.tgz/${key}`, sourcePath: archive, overwrite, signal });
        });
        if (overwrite) {
          try {
            await files.delete({ key: legacyKey, signal });
          } catch (error) {
            if (isAccessDenied(error)) {
              debug(
                'could not delete legacy build entry %s: %s',
                legacyKey,
                error instanceof Error ? error.message : String(error),
              );
              return;
            }
            throw error;
          }
        }
      },
    },
  };
}
