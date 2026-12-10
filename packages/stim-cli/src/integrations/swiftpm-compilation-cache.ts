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

export async function swiftpmSupportsCompilationCache(
  context: StimContext,
  root: string,
  prefixMapping: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  // SwiftPM before 6.5 has no build-cache options, even when swiftc itself can cache jobs.
  const help = await getExecutor().runFileQuietAsync('swift', ['build', '--help'], {
    cwd: root,
    signal,
    timeoutMs: 10_000,
    declareFor: context,
  });
  signal?.throwIfAborted();
  const flag = prefixMapping ? '--enable-build-cache-prefix-mapping' : '--disable-build-cache-prefix-mapping';
  return Boolean(help && ['--enable-build-caching', '--build-cache-path ', flag].every((arg) => help.includes(arg)));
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
  if (optimizations?.compilationCache !== true || optimizations.swiftCompilationCache === false) {
    await build([]);
    return false;
  }
  const signal = runCancellationSignal(context) ?? context.signal;
  const mapPrefixes = optimizations?.prefixMapping !== false;
  const prefixMapping = mapPrefixes ? '--enable-build-cache-prefix-mapping' : '--disable-build-cache-prefix-mapping';
  if (!(await swiftpmSupportsCompilationCache(context, root, mapPrefixes, signal))) {
    await build([]);
    return false;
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
      await build(['--enable-build-caching', '--build-cache-path', dir, prefixMapping], (line) => {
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
