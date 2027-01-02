import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { withAmbientContext } from '@stim-cli/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

function native(path: string): string {
  return sep === '/' ? path : path.replaceAll('/', sep);
}

let tempRoot: string;
let repoDir: string;
let repoAppDir: string;
let otherRepoDir: string;
let commonDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'stim-git-revparse-cache-'));
  repoDir = join(tempRoot, 'repo');
  repoAppDir = join(repoDir, 'app');
  otherRepoDir = join(tempRoot, 'repo-b');
  commonDir = join(repoDir, '.git');
  mkdirSync(repoAppDir, { recursive: true });
  mkdirSync(otherRepoDir, { recursive: true });
});

afterEach(() => {
  resetExecutor();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('operation-scoped git rev-parse memoization', () => {
  it('deduplicates sync-then-async and concurrent git-common-dir and show-toplevel calls within one context', async () => {
    const syncCalls: string[][] = [];
    const asyncCalls: string[][] = [];
    setExecutor({
      runFileQuiet: (_file, args) => {
        syncCalls.push(args);
        if (args.includes('--git-common-dir')) return commonDir;
        if (args.includes('--show-toplevel')) return repoDir;
        return null;
      },
      runFileAsync: async (_file, args) => {
        asyncCalls.push(args);
        if (args.includes('--git-common-dir')) return commonDir;
        if (args.includes('--show-toplevel')) return repoDir;
        throw new Error('unexpected git call');
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      expect(projectSettingsContext(repoAppDir)).toEqual({
        projectPath: repoAppDir,
        gitCommonDir: native(commonDir),
        repoRoot: native(repoDir),
      });
      expect(await projectSettingsContextAsync(repoAppDir, undefined, { env: context.env })).toEqual({
        projectPath: repoAppDir,
        gitCommonDir: native(commonDir),
        repoRoot: native(repoDir),
      });
      expect(await gitPath(repoAppDir, ['--path-format=absolute', '--git-common-dir'], context.env)).toBe(
        native(commonDir),
      );
      expect(await gitPath(repoAppDir, ['--show-toplevel'], context.env)).toBe(native(repoDir));
      expect(await gitCommonDirAsync(repoAppDir, { env: context.env })).toBe(native(commonDir));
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
        if (args.includes('--git-common-dir')) return commonDir;
        if (args.includes('--show-toplevel')) return repoDir;
        return null;
      },
      runFileAsync: async (_file, args) => {
        asyncCalls.push(args);
        if (args.includes('--git-common-dir')) return commonDir;
        if (args.includes('--show-toplevel')) return repoDir;
        throw new Error('unexpected git call');
      },
    });

    await withCliOperationCache(async () => {
      expect(gitCommonDir(repoAppDir)).toBe(native(commonDir));
      expect(repoRoot(repoAppDir)).toBe(native(repoDir));
      const { value } = await runProcessOperation(repoAppDir, (operation) =>
        projectSettingsContextAsync(repoAppDir, undefined, { env: operation.env, signal: operation.signal }),
      );
      expect(value).toEqual({
        projectPath: repoAppDir,
        gitCommonDir: native(commonDir),
        repoRoot: native(repoDir),
      });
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

      const first = repoRootAsync(repoAppDir, { signal: cancelled.signal });
      const second = repoRootAsync(repoAppDir, { signal: kept.signal });

      expect(calls).toBe(1);
      cancelled.abort(new Error('caller cancelled'));
      await expect(first).rejects.toThrow('caller cancelled');
      expect(signals[0]?.aborted).toBe(false);

      gate.resolve(repoDir);
      expect(await second).toBe(native(repoDir));
      expect(repoRoot(repoAppDir)).toBe(native(repoDir));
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
        return Promise.resolve(repoDir);
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      const controller = new AbortController();
      const first = repoRootAsync(repoAppDir, { signal: controller.signal });
      controller.abort(new Error('aborted'));
      await expect(first).rejects.toThrow('aborted');
      expect(aborted).toEqual([true]);

      expect(await repoRootAsync(repoAppDir)).toBe(native(repoDir));
      expect(calls).toBe(2);
    });
  });

  it('keeps separate StimContexts, different repos, different git env, cache:false, and forgotten scopes isolated', async () => {
    const overrideDir = join(tempRoot, 'override');
    let calls = 0;
    setExecutor({
      runFileAsync: async (_file, args, opts) => {
        calls++;
        if (opts.env?.GIT_DIR) return join(opts.env.GIT_DIR, 'top');
        if (args.includes('--show-toplevel')) return `${opts.cwd ?? ''}${sep}top-${calls}`;
        return `${opts.cwd ?? ''}${sep}.git-${calls}`;
      },
    });

    const first = testContext();
    const second = testContext();

    const firstAnswer = await withAmbientContext(first, async () => {
      const a = await repoRootAsync(repoAppDir);
      const b = await repoRootAsync(otherRepoDir);
      const customEnv = await repoRootAsync(repoAppDir, { env: { ...first.env, GIT_DIR: overrideDir } });
      expect(await repoRootAsync(repoAppDir)).toBe(a);
      expect(b).not.toBe(a);
      expect(customEnv).toBe(native(join(overrideDir, 'top')));
      const uncached = await repoRootAsync(repoAppDir, { cache: false });
      expect(uncached).not.toBe(a);
      forgetGitReads(first);
      const afterForget = await repoRootAsync(repoAppDir);
      expect(afterForget).not.toBe(a);
      return afterForget;
    });

    const secondAnswer = await withAmbientContext(second, () => repoRootAsync(repoAppDir));
    expect(secondAnswer).not.toBe(firstAnswer);
    expect(calls).toBe(6);
  });

  it('does not cache git timeouts or transient non-timeout failures so retries succeed', async () => {
    let calls = 0;
    setExecutor({
      runFileAsync: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        if (calls === 2) throw Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
        return repoDir;
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      expect(await repoRootAsync(repoDir)).toBeNull();
      expect(await repoRootAsync(repoDir)).toBeNull();
      expect(await repoRootAsync(repoDir)).toBe(native(repoDir));
      expect(await repoRootAsync(repoDir)).toBe(native(repoDir));
    });
    expect(calls).toBe(3);
  });

  it('does not alias a missing-parent path to its parent directory', async () => {
    const missingParent = `${repoDir}${sep}missing-dir${sep}..`;
    const calls: string[] = [];
    setExecutor({
      runFileAsync: async (_file, _args, opts) => {
        calls.push(opts.cwd ?? '');
        if (opts.cwd === repoDir) return repoDir;
        throw Object.assign(new Error('missing cwd'), { code: 'ENOENT' });
      },
    });

    await withAmbientContext(testContext(), async () => {
      expect(await repoRootAsync(repoDir)).toBe(native(repoDir));
      expect(await repoRootAsync(missingParent)).toBeNull();
    });
    expect(calls).toEqual([repoDir, missingParent]);
  });

  it('keys implicit env reads from the ambient environment rather than declareFor.env', async () => {
    const priorGitDir = process.env.GIT_DIR;
    const ambientGitDir = join(tempRoot, 'ambient.git');
    const explicitGitDir = join(tempRoot, 'explicit.git');
    process.env.GIT_DIR = ambientGitDir;
    let calls = 0;
    setExecutor({
      runFileAsync: async (_file, _args, opts) => {
        calls++;
        return opts.env?.GIT_DIR ?? process.env.GIT_DIR ?? '';
      },
    });

    try {
      const context = testContext({ env: { ...process.env, GIT_DIR: explicitGitDir } });
      expect(await repoRootAsync(repoDir, { declareFor: context })).toBe(native(ambientGitDir));
      expect(await repoRootAsync(repoDir, { declareFor: context, env: context.env })).toBe(native(explicitGitDir));
      expect(calls).toBe(2);
    } finally {
      if (priorGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = priorGitDir;
    }
  });

  it('spawns signal-less git rev-parse calls without an abort signal', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    setExecutor({
      runFileAsync: async (_file, _args, opts) => {
        signals.push(opts.signal);
        return repoDir;
      },
    });

    await withAmbientContext(testContext(), async () => {
      expect(await repoRootAsync(repoAppDir)).toBe(native(repoDir));
    });
    expect(signals).toEqual([undefined]);
  });

  it('clears the ambient context cache when forgetGitReads receives no explicit owner', async () => {
    let calls = 0;
    setExecutor({
      runFileAsync: async () => {
        calls++;
        return `${repoDir}${sep}top-${calls}`;
      },
    });

    await withAmbientContext(testContext(), async () => {
      expect(await repoRootAsync(repoAppDir)).toBe(`${repoDir}${sep}top-1`);
      expect(await repoRootAsync(repoAppDir)).toBe(`${repoDir}${sep}top-1`);
      forgetGitReads(undefined);
      expect(await repoRootAsync(repoAppDir)).toBe(`${repoDir}${sep}top-2`);
    });
    expect(calls).toBe(2);
  });

  it('passes inheritEnv:false for explicit env so ambient GIT_WORK_TREE cannot leak into cached reads', async () => {
    const observed: { inheritEnv: boolean | undefined; hasWorkTree: boolean }[] = [];
    const cleanEnv = { ...process.env };
    delete cleanEnv.GIT_WORK_TREE;
    const ambient = testContext({ env: { ...cleanEnv, GIT_WORK_TREE: repoAppDir } });
    setExecutor({
      runFileAsync: async (_file, _args, opts) => {
        observed.push({
          inheritEnv: opts.inheritEnv,
          hasWorkTree: Boolean(opts.env?.GIT_WORK_TREE),
        });
        return opts.inheritEnv === false ? repoDir : repoAppDir;
      },
    });

    await withAmbientContext(ambient, async () => {
      expect(await repoRootAsync(repoAppDir)).toBe(native(repoAppDir));
      expect(await repoRootAsync(repoAppDir, { env: cleanEnv })).toBe(native(repoDir));
      expect(await repoRootAsync(repoAppDir, { env: cleanEnv })).toBe(native(repoDir));
    });
    expect(observed).toEqual([
      { inheritEnv: undefined, hasWorkTree: false },
      { inheritEnv: false, hasWorkTree: false },
    ]);
  });

  it('distinguishes undefined and empty env values in git rev-parse cache keys', async () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.GIT_DIR;
    const calls: (string | undefined)[] = [];
    setExecutor({
      runFileAsync: async (_file, _args, opts) => {
        calls.push(opts.env?.GIT_DIR);
        if (opts.env?.GIT_DIR === '') throw new Error('empty GIT_DIR');
        return repoDir;
      },
    });

    await withAmbientContext(testContext(), async () => {
      expect(await repoRootAsync(repoAppDir, { env: { ...cleanEnv, GIT_DIR: undefined } })).toBe(native(repoDir));
      expect(await repoRootAsync(repoAppDir, { env: { ...cleanEnv, GIT_DIR: '' } })).toBeNull();
    });
    expect(calls).toEqual([undefined, '']);
  });
});
