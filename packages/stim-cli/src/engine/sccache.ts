import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { isJsonObject, sharedSccache, userHome } from '@stim-cli/core/state';
import type { Finding } from '../diagnostics/doctor.ts';
import { cacheClaimRoot } from '../cache/cache-claim.ts';
import { getExecutor, windowsSystemExecutable } from '../exec.ts';
import { releaseClaim, tryAcquireClaim, type ClaimHandle } from '../ownership-claim.ts';
import { cargoConfigEnvMatching, cargoConfigEnvValue, cargoWrapperConfigured } from './cargo-config.ts';
import { declareSpawnsOn, stopDeclaringSpawnsOn } from './spawn-claims.ts';

const SCCACHE_STORAGE_ENV =
  /^SCCACHE_(?:DIR|CONF|CACHED_CONF|BUCKET|S3_|REDIS|MEMCACHED|GCS_|AZURE_|WEBDAV_|GHA_|OSS_|COS_|MULTILEVEL_|DIST_)/;

function defaultSccacheConfigFile(env: NodeJS.ProcessEnv): string | null {
  // Matches sccache 0.21 (`directories::ProjectDirs::from("Mozilla", "Mozilla", "sccache")`).
  if (process.platform === 'darwin') {
    const home = userHome(env);
    return home ? join(home, 'Library', 'Application Support', 'Mozilla.sccache', 'config') : null;
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || (userHome(env) ? join(userHome(env), 'AppData', 'Roaming') : '');
    return appData ? join(appData, 'Mozilla', 'sccache', 'config', 'config') : null;
  }
  const xdgConfig = env.XDG_CONFIG_HOME || (userHome(env) ? join(userHome(env), '.config') : '');
  return xdgConfig ? join(xdgConfig, 'sccache', 'config') : null;
}

function hasStandardSccacheConfig(env: NodeJS.ProcessEnv): boolean {
  const file = defaultSccacheConfigFile(env);
  return file !== null && existsSync(file);
}

function envEnabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

function sccacheAllowsIncremental(value: string | undefined): boolean {
  // sccache 0.21 matches exact `"1"` or `"cache"` without trimming whitespace.
  return value === '1' || value === 'cache';
}

function customStorageConfigured(env: NodeJS.ProcessEnv, cargoSccacheEnv: Record<string, string>): boolean {
  return (
    Object.keys(env).some((key) => env[key] !== undefined && SCCACHE_STORAGE_ENV.test(key)) ||
    Object.keys(cargoSccacheEnv).some((key) => SCCACHE_STORAGE_ENV.test(key)) ||
    hasStandardSccacheConfig(env)
  );
}

const TIMEOUT_MS = 12_000;

function findSccache(cwd: string, env: NodeJS.ProcessEnv): string | null {
  return getExecutor().findExecutable('sccache', { cwd, env });
}

export function missingSccacheFinding(cwd: string, env: NodeJS.ProcessEnv): Finding | null {
  return !cargoWrapperConfigured(cwd, env) && !findSccache(cwd, env)
    ? {
        code: 'sccache-missing',
        level: 'note',
        title: 'sccache is not on PATH',
        detail: 'Rust runs on this machine do not use the shared compiler cache.',
        fix: 'Install sccache on PATH so worktrees can reuse Rust compilation artifacts.',
      }
    : null;
}

function defaultServerEnv(cache: string): NodeJS.ProcessEnv {
  const socket = join(dirname(cache), 'sccache.sock');
  const hash = createHash('sha256').update(cache).digest().readUInt16BE(0);
  return {
    // sccache before UDS support and Windows use the loopback port. Darwin's sun_path holds 104 bytes.
    ...(process.platform !== 'win32' && Buffer.byteLength(socket) < 104 ? { SCCACHE_SERVER_UDS: socket } : {}),
    SCCACHE_SERVER_PORT: String(49152 + (hash % 16384)),
  };
}

function serverAnswered(stdout: string | null): boolean {
  if (stdout === null) return false;
  try {
    const info: unknown = JSON.parse(stdout);
    if (!isJsonObject(info)) return false;
    // sccache returns empty stats on connection errors; older releases have no effective_cache_mode field.
    if ('effective_cache_mode' in info) return typeof info.effective_cache_mode === 'string';
    return (
      isJsonObject(info.stats) && typeof info.stats.compile_requests === 'number' && info.stats.compile_requests > 0
    );
  } catch {
    return false;
  }
}

export async function withSccache<T>(
  cwd: string,
  env: NodeJS.ProcessEnv,
  run: (env: NodeJS.ProcessEnv) => Promise<T>,
  {
    context,
    signal = context?.signal,
    cacheDir = sharedSccache(),
  }: { context?: StimContext; signal?: AbortSignal; cacheDir?: string } = {},
): Promise<T> {
  const incrementalRequested =
    envEnabled(cargoConfigEnvValue(cwd, env, 'CARGO_INCREMENTAL')) ||
    envEnabled(cargoConfigEnvValue(cwd, env, 'CARGO_BUILD_INCREMENTAL'));
  if (
    env.SCCACHE_NO_DAEMON === '1' ||
    (incrementalRequested && !sccacheAllowsIncremental(cargoConfigEnvValue(cwd, env, 'SCCACHE_ALLOW_INCREMENTAL'))) ||
    cargoWrapperConfigured(cwd, env)
  )
    return run(env);
  const binary = findSccache(cwd, env);
  if (!binary) return run(env);
  const cargoEnv = cargoConfigEnvMatching(cwd, env, /.*/);
  const cargoSccacheEnv = Object.fromEntries(Object.entries(cargoEnv).filter(([key]) => key.startsWith('SCCACHE_')));
  const defaultStorage = !customStorageConfigured(env, cargoSccacheEnv);
  const defaultServer =
    defaultStorage &&
    cargoConfigEnvValue(cwd, env, 'SCCACHE_SERVER_PORT') === undefined &&
    cargoConfigEnvValue(cwd, env, 'SCCACHE_SERVER_UDS') === undefined;
  let claim: ClaimHandle | undefined;
  try {
    if (defaultStorage) {
      try {
        mkdirSync(dirname(cacheDir), { recursive: true, mode: 0o700 });
        const attempt = tryAcquireClaim({
          root: cacheClaimRoot(cacheDir),
          mode: 'shared',
          label: 'cache',
          details: { platform: 'Rust', projectRoot: cwd },
        });
        claim = attempt.acquired ?? undefined;
        if (attempt.pending) releaseClaim(attempt.pending);
      } catch {}
      if (!claim) return await run(env);
    }
    const configured: NodeJS.ProcessEnv = {
      ...env,
      ...(defaultStorage ? { SCCACHE_DIR: cacheDir } : {}),
      ...(defaultServer ? defaultServerEnv(cacheDir) : {}),
      RUSTC_WRAPPER: binary,
    };
    // Forward Cargo `[env]` settings (including cloud backend credentials like AWS_PROFILE as well as
    // SCCACHE_* overrides) when bootstrapping the daemon so it inherits the exact environment Cargo passes.
    const daemonEnv: NodeJS.ProcessEnv = {
      ...configured,
      ...cargoEnv,
    };
    const exec = getExecutor();
    const options = {
      cwd,
      env: Object.fromEntries(
        Object.entries(daemonEnv).filter((pair): pair is [string, string] => pair[1] !== undefined),
      ),
      inheritEnv: false as const,
      context,
      signal,
      timeoutMs: TIMEOUT_MS,
    };
    const running = async () =>
      serverAnswered(await exec.runFileQuietAsync(binary, ['--show-stats', '--stats-format=json'], options));
    const ready =
      (await running()) ||
      // sccache may leave its own daemon behind. The bootstrap must not share the runner's group or pipes.
      (!signal?.aborted &&
        (await exec.runFileQuietAsync(binary, ['--start-server'], { ...options, detachedSilent: true })) !== null) ||
      (!signal?.aborted && (await running()));
    signal?.throwIfAborted();
    if (claim) declareSpawnsOn(context, claim);
    return await run(ready ? configured : env);
  } finally {
    if (claim) {
      stopDeclaringSpawnsOn(context, claim);
      releaseClaim(claim);
    }
  }
}

export async function sccacheCacheBusy(signal?: AbortSignal): Promise<string | null> {
  const windows = process.platform === 'win32';
  const processes = await getExecutor().runFileQuietAsync(
    windows ? windowsSystemExecutable('tasklist.exe') : 'ps',
    windows ? ['/FO', 'CSV', '/NH'] : ['-ax', '-o', 'comm='],
    { timeoutMs: 5000, signal },
  );
  if (!processes?.trim()) return 'running sccache processes cannot be ruled out';
  return processes.split(/\r?\n/).some((line) => {
    const name = windows ? /^"([^"]+)"/.exec(line)?.[1] : basename(line.trim());
    return /^sccache(?:\.exe)?$/i.test(name ?? '');
  })
    ? 'a sccache process is running'
    : null;
}
