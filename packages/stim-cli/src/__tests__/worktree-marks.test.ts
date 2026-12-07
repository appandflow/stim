import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gcMarkFile, readGcMark, worktreeArchiveRoot, type Config } from '@stim-cli/core/state';
import * as worktrees from '../commands/gc/worktrees.ts';
import * as mergeState from '../workspace/merge-state.ts';
import * as gitWorktrees from '../workspace/worktree.ts';
import { saveConfig } from '../workspace/config.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';
import { worktreeMarkObserver } from '../daemon/worktree-marks.ts';
import { markWriter } from '../daemon/marks.ts';
import { testContext } from './_context.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { planWorktrees } from '../stimd/passes/sweep.ts';
import { executeAction } from '../stimd/passes/act.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import * as cacheFiles from '../cache-file.ts';

vi.mock('../workspace/protected-locations.ts', () => ({ isProtectedLocation: () => false }));

let base: string;
let source: string;
let linked: string;
let config: Config;
const day = 86_400_000;
const git = (path: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-C',
      path,
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();
const reading = () => ({ devices: [], simsFailed: false, operation: testContext() });

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-worktree-mark-')));
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  vi.stubEnv('STIM_GC_WORKTREE_GRACE_MINUTES', '60');
  vi.stubEnv('STIM_MAINTENANCE_PROTECT_RECENT_HOURS', '0');
  source = join(base, 'source');
  linked = join(base, 'linked');
  mkdirSync(source);
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'package.json'), '{}');
  writeFileSync(join(source, '.gitignore'), 'node_modules/\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'initial');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', '-u', 'origin', 'main');
  git(source, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(source, 'worktree', 'add', '-q', '-b', 'feature', linked);
  config = { projects: { [linked]: {} }, repos: {}, maintenance: { autoDiscover: false } };
  saveConfig(config);
  recordWorkspaceUse(linked, new Date(Date.now() - 10 * day));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const observe = () =>
  worktrees.collectWorktreeSweep({
    idle: false,
    olderThan: null,
    now: Date.now(),
    refresh: false,
    operation: testContext(),
    onObservation: worktreeMarkObserver(config, reading()),
  });

test('the existing read-only worktree inventory publishes no mark without its normal observer', async () => {
  finished();
  await worktrees.collectWorktreeSweep({
    idle: false,
    olderThan: null,
    now: Date.now(),
    refresh: false,
    operation: testContext(),
  });
  expect(readGcMark(linked)).toBeNull();
});

function finished() {
  writeFileSync(join(linked, 'feature.txt'), 'feature');
  git(linked, 'add', '-A');
  git(linked, 'commit', '-q', '-m', 'feature');
  git(source, 'merge', '-q', '--no-ff', 'feature', '-m', 'merged');
  git(source, 'push', '-q', 'origin', 'main');
}

test('saves a clean finished worktree still inside normal grace with its keep reason', async () => {
  finished();
  await observe();
  expect(readGcMark(linked)?.worktree).toMatchObject({
    clean: true,
    finished: { reason: 'merged into origin/main' },
    keep: { code: 'recent-activity' },
  });
});

test('records actual dirty work separately from archive eligibility', async () => {
  finished();
  writeFileSync(join(linked, 'feature.txt'), 'uncommitted');
  await observe();
  expect(readGcMark(linked)?.worktree?.clean).toBe(false);
});

test('records an empty branch', async () => {
  await observe();
  expect(readGcMark(linked)?.worktree?.emptyBranch).toBe(true);
});

test('new actual Git finish activity advances only the worktree observation of a previously dormant mark', async () => {
  await observe();
  const previous = readGcMark(linked);
  if (!previous?.worktree) throw new Error('fixture observation missing');
  const outputAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const worktreeAt = new Date(Date.now() - 60 * 60_000).toISOString();
  writeFileSync(
    gcMarkFile(linked),
    JSON.stringify({
      ...previous,
      markedAt: outputAt,
      lastActivityAt: new Date(Date.now() - 10 * day).toISOString(),
      worktree: { ...previous.worktree, markedAt: worktreeAt },
    }),
  );

  finished();
  await observe();

  expect(readGcMark(linked)?.markedAt).toBe(outputAt);
  expect(readGcMark(linked)?.lastActivityAt).toBe(new Date(Date.now() - 10 * day).toISOString());
  expect(readGcMark(linked)?.worktree?.markedAt).not.toBe(worktreeAt);
  expect(readGcMark(linked)?.worktree?.finished).toMatchObject({ reason: 'merged into origin/main' });
});

test('an output-only mark write keeps the worktree generation, while malformed optional worktree data leaves output marks valid', async () => {
  finished();
  await observe();
  const original = readGcMark(linked);
  writeFileSync(
    gcMarkFile(linked),
    JSON.stringify({ ...original, worktree: { ...original?.worktree, clean: 'unknown' } }),
  );
  expect(readGcMark(linked)).toMatchObject({ markedAt: original?.markedAt, candidates: original?.candidates });
  expect(readGcMark(linked)?.worktree).toBeUndefined();
  writeFileSync(gcMarkFile(linked), JSON.stringify({ ...original, dirtyAt: new Date(Date.now() + 1).toISOString() }));
  const at = Date.now() + 2;
  await markWriter(config)({ path: linked, at, lastActivityAt: null, kept: null });
  expect(readGcMark(linked)?.worktree?.markedAt).toBe(original?.worktree?.markedAt);
});

test('malformed optional worktree evidence leaves the existing output mark readable', async () => {
  await observe();
  const mark = readGcMark(linked);
  if (!mark) throw new Error('fixture mark missing');
  writeFileSync(gcMarkFile(linked), JSON.stringify({ ...mark, worktree: { ...mark.worktree, clean: 'unknown' } }));
  expect(readGcMark(linked)).toEqual({ ...mark, worktree: undefined });
});

test('a registered nested app saves worktree-only evidence on its Git holder', async () => {
  const app = join(linked, 'apps', 'mobile');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'package.json'), '{}');
  finished();
  config.projects = { [app]: {} };
  saveConfig(config);
  recordWorkspaceUse(app, new Date(Date.now() - 10 * day));
  await observe();
  const mark = readGcMark(linked);
  expect(mark?.dependencies).toBeUndefined();
  expect(mark?.candidates.some(({ kind }) => kind === 'cargo-target')).toBe(false);
  expect(mark?.worktree?.clean).toBe(true);
}, 20_000);

const normalPlan = (idleDays: number | null = null) =>
  planWorktrees({
    protectedRoot: '',
    pinned: () => false,
    now: Date.now(),
    refresh: false,
    operation: testContext(),
    deviceActivity: async () => [],
    idleDays,
    onObservation: worktreeMarkObserver(config, reading()),
    normalMarks: true,
  });

const normalRemove = async (plan: Awaited<ReturnType<typeof normalPlan>>) => {
  const action = plan.actions.find(({ target }) => target === linked);
  if (!action) throw new Error('fixture worktree removal action missing');
  return executeAction(action, {
    settings: resolveMaintenanceSettings(config),
    protectedRoot: '',
    background: true,
    worktreeSweep: plan.sweep,
    operation: testContext(),
    normalWorktreeMarks: true,
  });
};

describe('normal saved worktree reconciliation', () => {
  test(
    'publishes a missing generation before a current clean finished removal',
    async () => {
      finished();
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      expect(readGcMark(linked)).toBeNull();
      const plan = await normalPlan();
      expect(readGcMark(linked)?.worktree).toMatchObject({
        clean: true,
        finished: { reason: 'merged into origin/main' },
      });
      expect((await normalRemove(plan)).status).toBe('done');
      expect(existsSync(linked)).toBe(false);
    },
    process.platform === 'win32' ? 60_000 : 20_000,
  );

  test('keeps a clean finished removal when generation publication fails', async () => {
    finished();
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    vi.spyOn(cacheFiles, 'writeCacheFile').mockImplementation(() => {});
    const plan = await normalPlan();
    expect(readGcMark(linked)).toBeNull();
    expect((await normalRemove(plan)).status).toBe('kept');
    expect(existsSync(join(linked, 'feature.txt'))).toBe(true);
  }, 20_000);

  test.each(['expired', 'dirty', 'device', 'membership', 'recorded-member', 'scope', 'head'] as const)(
    'preserves a planned worktree when current %s proof changes before removal',
    async (change) => {
      const app = join(linked, 'apps', 'mobile');
      if (change === 'membership' || change === 'recorded-member') {
        mkdirSync(app, { recursive: true });
        writeFileSync(join(app, 'package.json'), '{}');
      }
      finished();
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      const plan = await normalPlan();
      const mark = readGcMark(linked);
      if (!mark?.worktree) throw new Error('fixture worktree mark missing');
      if (change === 'expired') vi.setSystemTime(Date.now() + 2 * day);
      else if (change === 'dirty') {
        vi.setSystemTime(Date.now() + 20 * 60_000);
        mark.dirtyAt = new Date().toISOString();
        writeFileSync(gcMarkFile(linked), JSON.stringify(mark));
      } else if (change === 'device') {
        mark.device++;
        writeFileSync(gcMarkFile(linked), JSON.stringify(mark));
      } else if (change === 'membership' || change === 'recorded-member') {
        if (change === 'membership') {
          config.projects[app] = {};
          saveConfig(config);
        }
        recordWorkspaceUse(app, new Date());
      } else if (change === 'scope') {
        config.projects = {};
        saveConfig(config);
        rmSync(workspaceDir(linked), { recursive: true, force: true });
      } else {
        writeFileSync(join(linked, 'feature.txt'), 'new commit after selection');
        git(linked, 'add', '-A');
        git(linked, 'commit', '-q', '-m', 'new HEAD');
      }
      expect((await normalRemove(plan)).status).toBe(change === 'head' ? 'failed' : 'kept');
      expect(existsSync(join(linked, 'feature.txt'))).toBe(true);
    },
    20_000,
  );

  test('removes an unregistered discovered plain Node worktree with current finished evidence', async () => {
    config.projects = {};
    config.maintenance = { autoDiscover: false, managedFolders: [base] };
    saveConfig(config);
    rmSync(workspaceDir(linked), { recursive: true, force: true });
    writeFileSync(join(linked, 'package.json'), JSON.stringify({ name: 'cli' }));
    finished();
    vi.setSystemTime(Date.now() + 10 * day);
    const plan = await normalPlan();
    expect(readGcMark(linked)?.worktree?.finished).toBeTruthy();
    expect((await normalRemove(plan)).status).toBe('done');
    expect(existsSync(linked)).toBe(false);
  }, 20_000);

  test('uses current planner holder facts once for nested-app shortlisting', async () => {
    const roots = [linked];
    for (let i = 1; i < 3; i++) {
      const root = join(base, `linked-${i}`);
      git(source, 'worktree', 'add', '-q', '-b', `feature-${i}`, root);
      roots.push(root);
    }
    config.projects = {};
    rmSync(workspaceDir(linked), { recursive: true, force: true });
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    for (const root of roots) {
      const app = join(root, 'apps', 'mobile');
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, 'package.json'), '{}');
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'unfinished app');
      git(root, 'push', '-q', '-u', 'origin', 'HEAD');
      config.projects[app] = {};
      recordWorkspaceUse(app, new Date(Date.now() - 10 * day));
    }
    saveConfig(config);
    await observe();
    for (const root of roots) expect(readGcMark(root)?.worktree?.finished).toBeNull();
    const holder = vi.spyOn(gitWorktrees, 'resolveSourceCheckoutAsync');
    const plan = await normalPlan();
    expect(plan.actions).toEqual([]);
    expect(holder.mock.calls.filter(([, options]) => options?.cache === false).length).toBeLessThanOrEqual(
      roots.length,
    );
  }, 30_000);

  test('defers external completion of a fresh unfinished generation without rewriting it, then refreshes when due', async () => {
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    writeFileSync(join(linked, 'feature.txt'), 'feature');
    git(linked, 'add', '-A');
    git(linked, 'commit', '-q', '-m', 'feature');
    git(linked, 'push', '-q', '-u', 'origin', 'feature');
    await observe();
    expect(readGcMark(linked)?.worktree).toMatchObject({ clean: true, finished: null, emptyBranch: false });
    const before = readFileSync(gcMarkFile(linked), 'utf8');
    git(source, 'merge', '-q', '--no-ff', 'feature', '-m', 'merged externally');
    git(source, 'push', '-q', 'origin', 'main');
    const merge = vi.spyOn(mergeState, 'mergeStateAsync');
    const markModule = await import('../daemon/worktree-marks.ts');
    const publish = vi.fn<ReturnType<typeof worktreeMarkObserver>>(async () => {});
    const producer = vi.spyOn(markModule, 'worktreeMarkObserver').mockReturnValue(publish);
    const plan = await normalPlan();
    expect(plan.actions).toEqual([]);
    expect(merge).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(readFileSync(gcMarkFile(linked), 'utf8')).toBe(before);
    producer.mockRestore();
    expect(existsSync(linked)).toBe(true);
    vi.setSystemTime(Date.now() + 2 * day);
    const refreshed = await normalPlan();
    expect(readGcMark(linked)?.worktree?.finished).not.toBeNull();
    expect((await normalRemove(refreshed)).status).toBe('done');
    expect(existsSync(linked)).toBe(false);
  }, 20_000);

  test.each(['empty', 'pushed-idle'] as const)(
    'preserves the existing %s path without saved publication',
    async (mode) => {
      if (mode === 'pushed-idle') {
        writeFileSync(join(linked, 'feature.txt'), 'feature');
        git(linked, 'add', '-A');
        git(linked, 'commit', '-q', '-m', 'feature');
        git(linked, 'push', '-q', '-u', 'origin', 'feature');
        config.maintenance = { autoDiscover: false, removeIdleWorktrees: true };
        saveConfig(config);
      }
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      vi.spyOn(cacheFiles, 'writeCacheFile').mockImplementation(() => {});
      const plan = await normalPlan(mode === 'pushed-idle' ? 1 : null);
      expect(readGcMark(linked)).toBeNull();
      expect((await normalRemove(plan)).status).toBe('done');
      expect(existsSync(linked)).toBe(false);
    },
    20_000,
  );

  describe.skipIf(process.platform === 'win32')('POSIX archive tooling', () => {
    test('preserves the existing dirty-archive path without saved publication', async () => {
      vi.stubEnv('STIM_ARCHIVE_ENABLED', 'true');
      finished();
      writeFileSync(join(linked, 'loose.txt'), 'preserve this edit');
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      vi.spyOn(cacheFiles, 'writeCacheFile').mockImplementation(() => {});
      const plan = await normalPlan();
      expect(readGcMark(linked)).toBeNull();
      expect((await normalRemove(plan)).status).toBe('done');
      expect(existsSync(linked)).toBe(false);
      const archive = readdirSync(worktreeArchiveRoot(), { recursive: true })
        .map(String)
        .find((file) => file.endsWith('untracked.tar'));
      if (!archive) throw new Error('fixture archive missing');
      expect(
        execFileSync('tar', ['-xOf', join(worktreeArchiveRoot(), archive), 'loose.txt'], { encoding: 'utf8' }),
      ).toBe('preserve this edit');
    }, 20_000);
  });
});
