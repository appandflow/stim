import { existsSync } from 'node:fs';
import { artifactLinksContained } from '@stim-cli/core';
import {
  callWithTimeout,
  timeoutFromEnv,
  type BuildCacheCapability,
  type BuildCacheTarget,
  type LoadCacheProviderResult,
  type LocalBuildCache,
  type ProviderCallResult,
  type WarnOnce,
} from './provider-core.ts';

export const BUILD_RESOLVE_TIMEOUT_MS = 30_000;
export const BUILD_UPLOAD_TIMEOUT_MS = 60_000;

export const BUILD_RESOLVE_TIMEOUT_ENV = 'STIM_CACHE_BUILD_RESOLVE_TIMEOUT_MS';
export const BUILD_UPLOAD_TIMEOUT_ENV = 'STIM_CACHE_BUILD_UPLOAD_TIMEOUT_MS';

export function buildResolveTimeoutMs(env?: NodeJS.ProcessEnv): number {
  return timeoutFromEnv(BUILD_RESOLVE_TIMEOUT_ENV, BUILD_RESOLVE_TIMEOUT_MS, env);
}

export function buildUploadTimeoutMs(env?: NodeJS.ProcessEnv): number {
  return timeoutFromEnv(BUILD_UPLOAD_TIMEOUT_ENV, BUILD_UPLOAD_TIMEOUT_MS, env);
}

export interface TieredBuildResolution {
  path: string;
  tier: 'local' | 'provider';
  providerName?: string;
  storedLocally?: boolean;
}

export type LoadBuildProvider = () => Promise<LoadCacheProviderResult> | LoadCacheProviderResult;

export interface ResolveTieredBuildOptions {
  local: LocalBuildCache;
  loadProvider?: LoadBuildProvider | null;
  target: BuildCacheTarget;
  destinationDir: string;
  /** Called right before a provider is asked, so a local hit creates nothing on disk. */
  ensureDestination?: (destinationDir: string) => void;
  skipRead?: boolean;
  warn?: WarnOnce;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface StoreTieredBuildOptions {
  local: LocalBuildCache;
  loadProvider?: LoadBuildProvider | null;
  target: BuildCacheTarget;
  sourcePath: string;
  overwrite: boolean;
  warn?: WarnOnce;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface BuildProviderTier {
  capability: BuildCacheCapability;
  name: string;
}

async function providerTier(
  loadProvider: LoadBuildProvider | null | undefined,
  warn: WarnOnce,
  signal?: AbortSignal,
): Promise<BuildProviderTier | null> {
  if (!loadProvider) return null;
  const loaded = await loadProvider();
  signal?.throwIfAborted();
  if (loaded?.unavailable) {
    warn(
      'provider-load',
      `provider not usable (${loaded.name ?? 'the cache provider'}): ${loaded.unavailable}; using local cache`,
    );
    return null;
  }
  const capability = loaded?.provider?.builds;
  if (!capability) return null;
  return { capability, name: loaded.name ?? 'the cache provider' };
}

export interface TieredBuildStoreResult {
  localPath: string | null;
  providerUpload: Promise<ProviderCallResult<void>> | null;
  providerName: string | null;
}

function neverAborted(): AbortSignal {
  return new AbortController().signal;
}

function ignore(): void {}

export async function resolveTieredBuild({
  local,
  loadProvider = null,
  target,
  destinationDir,
  ensureDestination,
  skipRead = false,
  warn = ignore,
  timeoutMs = buildResolveTimeoutMs(),
  signal = neverAborted(),
}: ResolveTieredBuildOptions): Promise<TieredBuildResolution | null> {
  signal.throwIfAborted();
  if (skipRead) return null;

  const hit = await local.resolve({ ...target, destinationDir, signal });
  signal.throwIfAborted();
  if (hit) return { path: hit, tier: 'local' };

  const tier = await providerTier(loadProvider, warn, signal);
  signal.throwIfAborted();
  if (!tier) return null;

  const { capability: provider, name: label } = tier;
  ensureDestination?.(destinationDir);
  const outcome = await callWithTimeout(
    (childSignal) => provider.resolve({ ...target, destinationDir, signal: childSignal }),
    timeoutMs,
    signal,
  );
  if (outcome.timedOut) {
    warn('provider-resolve', `${label} did not answer within ${timeoutMs}ms; building instead`);
    return null;
  }
  if (outcome.failed) {
    warn('provider-resolve', `${label} could not be used: ${outcome.failed}; building instead`);
    return null;
  }
  const path = typeof outcome.value === 'string' ? outcome.value.trim() : '';
  if (path === '') return null;
  if (!existsSync(path)) {
    warn('provider-resolve', `${label} returned ${path}, which does not exist; building instead`);
    return null;
  }
  if (!artifactLinksContained(path)) {
    warn(
      'provider-resolve',
      `${label} returned ${path}, which contains a symbolic link outside its bundle; building instead`,
    );
    return null;
  }

  let stored: string | null = null;
  try {
    stored = (await local.store({ ...target, sourcePath: path, overwrite: false, signal })) || null;
  } catch (error) {
    signal.throwIfAborted();
    warn(
      'provider-backfill',
      `a ${label} hit could not be stored locally: ${String((error as Error)?.message || error)}`,
    );
  }
  signal.throwIfAborted();
  return { path: stored || path, tier: 'provider', providerName: label, storedLocally: Boolean(stored) };
}

export async function storeTieredBuild({
  local,
  loadProvider = null,
  target,
  sourcePath,
  overwrite,
  warn = ignore,
  timeoutMs = buildUploadTimeoutMs(),
  signal = neverAborted(),
}: StoreTieredBuildOptions): Promise<TieredBuildStoreResult> {
  signal.throwIfAborted();
  const localPath = (await local.store({ ...target, sourcePath, overwrite, signal })) || null;

  signal.throwIfAborted();
  const tier = await providerTier(loadProvider, warn, signal);
  signal.throwIfAborted();
  if (!tier) return { localPath, providerUpload: null, providerName: null };

  const providerUpload = callWithTimeout<void>(
    async (childSignal) => {
      await tier.capability.store({ ...target, sourcePath, overwrite, signal: childSignal });
    },
    timeoutMs,
    signal,
  );
  void providerUpload.catch(() => {});
  return { localPath, providerUpload, providerName: tier.name };
}
