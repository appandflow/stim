import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearDependency } from '../daemon/dependencies.ts';
import { testContext } from './_context.ts';
import { artifactWorktreesAsync, clearArtifact, collectArtifactsAsync } from '../stimd/passes/artifacts.ts';
import { collectWorktreeSweep } from '../commands/gc/worktrees.ts';
import { saveConfig } from '../workspace/config.ts';

vi.mock('../workspace/protected-locations.ts', async (original) => {
  const real = await original<typeof import('../workspace/protected-locations.ts')>();
  return {
    ...real,
    isProtectedLocation: (path: string) => real.isProtectedLocation(path, { home: homedir(), temps: [] }),
    isTemporaryLocation: (path: string) => real.isTemporaryLocation(path, { home: homedir(), temps: [] }),
  };
});

const day = 86_400_000;

describe('dependencies of a linked worktree only automatic discovery found', () => {
  let base: string;
  let main: string;
  const old = new Date(Date.now() - 3 * day);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() },
    });
  const age = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '.git') age(path);
      utimesSync(path, old, old);
    }
    utimesSync(dir, old, old);
  };
  const worktree = (path: string, name: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    git(main, 'worktree', 'add', '-q', '-b', name, path);
    const gitdir = git(path, 'rev-parse', '--absolute-git-dir').trim();
    age(path);
    for (const file of ['index', 'HEAD', join('logs', 'HEAD')]) utimesSync(join(gitdir, file), old, old);
    return realpathSync(path);
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-auto-deps-')));
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('STIM_HOME', '');
    main = join(base, 'dev', 'main');
    mkdirSync(main, { recursive: true });
    mkdirSync(join(base, 'home'));
    writeFileSync(join(main, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    git(main, 'init', '-q', '-b', 'main');
    git(base, 'init', '-q', '--bare', '-b', 'main', join(base, 'remote.git'));
    git(main, 'remote', 'add', 'origin', join(base, 'remote.git'));
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'push', '-q', '-u', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');
    saveConfig({ version: 2, projects: { [main]: {} }, repos: {}, maintenance: { autoDiscover: true } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  describe('the artifact and dependency route', () => {
    const operation = () => testContext({ env: {} });
    const siblingWorktree = (at = 'feature-wt') => {
      const found = worktree(join(base, 'dev', at), 'feature');
      mkdirSync(join(found, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(found, 'node_modules', '.bin', 'tool'), '#!/bin/sh\n');
      age(found);
      return { found, modules: join(found, 'node_modules') };
    };
    const { signal } = new AbortController();
    const collectOptions = { now: Date.now(), windowMs: 0, protectedRoot: '', pinned: () => false };
    const candidates = async () => collectArtifactsAsync('dependencies', collectOptions, signal, operation());
    const clear = async (modules: string, shared?: ReturnType<typeof operation>) => {
      return clearArtifact(
        { kind: 'would-delete-dependencies', target: modules, bytes: 0, reason: 'test' },
        'dependencies',
        {
          windowMs: 0,
          protectedRoot: '',
          pinned: () => false,
          worktrees: await artifactWorktreesAsync(signal, shared),
          ...(shared ? { operation: shared } : {}),
        },
      );
    };

    const autoConfig = (maintenance: Record<string, unknown>) =>
      saveConfig({
        version: 2,
        projects: { [main]: {} },
        repos: {},
        maintenance: { autoDiscover: true, ...maintenance },
      });

    beforeEach(() => autoConfig({ cleanAutoDiscoveredDependencies: true }));

    it('keeps node_modules of a source checkout only auto discovery found while the setting is off', async () => {
      autoConfig({});
      const other = join(base, 'dev', 'other');
      mkdirSync(join(other, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(other, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
      writeFileSync(join(other, '.gitignore'), 'node_modules/\n');
      git(other, 'init', '-q', '-b', 'main');
      git(other, 'add', '-A');
      git(other, 'commit', '-q', '-m', 'init');
      age(other);
      const modules = join(other, 'node_modules');
      const found = await collectArtifactsAsync(
        'dependencies',
        { ...collectOptions, source: true },
        signal,
        operation(),
      );
      expect(found.skips).toContainEqual({
        target: modules,
        reason: expect.stringContaining('maintenance.cleanAutoDiscoveredDependencies'),
      });
    });

    it('takes node_modules of a dirty linked worktree inside its registered checkout while the setting is off', async () => {
      autoConfig({});
      const { found, modules } = siblingWorktree(join('main', '.worktrees', 'feature-wt'));
      writeFileSync(join(found, 'draft.ts'), 'uncommitted\n');
      age(found);
      expect((await candidates()).candidates.map((entry) => entry.path)).toEqual([modules]);
    });

    it('never removes a finished linked worktree inside its registered checkout', async () => {
      autoConfig({});
      const { found } = siblingWorktree(join('main', '.worktrees', 'done'));
      const sweep = await collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), refresh: false });
      expect(sweep.worktrees.find((entry) => entry.path === found)).toMatchObject({
        skipCode: 'not-registered',
        skipped: expect.stringContaining('never removes it'),
      });
    });

    it('takes node_modules of a finished linked worktree in a home dot-folder and never removes the worktree', async () => {
      autoConfig({});
      const found = worktree(join(base, 'home', '.tool', 'worktrees', 'feature'), 'tool-feature');
      const modules = join(found, 'node_modules');
      mkdirSync(join(modules, '.bin'), { recursive: true });
      age(found);
      expect((await candidates()).candidates.map((entry) => entry.path)).toEqual([modules]);
      const sweep = await collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), refresh: false });
      expect(sweep.worktrees.find((entry) => entry.path === found)).toMatchObject({
        skipCode: 'not-registered',
        skipped: expect.stringContaining('never removes it'),
      });
    });

    it('collects and clears node_modules', async () => {
      const { modules } = siblingWorktree();
      const found = await candidates();
      expect(found.candidates.map((entry) => entry.path)).toEqual([modules]);
      expect(await clear(modules)).toMatchObject({ status: 'done' });
      expect(existsSync(modules)).toBe(false);
    });

    describe('through clearDependency, whose final recheck is the idleness evidence', () => {
      const clearThroughRecheck = async () => {
        const { modules } = siblingWorktree();
        const shared = operation();
        const planned = await collectArtifactsAsync('dependencies', collectOptions, signal, shared);
        const [candidate] = planned.candidates;
        if (!candidate) throw new Error('no dependency candidate');
        const outcome = await clearDependency(
          {
            candidate,
            source: false,
            workspace: candidate.keys[0] ?? candidate.worktree,
            bytes: null,
            privateBytes: null,
          },
          day,
          '',
          await artifactWorktreesAsync(signal, shared),
          'test',
          shared,
          false,
        );
        return { outcome, modules };
      };

      it('clears it after the final recheck', async () => {
        const { outcome, modules } = await clearThroughRecheck();
        expect(outcome).toMatchObject({ status: 'done' });
        expect(existsSync(modules)).toBe(false);
      });
    });
  });
});
