import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withAmbientContext } from '@stim-cli/core';
import { afterEach, describe, expect, it } from 'vitest';
import { runProcessOperation } from '../cli-operation.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { withCliOperationCache } from '../operation-cache.ts';
import { forgetGitReads } from '../workspace/git-reads.ts';
import { gitPath } from '../workspace/git-read.ts';
import { projectSettingsContext, projectSettingsContextAsync } from '../workspace/settings.ts';
import { gitCommonDir, gitCommonDirAsync, repoRoot, repoRootAsync } from '../workspace/worktree.ts';
import { testContext } from './_context.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => resetExecutor());

describe('operation-scoped git rev-parse memoization', () => {
  it('deduplicates sync-then-async and concurrent git-common-dir and show-toplevel calls within one context', async () => {
    const syncCalls: string[][] = [];
    const asyncCalls: string[][] = [];
    setExecutor({
      runFileQuiet: (_file, args) => {
        syncCalls.push(args);
        if (args.includes('--git-common-dir')) return '/repo/.git';
        if (args.includes('--show-toplevel')) return '/repo';
        return null;
      },
      runFileAsync: async (_file, args) => {
        asyncCalls.push(args);
        if (args.includes('--git-common-dir')) return '/repo/.git';
        if (args.includes('--show-toplevel')) return '/repo';
        throw new Error('unexpected git call');
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      expect(projectSettingsContext('/repo/app')).toEqual({
        projectPath: '/repo/app',
        gitCommonDir: '/repo/.git',
        repoRoot: '/repo',
      });
      expect(await projectSettingsContextAsync('/repo/app', undefined, { env: context.env })).toEqual({
        projectPath: '/repo/app',
        gitCommonDir: '/repo/.git',
        repoRoot: '/repo',
      });
      expect(await gitPath('/repo/app', ['--path-format=absolute', '--git-common-dir'], context.env)).toBe(
        '/repo/.git',
      );
      expect(await gitPath('/repo/app', ['--show-toplevel'], context.env)).toBe('/repo');
      expect(await gitCommonDirAsync('/repo/app', { env: context.env })).toBe('/repo/.git');
    });

    expect(syncCalls).toHaveLength(2);
    expect(asyncCalls).toHaveLength(0);
  });

  it('shares sync and async git rev-parse results across CLI pre-check and runProcessOperation', async () => {
    const syncCalls: string[][] = [];
    const asyncCalls: string[][] = [];
    setExecutor({
      runFileQuiet: (_file, args) => {
        syncCalls.push(args);
        if (args.includes('--git-common-dir')) return '/repo/.git';
        if (args.includes('--show-toplevel')) return '/repo';
        return null;
      },
      runFileAsync: async (_file, args) => {
        asyncCalls.push(args);
        if (args.includes('--git-common-dir')) return '/repo/.git';
        if (args.includes('--show-toplevel')) return '/repo';
        throw new Error('unexpected git call');
      },
    });

    await withCliOperationCache(async () => {
      expect(gitCommonDir('/repo/app')).toBe('/repo/.git');
      expect(repoRoot('/repo/app')).toBe('/repo');
      const { value } = await runProcessOperation('/repo/app', (operation) =>
        projectSettingsContextAsync('/repo/app', undefined, { env: operation.env, signal: operation.signal }),
      );
      expect(value).toEqual({ projectPath: '/repo/app', gitCommonDir: '/repo/.git', repoRoot: '/repo' });
    });

    expect(syncCalls).toHaveLength(2);
    expect(asyncCalls).toHaveLength(0);
  });

  it('shares an in-flight async git rev-parse call and isolates a cancelled caller from another waiter', async () => {
    const gate = deferred<string>();
    const signals: (AbortSignal | undefined)[] = [];
    let calls = 0;
    setExecutor({
      runFileAsync: (_file, _args, opts) => {
        calls++;
        signals.push(opts.signal);
        return gate.promise;
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      const cancelled = new AbortController();
      const kept = new AbortController();

      const first = repoRootAsync('/repo/app', { signal: cancelled.signal });
      const second = repoRootAsync('/repo/app', { signal: kept.signal });

      expect(calls).toBe(1);
      cancelled.abort(new Error('caller cancelled'));
      await expect(first).rejects.toThrow('caller cancelled');
      expect(signals[0]?.aborted).toBe(false);

      gate.resolve('/repo');
      expect(await second).toBe('/repo');
      expect(repoRoot('/repo/app')).toBe('/repo');
      expect(calls).toBe(1);
    });
  });

  it('cancels and evicts an in-flight git rev-parse when its sole caller aborts', async () => {
    let calls = 0;
    const aborted: boolean[] = [];
    setExecutor({
      runFileAsync: (_file, _args, opts) => {
        calls++;
        if (calls === 1) {
          return new Promise<string>((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
              aborted.push(true);
              reject(opts.signal?.reason);
            });
          });
        }
        return Promise.resolve('/repo');
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      const controller = new AbortController();
      const first = repoRootAsync('/repo/app', { signal: controller.signal });
      controller.abort(new Error('aborted'));
      await expect(first).rejects.toThrow('aborted');
      expect(aborted).toEqual([true]);

      expect(await repoRootAsync('/repo/app')).toBe('/repo');
      expect(calls).toBe(2);
    });
  });

  it('keeps separate StimContexts, different repos, different git env, cache:false, and forgotten scopes isolated', async () => {
    let calls = 0;
    setExecutor({
      runFileAsync: async (_file, args, opts) => {
        calls++;
        if (opts.env?.GIT_DIR) return `${opts.env.GIT_DIR}/top`;
        if (args.includes('--show-toplevel')) return `${opts.cwd}/top-${calls}`;
        return `${opts.cwd}/.git-${calls}`;
      },
    });

    const first = testContext();
    const second = testContext();

    const firstAnswer = await withAmbientContext(first, async () => {
      const a = await repoRootAsync('/repo-a');
      const b = await repoRootAsync('/repo-b');
      const customEnv = await repoRootAsync('/repo-a', { env: { ...first.env, GIT_DIR: '/override' } });
      expect(await repoRootAsync('/repo-a')).toBe(a);
      expect(b).not.toBe(a);
      expect(customEnv).toBe('/override/top');
      const uncached = await repoRootAsync('/repo-a', { cache: false });
      expect(uncached).not.toBe(a);
      forgetGitReads(first);
      const afterForget = await repoRootAsync('/repo-a');
      expect(afterForget).not.toBe(a);
      return afterForget;
    });

    const secondAnswer = await withAmbientContext(second, () => repoRootAsync('/repo-a'));
    expect(secondAnswer).not.toBe(firstAnswer);
    expect(calls).toBe(6);
  });

  it('does not permanently cache git timeouts so a subsequent retry succeeds', async () => {
    let calls = 0;
    setExecutor({
      runFileAsync: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        return '/repo';
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      expect(await repoRootAsync('/repo')).toBeNull();
      expect(await repoRootAsync('/repo')).toBe('/repo');
      expect(await repoRootAsync('/repo')).toBe('/repo');
    });
    expect(calls).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('deduplicates symlinked paths resolving to the same directory', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-git-revparse-cache-')));
    const target = join(dir, 'real');
    const link = join(dir, 'link');
    mkdirSync(target);
    symlinkSync(target, link);
    let calls = 0;
    setExecutor({
      runFileAsync: async () => {
        calls++;
        return target;
      },
    });

    try {
      await withAmbientContext(testContext(), async () => {
        expect(await repoRootAsync(target)).toBe(target);
        expect(await repoRootAsync(link)).toBe(target);
      });
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
