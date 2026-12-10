import { join } from 'node:path';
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

export async function compileSwiftpm({
  context,
  root,
  cacheHome = context.home,
  optimizations,
  note,
  build,
}: {
  context: StimContext;
  root: string;
  cacheHome?: string;
  optimizations?: Optimizations['ios'] | null;
  note: (line: string) => void;
  build: (args: string[], onLine?: (line: string) => void) => Promise<unknown>;
}): Promise<void> {
  if (optimizations?.compilationCache === false || optimizations?.swiftCompilationCache === false) {
    await build([]);
    return;
  }
  const signal = runCancellationSignal(context) ?? context.signal;
  // SwiftPM before 6.5 has no build-cache options, even when swiftc itself can cache jobs.
  const help = await getExecutor().runFileQuietAsync('swift', ['build', '--help'], {
    cwd: root,
    signal,
    timeoutMs: 10_000,
    declareFor: context,
  });
  signal.throwIfAborted();
  const prefixMapping =
    optimizations?.prefixMapping === false
      ? '--disable-build-cache-prefix-mapping'
      : '--enable-build-cache-prefix-mapping';
  if (!help || !['--enable-build-caching', '--build-cache-path ', prefixMapping].every((arg) => help.includes(arg))) {
    await build([]);
    return;
  }

  const dir = sharedCompilationCache(cacheHome);
  const manifest = join(cacheHome, 'caches.json');
  const shared = await shareCompilationCache({ dir, projectRoot: root, platform: 'macos', note, signal });
  if ('failure' in shared) throw Object.assign(new Error(shared.failure.message), shared.failure);
  const { claim } = shared;
  let corruption: string | undefined;
  try {
    try {
      declareSpawnsOn(context, claim);
      register(
        {
          dir,
          registeredBy: root,
          name: 'Xcode compilation cache',
          prune: 'atomic',
          note: 'shared Xcode compilation cache',
        },
        manifest,
      );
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
    const report = await clearCorruptCompilationCache({ dir, line }, root, { platform: 'macos', manifest });
    throw Object.assign(new Error(report.message), report);
  }
}
