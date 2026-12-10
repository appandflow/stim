import type { StimContext } from '@stim-cli/core';
import { sharedCompilationCache } from '@stim-cli/core/state';
import { shareCompilationCache } from '../cache/cache-claim.ts';
import { register } from '../cache/cache-manifest.ts';
import { clearCorruptCompilationCache } from '../cache/compilation-cache-corruption.ts';
import { COMPILATION_CACHE_CORRUPTION } from '../engine/errors-xcode.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { declareSpawnsOn, stopDeclaringSpawnsOn } from '../engine/spawn-claims.ts';
import { getExecutor } from '../exec.ts';
import type { Optimizations } from '../optimizations.ts';
import { releaseClaim } from '../ownership-claim.ts';

const enableBuildCache = '--enable-build-caching';
const enablePrefixMapping = '--enable-build-cache-prefix-mapping';
const disablePrefixMapping = '--disable-build-cache-prefix-mapping';

async function swiftpmBuildHelp(context: StimContext, root: string, signal?: AbortSignal): Promise<string | null> {
  const help = await getExecutor().runFileQuietAsync('swift', ['build', '--help'], {
    cwd: root,
    signal,
    timeoutMs: 10_000,
    declareFor: context,
  });
  signal?.throwIfAborted();
  return help;
}

function supportsSharedCache(help: string | null, mappingFlag: string): boolean {
  return help !== null && [enableBuildCache, '--build-cache-path ', mappingFlag].every((flag) => help.includes(flag));
}

export async function swiftpmSupportsCompilationCache(
  context: StimContext,
  root: string,
  prefixMapping: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const help = await swiftpmBuildHelp(context, root, signal);
  return supportsSharedCache(help, prefixMapping ? enablePrefixMapping : disablePrefixMapping);
}

export async function compileSwiftpm({
  context,
  root,
  optimizations,
  note,
  build,
}: {
  context: StimContext;
  root: string;
  optimizations?: Optimizations['ios'] | null;
  note: (line: string) => void;
  build: (args: string[], onLine?: (line: string) => void) => Promise<unknown>;
}): Promise<boolean> {
  const signal = runCancellationSignal(context) ?? context.signal;
  const help = await swiftpmBuildHelp(context, root, signal);
  const cacheDisabled = optimizations?.compilationCache === false || optimizations?.swiftCompilationCache === false;
  const mapPrefixes = optimizations?.prefixMapping !== false;
  const mappingFlag = mapPrefixes ? enablePrefixMapping : disablePrefixMapping;
  if (cacheDisabled || optimizations?.compilationCache !== true || !supportsSharedCache(help, mappingFlag)) {
    const cacheOff = ['--disable-build-caching', '--disable-experimental-build-caching'].find((flag) =>
      help?.includes(flag),
    );
    const mappingOff = [disablePrefixMapping, '--disable-experimental-build-cache-prefix-mapping'].find((flag) =>
      help?.includes(flag),
    );
    const disable = cacheDisabled ? (cacheOff ?? mappingOff) : mapPrefixes ? undefined : (mappingOff ?? cacheOff);
    await build(disable ? [disable] : []);
    // SwiftPM can enable mapping through package or global config when no CLI flag overrides it.
    return (
      !disable &&
      (help === null || help.includes(enableBuildCache) || help.includes('--enable-experimental-build-caching'))
    );
  }

  const dir = sharedCompilationCache();
  const shared = await shareCompilationCache({ dir, projectRoot: root, platform: 'macos', note, signal });
  if ('failure' in shared) throw Object.assign(new Error(shared.failure.message), shared.failure);
  const { claim } = shared;
  let corruption: string | undefined;
  try {
    try {
      declareSpawnsOn(context, claim);
      register({
        dir,
        registeredBy: root,
        name: 'Xcode compilation cache',
        prune: 'atomic',
        note: 'shared Xcode compilation cache',
      });
      await build([enableBuildCache, '--build-cache-path', dir, mappingFlag], (line) => {
        if (!corruption && COMPILATION_CACHE_CORRUPTION.test(line)) corruption = line.trim();
      });
    } finally {
      stopDeclaringSpawnsOn(context, claim);
      releaseClaim(claim);
    }
  } catch (error) {
    signal.throwIfAborted();
    const line = corruption;
    if (!line) throw error;
    const report = await clearCorruptCompilationCache({ dir, line }, root, { platform: 'macos' });
    throw Object.assign(new Error(report.message), report);
  }
  return mapPrefixes;
}
