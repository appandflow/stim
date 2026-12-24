import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { isJsonObject, sharedSccache, userHome } from '@stim-cli/core/state';
import type { Finding } from '../diagnostics/doctor.ts';
import { cacheClaimRoot } from '../cache/cache-claim.ts';
import { getExecutor, windowsSystemExecutable } from '../exec.ts';
import { releaseClaim, tryAcquireClaim, type ClaimHandle } from '../ownership-claim.ts';
import {
  cargoBuildIncremental,
  cargoConfigEnvMatching,
  cargoConfigEnvValue,
  cargoWrapperConfigured,
} from './cargo-config.ts';
import { declareSpawnsOn, stopDeclaringSpawnsOn } from './spawn-claims.ts';

const SCCACHE_STORAGE_ENV =
  /^SCCACHE_(?:DIR|CONF|CACHED_CONF|BUCKET|S3_|REDIS|MEMCACHED|GCS_|AZURE_|WEBDAV_|GHA_|OSS_|COS_|MULTILEVEL_|DIST_)/;

function hasStandardSccacheConfig(env: NodeJS.ProcessEnv): boolean {
  const home = userHome(env);
  if (process.platform === 'darwin') {
    // sccache falls back to Preferences for configs created before directories switched to Application Support.
    return (
      !!home &&
      (existsSync(join(home, 'Library', 'Application Support', 'Mozilla.sccache', 'config')) ||
        existsSync(join(home, 'Library', 'Preferences', 'Mozilla.sccache', 'config')))
    );
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || (home ? join(home, 'AppData', 'Roaming') : '');
    return !!appData && existsSync(join(appData, 'Mozilla', 'sccache', 'config', 'config'));
  }
  const xdgConfig = env.XDG_CONFIG_HOME || (home ? join(home, '.config') : '');
  return !!xdgConfig && existsSync(join(xdgConfig, 'sccache', 'config'));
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

function customStorageConfigured(env: NodeJS.ProcessEnv): boolean {
  return (
    Object.keys(env).some((key) => env[key] !== undefined && SCCACHE_STORAGE_ENV.test(key)) ||
    hasStandardSccacheConfig(env)
  );
}

const TIMEOUT_MS = 12_000;

/** @ref LLP 0005#the-shared-rust-compiler-cache -- which crates share between worktrees; sccache before 0.23 ignores these */
const SHARED_BETWEEN_WORKTREES = {
  SCCACHE_BASEDIRS_GIT_ROOT: 'true',
  SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS: 'CARGO_MANIFEST_DIR,CARGO_MANIFEST_PATH,OUT_DIR',
  SCCACHE_CACHE_PROC_MACROS: '1',
};

function findSccache(cwd: string, env: NodeJS.ProcessEnv): string | null {
  return getExecutor().findExecutable('sccache', { cwd, env });
}

/** Doctor's note when Rust runs in `cwd` go without sccache, or with one too old to share a workspace's own crates. */
export async function sccacheFinding(cwd: string, env: NodeJS.ProcessEnv): Promise<Finding | null> {
  if (cargoWrapperConfigured(cwd, env)) return null;
  const binary = findSccache(cwd, env);
  if (!binary)
    return {
      code: 'sccache-missing',
      level: 'note',
      title: 'sccache is not on PATH',
      detail: 'Rust runs on this machine do not use the shared compiler cache.',
      fix: 'Install sccache on PATH so worktrees can reuse Rust compilation artifacts.',
    };
  const printed = await getExecutor().runFileQuietAsync(binary, ['--version'], { timeoutMs: TIMEOUT_MS });
  const version = /^sccache (0\.(\d+)\.\S+)/.exec(printed ?? '');
  return version && Number(version[2]) < 23
    ? {
        code: 'sccache-outdated',
        level: 'note',
        title: `sccache ${version[1]} does not share workspace crates between worktrees`,
        detail:
          'It keys each crate by the absolute path of its checkout. Versions before 0.23.0 also have known security advisories.',
        fix: 'Upgrade sccache to 0.23.0 or later.',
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

function serverStats(stdout: string | null): { running: boolean; location: string | null } | null {
  if (stdout === null) return null;
  try {
    const info: unknown = JSON.parse(stdout);
    if (!isJsonObject(info)) return null;
    // sccache returns empty stats on connection errors; older releases have no effective_cache_mode field.
    const running =
      'effective_cache_mode' in info
        ? typeof info.effective_cache_mode === 'string'
        : isJsonObject(info.stats) &&
          typeof info.stats.compile_requests === 'number' &&
          info.stats.compile_requests > 0;
    return { running, location: typeof info.cache_location === 'string' ? info.cache_location : null };
  } catch {
    return null;
  }
}

export async function withSccache<T>(
  cwd: string,
  env: NodeJS.ProcessEnv,
  run: (env: NodeJS.ProcessEnv) => Promise<T>,
  {
    context,
    signal = context?.signal,
    cacheDir: override,
  }: { context?: StimContext; signal?: AbortSignal; cacheDir?: string } = {},
): Promise<T> {
  const cargoIncremental = cargoConfigEnvValue(cwd, env, 'CARGO_INCREMENTAL');
  const cargoBuildIncrementalEnv = cargoConfigEnvValue(cwd, env, 'CARGO_BUILD_INCREMENTAL');
  const buildIncremental = cargoBuildIncremental(cwd, env);
  const cargoOwnIncremental = env.CARGO_INCREMENTAL ?? env.CARGO_BUILD_INCREMENTAL;
  const incrementalRequested =
    envEnabled(cargoIncremental) ||
    envEnabled(cargoBuildIncrementalEnv) ||
    (cargoOwnIncremental === undefined && buildIncremental === true);
  const allowIncremental = sccacheAllowsIncremental(cargoConfigEnvValue(cwd, env, 'SCCACHE_ALLOW_INCREMENTAL'));
  if (
    cargoConfigEnvValue(cwd, env, 'SCCACHE_NO_DAEMON') === '1' ||
    (incrementalRequested && !allowIncremental) ||
    cargoWrapperConfigured(cwd, env)
  )
    return run(env);
  const binary = findSccache(cwd, env);
  if (!binary) return run(env);
  const cargoEnv = cargoConfigEnvMatching(cwd, env, /.*/);
  const effectiveEnv = { ...env, ...cargoEnv };
  const defaultStorage = !customStorageConfigured(effectiveEnv);
  const defaultServer =
    defaultStorage && effectiveEnv.SCCACHE_SERVER_PORT === undefined && effectiveEnv.SCCACHE_SERVER_UDS === undefined;
  const cacheDir = defaultStorage ? (override ?? sharedSccache()) : '';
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
    // Cargo defaults dev/test profiles to incremental compilation, which sccache treats as non-cacheable.
    // Disable Cargo's implicit incremental mode when wrapping unless Cargo's own incoming env or [build] set it.
    const disableDefaultIncremental =
      !allowIncremental && cargoOwnIncremental === undefined && buildIncremental === undefined;
    const unsetOnly = Object.fromEntries(
      Object.entries(SHARED_BETWEEN_WORKTREES).filter(([name]) => effectiveEnv[name] === undefined),
    );
    const configured: NodeJS.ProcessEnv = {
      ...env,
      ...(disableDefaultIncremental ? { CARGO_INCREMENTAL: '0' } : {}),
      ...(defaultStorage ? { SCCACHE_DIR: cacheDir, ...unsetOnly } : {}),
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
    const stats = async (probeEnv = options.env) =>
      serverStats(
        await exec.runFileQuietAsync(binary, ['--show-stats', '--stats-format=json'], { ...options, env: probeEnv }),
      );
    const matchesStorage = async (server: ReturnType<typeof serverStats>) => {
      if (!server?.running || !server.location) return false;
      const dir = daemonEnv.SCCACHE_DIR;
      if (dir) return isAbsolute(dir) && server.location === `Local disk: ${JSON.stringify(dir)}`;
      // With no listening server, sccache reports the storage from its local configuration.
      const { SCCACHE_SERVER_UDS: _uds, ...probeEnv } = options.env;
      const expected = await stats({ ...probeEnv, SCCACHE_SERVER_PORT: '0' });
      return expected?.running === false && expected.location === server.location;
    };
    const current = await stats();
    const ready = current?.running
      ? await matchesStorage(current)
      : !signal?.aborted &&
        // sccache may leave its own daemon behind. The bootstrap must not share the runner's group or pipes.
        ((await exec.runFileQuietAsync(binary, ['--start-server'], { ...options, detachedSilent: true })) !== null ||
          (!signal?.aborted && (await matchesStorage(await stats()))));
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
