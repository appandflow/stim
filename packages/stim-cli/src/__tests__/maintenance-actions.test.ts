import { runMaintenanceAtLevel } from '../stimd/passes/level-run.ts';
import * as daemonPasses from '../daemon/passes.ts';
import { execSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCacheRoot, metroCacheRoot } from '@stim-cli/core';
import {
  gcLogFile,
  maintenanceDir,
  maintenanceStateFile,
  isGcLogRecord,
  readGcLog,
  readMaintenanceState,
  sharedCompilationCache,
  type MaintenanceAction,
  type NdjsonRecord,
} from '@stim-cli/core/state';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import * as gcDevices from '../commands/gc/devices.ts';
import { recordGcResult } from '../commands/gc/results.ts';
import * as fsUtil from '../fs-util.ts';
import * as gcWorkspaceOutputs from '../commands/gc/workspaces.ts';
import { maintenanceItem } from '../commands/gc/log.ts';
import * as gcWorktrees from '../commands/gc/worktrees.ts';
import * as ios from '../devices/ios.ts';
import { parkSim, readParked } from '../devices/sim-pool.ts';
import { register, readManifest } from '../cache/cache-manifest.ts';
import { pruneCache } from '../cache/caches.ts';
import { cacheClaimRoot } from '../cache/cache-claim.ts';
import { executeAction, type ActContext } from '../stimd/passes/act.ts';
import * as maintenanceActions from '../stimd/passes/act.ts';
import * as maintenancePreview from '../stimd/passes/preview.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import * as measurements from '../stimd/passes/measure.ts';
import { cacheEntryProtection } from '../stimd/passes/protect.ts';
import * as runtimes from '../stimd/passes/runtimes.ts';
import { runMaintenance } from '../stimd/passes/run.ts';
import { maintenanceStatus, maintenanceLine } from '../stimd/passes/status.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import * as inUse from '../workspace/in-use.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import { recordWorkspaceUse, writeWorkspaceState } from '../workspace/workspace-state.ts';
import { liveClaimOwner, plantClaim } from './_factories.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

const initialCwd = process.cwd();
let home: string;
let projects: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-maintenance-actions-')));
  projects = realpathSync(mkdtempSync(join(tmpdir(), 'stim-maintenance-projects-')));
  process.env.STIM_HOME = home;
  process.env.STIM_DAEMON = 'on';
  process.env.STIM_GC_WORKTREE_GRACE_MINUTES = '0';
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const real = getExecutor();
  setExecutor({
    ...real,
    runFile: (file, args, opts) => (file === 'du' || file === 'git' ? real.runFile(file, args, opts) : ''),
    runFileQuiet: (file, args, opts) => (file === 'git' ? real.runFileQuiet(file, args, opts) : null),
    findExecutable: (name) => (name === 'gh' ? null : real.findExecutable(name)),
    spawn: () => {
      throw new Error('unexpected spawn');
    },
  });
  saveConfig({ version: 2, projects: {}, repos: {} });
  vi.spyOn(measurements, 'measurePressure').mockReturnValue({
    disk: [{ volume: '/', freeMb: 500 * 1024 }],
    memory: { level: 'normal', availableBytes: null, pressured: false },
    warningSince: null,
  });
  vi.spyOn(measurements, 'sizeScanDeferred').mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.chdir(initialCwd);
  resetExecutor();
  rmSync(home, { recursive: true, force: true });
  rmSync(projects, { recursive: true, force: true });
  for (const key of Object.keys(process.env))
    if (key.startsWith('STIM_MAINTENANCE') || key.startsWith('STIM_CACHES_') || key.startsWith('STIM_DISK_'))
      delete process.env[key];
  delete process.env.STIM_HOME;
  delete process.env.STIM_GC_WORKTREE_GRACE_MINUTES;
  process.env.STIM_DAEMON = 'off';
  process.exitCode = 0;
});

function ago(days: number): Date {
  return new Date(Date.now() - days * DAY_MS);
}

function cacheEntry(root: string, platform: string, key: string, daysAgo: number): string {
  const dir = join(root, platform, key);
  mkdirSync(join(dir, 'App.app'), { recursive: true });
  writeFileSync(join(dir, 'App.app', 'blob'), 'x'.repeat(MB));
  utimesSync(dir, new Date(), ago(daysAgo));
  return dir;
}

const OUTPUTS = ['derived-data', 'gradle-build'];

function workspace(name: string, { usedDaysAgo = 0, kb = 256 }: { usedDaysAgo?: number; kb?: number } = {}) {
  const root = join(projects, name);
  mkdirSync(root, { recursive: true });
  const dir = ensureWorkspaceStorage(root);
  for (const output of OUTPUTS) {
    mkdirSync(join(dir, output), { recursive: true });
    writeFileSync(join(dir, output, 'blob'), 'x'.repeat(kb * 1024));
  }
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'build-ios.ndjson'), '{}\n');
  utimesSync(join(dir, 'logs', 'build-ios.ndjson'), ago(usedDaysAgo), ago(usedDaysAgo));
  recordWorkspaceUse(root, ago(usedDaysAgo));
  upsertProject(root, { metroPort: 8100 });
  return { root, dir };
}

const hasOutputs = (dir: string) => OUTPUTS.some((output) => existsSync(join(dir, output)));

function records(): NdjsonRecord[] {
  try {
    return readFileSync(gcLogFile(), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as NdjsonRecord);
  } catch {
    return [];
  }
}

function plannedKinds(): string[] {
  return records()
    .filter((record) => record.event === 'maintenance_action')
    .map((record) => String((record.action as { kind: string }).kind));
}

function clearedKinds(): string[] {
  return readGcLog()
    .filter(isGcLogRecord)
    .filter((record) => record.event === 'gc_item' && record.status === 'done')
    .map((record) => String(record.kind));
}

function capFixture() {
  const root = buildCacheRoot();
  const entries = {
    oldest: cacheEntry(root, 'ios', 'k-oldest', 3),
    middle: cacheEntry(root, 'ios', 'k-middle', 2),
    pinnedKey: cacheEntry(root, 'ios', 'k-last-build', 5),
    recent: cacheEntry(root, 'ios', 'k-recent', 0),
  };
  const keeper = join(projects, 'keeper');
  mkdirSync(keeper, { recursive: true });
  upsertProject(keeper, { metroPort: 8100 });
  writeWorkspaceState(keeper, { lastIosBuild: { platform: 'ios', cacheKey: 'k-last-build' } });
  const pinned = workspace('pinned', { usedDaysAgo: 15 });
  writeFileSync(join(pinned.root, '.stim.json'), JSON.stringify({ maintenance: { keep: true } }));
  const spaces = {
    old: workspace('old', { usedDaysAgo: 30 }),
    busy: workspace('busy', { usedDaysAgo: 20 }),
    pinned,
    fresh: workspace('fresh', { usedDaysAgo: 0 }),
  };
  plantClaim(join(workspaceDir(spaces.busy.root), 'native-run.lock'), 'exclusive', liveClaimOwner());
  process.env.STIM_CACHES_BUILD_CACHE_MAX_GB = String(3 / 1024);
  process.env.STIM_MAINTENANCE_WORKSPACE_OUTPUTS_MAX_GB = String(0.4 / 1024);
  process.env.STIM_MAINTENANCE_SWEEP_HOURS = '0';
  process.env.STIM_MAINTENANCE_WORKTREE_CHECK_MINUTES = '1000000';
  process.env.STIM_MAINTENANCE_REMOVE_FINISHED_WORKTREES = 'false';
  return { entries, spaces };
}

test.each<'measure' | 'plan' | 'action'>(['measure', 'plan', 'action'])(
  'maintenance propagates unverified %s cleanup',
  async (stage) => {
    capFixture();
    const failure = new WorkspaceProcessCleanupError([], `${stage} child cleanup is unverified`, 'Inspect the child.');
    const measure = vi.spyOn(measurements, 'measureSizes').mockResolvedValue([]);
    const plan = vi.spyOn(maintenancePreview, 'plannedMaintenance').mockResolvedValue({
      actions: [{ kind: 'would-clear-outputs', target: '/x', bytes: 0, reason: 'test' }],
      blocked: [],
      skips: [],
      byCheck: {},
    });
    const action = vi
      .spyOn(maintenanceActions, 'executeAction')
      .mockResolvedValue({ status: 'kept', bytes: 0, detail: '' });
    const selected = { measure, plan, action }[stage];
    selected.mockRejectedValue(failure);
    await expect(runMaintenance('test')).rejects.toBe(failure);
    expect(selected).toHaveBeenCalled();
  },
);

test('a pass records why it kept each action, and status counts them with the most common reason', async () => {
  capFixture();
  vi.spyOn(measurements, 'measureSizes').mockResolvedValue([]);
  vi.spyOn(maintenancePreview, 'plannedMaintenance').mockResolvedValue({
    actions: ['/a', '/b', '/c', '/d'].map((target) => ({
      kind: 'would-clear-outputs' as const,
      target,
      bytes: 8192,
      reason: 'test',
    })),
    blocked: [],
    skips: [],
    byCheck: {},
  });
  vi.spyOn(maintenanceActions, 'executeAction').mockImplementation(async (action) =>
    action.target === '/d'
      ? { status: 'done', bytes: 8192, detail: '' }
      : { status: 'kept', bytes: 0, detail: action.target === '/c' ? 'it is pinned' : 'a build uses it' },
  );
  await runMaintenance('test');
  expect(readMaintenanceState()?.plan.map(({ target, held }) => [target, held])).toEqual([
    ['/a', 'a build uses it'],
    ['/b', 'a build uses it'],
    ['/c', 'it is pinned'],
  ]);
  expect(maintenanceLine(maintenanceStatus())).toContain(
    '1 actions, 0.0 GB removed; 3 planned actions held: a build uses it',
  );
});

test('a maintenance pass retains a zero-byte partial total in state, log and status', async () => {
  capFixture();
  vi.spyOn(measurements, 'measureSizes').mockResolvedValue([]);
  vi.spyOn(maintenancePreview, 'plannedMaintenance').mockResolvedValue({
    actions: [{ kind: 'would-clear-outputs', target: '/x', bytes: 8192, reason: 'test' }],
    blocked: [],
    skips: [],
    byCheck: {},
  });
  vi.spyOn(maintenanceActions, 'executeAction').mockResolvedValue({
    status: 'done',
    bytes: 0,
    partial: true,
    detail: '',
  });
  const onAction = vi.fn<(action: unknown) => void>();
  await runMaintenance('test', { onAction });
  expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ bytes: 0, partial: true }));
  expect(readMaintenanceState()?.lastPass).toMatchObject({ freedBytes: 0, freedPartial: true });
  expect(records()).toContainEqual(
    expect.objectContaining({
      event: 'maintenance_pass',
      freedBytes: 0,
      freedPartial: true,
      msg: expect.stringContaining('at least 0K removed'),
    }),
  );
  expect(maintenanceLine(maintenanceStatus())).toContain('at least 0.0 GB removed');
});

test.skipIf(process.platform === 'win32')(
  'cap cleanup selects normal or urgent removal from the forced run level',
  async () => {
    vi.spyOn(daemonPasses, 'runDormantReduction').mockResolvedValue([]);
    vi.spyOn(daemonPasses, 'runForcedLadder').mockResolvedValue(null);
    const real = getExecutor();
    const commands: { file: string; args: string[] }[] = [];
    setExecutor({
      ...real,
      runFileAsync: async (file, args, options) => {
        if (args.includes('-rf')) commands.push({ file, args: [...args] });
        return real.runFileAsync(file, args, options);
      },
    });
    for (const level of ['normal', 'high', 'critical'] as const) {
      const own = workspace(level, { usedDaysAgo: 30 });
      process.env.STIM_MAINTENANCE_WORKSPACE_OUTPUTS_MAX_GB = String(0.1 / 1024);
      commands.length = 0;
      await runMaintenanceAtLevel({ level, act: true });
      const selected = commands.filter(({ args }) => OUTPUTS.some((name) => args.at(-1) === join(own.dir, name)));
      expect(hasOutputs(own.dir)).toBe(false);
      expect(selected.length).toBeGreaterThan(0);
      expect(selected.every(({ file }) => (file === 'rm') === (level !== 'normal'))).toBe(true);
    }
  },
);

test('a dry run above normal lists a runtime once when the sweep and the pressure ladder both plan it', async () => {
  vi.spyOn(runtimes, 'planRuntimes').mockResolvedValue({
    actions: [{ kind: 'would-delete-runtime', target: 'IMG-18.6', dir: home, bytes: 8e9, reason: 'unused' }],
    skips: [],
    blocked: [],
  });
  const run = await runMaintenanceAtLevel({ level: 'high', act: false });
  expect(runtimes.planRuntimes).toHaveBeenCalledTimes(2);
  expect(run.actions.filter(({ kind }) => kind === 'delete-runtime').map(({ bytes }) => bytes)).toEqual([8e9]);
});

test('on mode trims over-cap caches oldest first and clears only idle, unpinned, unlocked workspaces', async () => {
  const { entries, spaces } = capFixture();

  await runMaintenance('test');

  expect(existsSync(entries.oldest)).toBe(false);
  expect(existsSync(entries.middle)).toBe(false);
  expect(existsSync(entries.pinnedKey)).toBe(true);
  expect(existsSync(entries.recent)).toBe(true);
  expect(hasOutputs(spaces.old.dir)).toBe(false);
  expect(hasOutputs(spaces.busy.dir)).toBe(true);
  expect(hasOutputs(spaces.pinned.dir)).toBe(true);
  expect(hasOutputs(spaces.fresh.dir)).toBe(true);

  expect(clearedKinds().toSorted()).toEqual(['cache', 'workspaceOutputs']);
  const skipped = records().filter((record) => record.event === 'maintenance_skip');
  expect(skipped.map((record) => String(record.reason ?? ''))).toEqual(
    expect.arrayContaining([expect.stringContaining('pinned by maintenance.keep')]),
  );
  expect(
    skipped.some((record) => String(record.target).includes('busy') || record.workspace === spaces.busy.root),
  ).toBe(true);
  const state = readMaintenanceState()!;
  expect(state.lastPass).toMatchObject({ mode: 'on', actions: 2, stopped: 0 });
  expect(state.lastPass!.freedBytes).toBeGreaterThan(MB);
  expect(
    records()
      .filter((record) => record.event !== 'gc_item')
      .every((record) => record.mode === 'on'),
  ).toBe(true);
  expect(readFileSync(join(workspaceDir(spaces.old.root), 'logs', 'maintenance.ndjson'), 'utf8')).toContain(
    'Cleared build outputs',
  );

  const cleared = readGcLog()
    .filter(isGcLogRecord)
    .filter((record) => record.status === 'done');
  expect(cleared.map((record) => record.kind).toSorted()).toEqual(['cache', 'workspaceOutputs']);
  expect(cleared.every((record) => record.trigger === 'maintenance' && record.via === 'test')).toBe(true);
  expect(new Set(cleared.map((record) => record.runId))).toEqual(new Set([records()[0]?.runId]));
  expect(records().filter((record) => record.event === 'maintenance_action')).toEqual([]);
  expect(records().filter((record) => record.event === 'maintenance_pass')).toHaveLength(1);
  const outputs = cleared.find((record) => record.kind === 'workspaceOutputs');
  expect(outputs).toMatchObject({ label: spaces.old.root, id: spaces.old.root, path: spaces.old.root });
  expect(outputs?.bytes).toBeGreaterThan(0);
});

test('report mode plans the same actions and deletes nothing', async () => {
  process.env.STIM_DAEMON = 'report';
  const { entries, spaces } = capFixture();

  await runMaintenance('test');

  for (const dir of Object.values(entries)) expect(existsSync(dir)).toBe(true);
  for (const space of Object.values(spaces)) expect(hasOutputs(space.dir)).toBe(true);
  const state = readMaintenanceState()!;
  expect(state.lastPass).toMatchObject({ mode: 'report', freedBytes: 0 });
  expect(state.plan.map((action) => action.kind)).toEqual(
    expect.arrayContaining(['would-trim-cache', 'would-clear-outputs']),
  );
  expect(plannedKinds()).toEqual(expect.arrayContaining(['would-trim-cache', 'would-clear-outputs']));
  expect(records().every((record) => record.mode === 'report')).toBe(true);
  expect(clearedKinds()).toEqual([]);
});

test('the age sweep removes only what is provably stale', async () => {
  process.env.STIM_MAINTENANCE_WORKTREE_CHECK_MINUTES = '1000000';
  process.env.STIM_MAINTENANCE_REMOVE_FINISHED_WORKTREES = 'false';
  const idle = workspace('idle-ten', { usedDaysAgo: 10 });
  const young = workspace('young-one', { usedDaysAgo: 1 });
  const lockedOld = workspace('old-locked', { usedDaysAgo: 40 });
  plantClaim(join(workspaceDir(lockedOld.root), 'native-run.lock'), 'exclusive', liveClaimOwner());
  const orphan = join(projects, 'deleted-worktree');
  const orphanDir = ensureWorkspaceStorage(orphan);
  writeFileSync(join(orphanDir, 'state.json'), '{}');
  const busyOrphan = join(projects, 'deleted-building');
  const busyOrphanDir = ensureWorkspaceStorage(busyOrphan);
  plantClaim(join(workspaceDir(busyOrphan), 'native-run.lock'), 'exclusive', liveClaimOwner());
  const cache = join(projects, 'shared-cache');
  const oldEntry = join(cache, 'old-entry');
  const newEntry = join(cache, 'new-entry');
  for (const entry of [oldEntry, newEntry]) {
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'blob'), 'x'.repeat(4096));
  }
  utimesSync(oldEntry, new Date(), ago(20));
  register({ dir: cache, name: 'Shared cache' });
  const gone = join(projects, 'removed-cache');
  mkdirSync(gone);
  register({ dir: gone, name: 'Removed cache' });
  rmSync(gone, { recursive: true });

  await runMaintenance('test');

  expect(hasOutputs(idle.dir)).toBe(false);
  expect(hasOutputs(young.dir)).toBe(true);
  expect(hasOutputs(lockedOld.dir)).toBe(true);
  expect(existsSync(orphanDir)).toBe(false);
  expect(existsSync(busyOrphanDir)).toBe(true);
  expect(existsSync(oldEntry)).toBe(false);
  expect(existsSync(newEntry)).toBe(true);
  expect(readManifest().caches.map((entry) => entry.dir)).toEqual([cache]);
  expect(clearedKinds().toSorted()).toEqual(['cache', 'cache', 'workspaceDirectory', 'workspaceOutputs']);
});

describe('executing single actions', () => {
  const context = (overrides: Partial<ActContext> = {}): ActContext => ({
    settings: resolveMaintenanceSettings(),
    protectedRoot: '/nowhere',
    ...overrides,
  });
  const action = (overrides: Partial<MaintenanceAction>): MaintenanceAction => ({
    kind: 'would-clear-outputs',
    target: '/x',
    bytes: 0,
    reason: 'test',
    ...overrides,
  });

  test('a partial workspace clear preserves zero measured bytes through its outcome and log', async () => {
    const bytes = 0;
    const own = workspace('partial', { usedDaysAgo: 30 });
    vi.spyOn(gcWorkspaceOutputs, 'clearWorkspaceOutputs').mockImplementation(async () => {
      recordGcResult('workspaceOutputs', 'done', '/x', { bytes, partial: true });
      return { failures: 0, cleared: ['/x'] };
    });
    const planned = action({ target: own.root, workspace: own.root, bytes: 8192 });
    const outcome = await executeAction(planned, context());
    expect(outcome).toMatchObject({ status: 'done', bytes, partial: true });
    expect(maintenanceItem(planned, outcome)).toMatchObject({ bytes, partial: true });
  });

  test('cancelling during measurement keeps the workspace outputs', async () => {
    const own = workspace('cancelled', { usedDaysAgo: 30 });
    const controller = new AbortController();
    const report = await gcWorkspaceOutputs.collectWorkspaceOutputs({
      olderThan: null,
      now: Date.now(),
      measure: false,
      only: own.root,
    });
    vi.spyOn(fsUtil, 'measureDirectoryAsync').mockImplementation(async () => {
      controller.abort(new Error('cancel cleanup'));
      return { bytes: 0, partial: true };
    });
    await expect(
      gcWorkspaceOutputs.clearWorkspaceOutputs(report, { olderThan: null, signal: controller.signal }),
    ).rejects.toThrow('cancel cleanup');
    expect(hasOutputs(own.dir)).toBe(true);
  });

  test('the workspace that started the pass is never cleared', async () => {
    const own = workspace('own', { usedDaysAgo: 30 });
    const outcome = await executeAction(
      action({ target: own.root, workspace: own.root }),
      context({ protectedRoot: own.root }),
    );
    expect(outcome.status).toBe('kept');
    expect(hasOutputs(own.dir)).toBe(true);
  });

  test('the compilation cache is emptied whole above the hard floor, but never beside a live build', async () => {
    const dir = sharedCompilationCache();
    mkdirSync(join(dir, 'objects'), { recursive: true });
    writeFileSync(join(dir, 'objects', 'blob'), 'x'.repeat(4096));
    register({ dir, name: 'Swift compilation cache', prune: 'atomic' });
    const empty = action({ kind: 'would-empty-cache', target: dir, bytes: 4096 });

    vi.spyOn(measurements, 'measureDisk').mockReturnValue([{ volume: '/', freeMb: 100 * 1024 }]);
    const build = plantClaim(cacheClaimRoot(dir), 'shared', liveClaimOwner());
    expect((await executeAction(empty, context())).status).toBe('kept');
    expect(existsSync(join(dir, 'objects'))).toBe(true);

    rmSync(build);
    const emptied = await executeAction(empty, context());
    expect(emptied.status).toBe('done');
    expect(existsSync(join(dir, 'objects'))).toBe(false);
  });

  test('a stale registration is kept when its directory exists again', async () => {
    const dir = join(projects, 'back-again');
    mkdirSync(dir);
    register({ dir, name: 'Back again' });
    const outcome = await executeAction(action({ kind: 'would-unregister-cache', target: dir, dir }), context());
    expect(outcome.status).toBe('kept');
    expect(readManifest().caches.map((entry) => entry.dir)).toContain(dir);
  });

  test('Metro entries of a project with a live dev server are not evicted', async () => {
    const live = workspace('live-metro', { usedDaysAgo: 0 });
    writeFileSync(join(live.root, 'package.json'), JSON.stringify({ name: 'live-app' }));
    vi.spyOn(inUse, 'workspaceInUse').mockImplementation((root) =>
      root === live.root ? ['its dev server supervisor (pid 1) is running'] : [],
    );
    const quiet = join(metroCacheRoot(), 'quiet-app');
    const busy = join(metroCacheRoot(), 'live-app');
    for (const store of [quiet, busy]) {
      mkdirSync(join(store, 'ab'), { recursive: true });
      writeFileSync(join(store, 'ab', 'entry'), 'x'.repeat(MB));
      utimesSync(join(store, 'ab', 'entry'), ago(9), ago(9));
    }
    const outcome = await executeAction(
      action({ kind: 'would-trim-cache', target: metroCacheRoot(), dir: metroCacheRoot(), bytes: 2 * MB }),
      context(),
    );
    expect(outcome.status).toBe('done');
    expect(existsSync(join(quiet, 'ab', 'entry'))).toBe(false);
    expect(existsSync(join(busy, 'ab', 'entry'))).toBe(true);
  });
});

describe('pruneCache protection and LRU order', () => {
  test('the newest succeeded build-only artifact of each platform is protected', async () => {
    const root = buildCacheRoot();
    const entries = ['k-build-only', 'k-older', 'k-failed'].map((key) => cacheEntry(root, 'ios', key, 9));
    const project = join(projects, 'build-only');
    mkdirSync(project, { recursive: true });
    upsertProject(project, { metroPort: 8100 });
    const run = (cacheKey: string, status: 'ok' | 'failed', startedAt: string) => ({
      platform: 'ios',
      status,
      cacheKey,
      startedAt,
      result: status === 'ok' ? 'succeeded' : 'failed',
    });
    writeWorkspaceState(project, {
      buildHistory: {
        ios: [
          run('k-failed', 'failed', '2026-10-03T00:00:00Z'),
          run('k-build-only', 'ok', '2026-10-02T00:00:00Z'),
          run('k-older', 'ok', '2026-10-01T00:00:00Z'),
        ],
      },
    });
    await pruneCache(
      { name: 'builds', dir: join(root, 'ios'), prune: 'entries', note: '' },
      { olderThanDays: 1, byMtime: true, protect: cacheEntryProtection() },
    );
    expect(entries.map((entry) => existsSync(entry))).toEqual([true, false, false]);
  });
});

function gitRepoWithWorktrees(names: string[]) {
  const repo = join(projects, 'repo');
  const remote = join(projects, 'repo-remote.git');
  mkdirSync(repo, { recursive: true });
  const git = (args: string, cwd = repo) => execSync(`git ${args}`, { cwd, encoding: 'utf-8', timeout: 15_000 }).trim();
  git(`init -q --bare "${remote}"`, projects);
  git('init -q');
  git('config user.email test@example.com');
  git('config user.name test');
  git(`remote add origin "${remote}"`);
  writeFileSync(join(repo, 'package.json'), '{}');
  git('add -A');
  git('commit -q -m init');
  git('push -q -u origin HEAD');
  const worktrees: Record<string, string> = {};
  const heads: Record<string, string> = {};
  for (const name of names) {
    const path = join(projects, name);
    git(`worktree add -q "${path}" -b ${name}`);
    writeFileSync(join(path, `${name}.txt`), name);
    if (name === 'pinned') writeFileSync(join(path, '.stim.json'), JSON.stringify({ maintenance: { keep: true } }));
    git('add -A', path);
    git(`commit -q -m ${name}`, path);
    git(`push -q origin ${name}`, path);
    heads[name] = git('rev-parse HEAD', path);
    worktrees[name] = realpathSync.native(path);
    upsertProject(path, { metroPort: null });
  }
  return { repo, worktrees, heads };
}

test('finished worktrees are removed, except a pinned one, whichever directory the pass started in', async () => {
  const { worktrees, heads } = gitRepoWithWorktrees(['shipped', 'pinned', 'current', 'open']);
  const merged = (name: string, number: number) => [
    {
      number,
      url: `https://github.com/o/r/pull/${number}`,
      state: 'MERGED',
      headRefOid: heads[name],
      mergedAt: '2026-09-01T00:00:00Z',
    },
  ];
  const pulls: Record<string, object[]> = {
    shipped: merged('shipped', 1),
    pinned: merged('pinned', 2),
    current: merged('current', 3),
    open: [{ number: 4, url: 'https://github.com/o/r/pull/4', state: 'OPEN', headRefOid: heads.open }],
  };
  const real = getExecutor();
  setExecutor({
    ...real,
    findExecutable: (name) => (name === 'gh' ? '/usr/bin/gh' : real.findExecutable(name)),
    runFileAsync: async (file, args: string[], opts) => {
      if (file !== 'gh') return real.runFileAsync(file, args, opts);
      const fields = args.flatMap((arg) => {
        const variable = /^(b\d+)=(.*)$/s.exec(arg);
        return variable ? [[variable[1], { nodes: pulls[variable[2]!] ?? [] }]] : [];
      });
      return JSON.stringify({ data: { repository: Object.fromEntries(fields) } });
    },
  });
  process.env.STIM_MAINTENANCE_SWEEP_HOURS = '0';
  process.env.STIM_MAINTENANCE_PROTECT_RECENT_HOURS = '0';
  vi.spyOn(process, 'cwd').mockReturnValue(worktrees.current!);

  await runMaintenance('test');

  expect(existsSync(worktrees.shipped!)).toBe(false);
  expect(existsSync(worktrees.pinned!)).toBe(true);
  expect(existsSync(worktrees.current!)).toBe(false);
  expect(existsSync(worktrees.open!)).toBe(true);
  expect(clearedKinds()).toEqual(['worktree', 'worktree']);
  expect(
    records()
      .filter((record) => record.event === 'maintenance_skip')
      .map((record) => record.reason),
  ).toEqual(expect.arrayContaining(['pinned by maintenance.keep']));
}, 60_000);

function ageWorktrees(worktrees: Record<string, string>, days: Record<string, number>) {
  for (const [name, path] of Object.entries(worktrees)) {
    ensureWorkspaceStorage(path);
    recordWorkspaceUse(path, ago(days[name] ?? 0));
  }
}

test('the age sweep keeps an idle unmerged worktree unless maintenance.removeIdleWorktrees is on', async () => {
  const { repo, worktrees } = gitRepoWithWorktrees(['idle']);
  ageWorktrees(worktrees, { idle: 30 });
  vi.spyOn(process, 'cwd').mockReturnValue(repo);

  await runMaintenance('test');

  expect(existsSync(worktrees.idle ?? '')).toBe(true);
  expect(clearedKinds()).not.toContain('worktree');
}, 60_000);

test('the age sweep removes a clean pushed worktree unused for olderThanDays, and keeps dirty, unpushed and recent ones', async () => {
  process.env.STIM_MAINTENANCE_REMOVE_IDLE_WORKTREES = 'true';
  const { repo, worktrees } = gitRepoWithWorktrees(['idle', 'dirty', 'unpushed', 'recent']);
  const at = (name: string) => worktrees[name] ?? '';
  const [idle, dirty, unpushed, recent] = [at('idle'), at('dirty'), at('unpushed'), at('recent')] as const;
  writeFileSync(join(dirty, 'notes.txt'), 'uncommitted');
  writeFileSync(join(unpushed, 'local.txt'), 'local');
  execSync('git add -A && git commit -q -m local', { cwd: unpushed, timeout: 15_000 });
  ageWorktrees(worktrees, { idle: 10, dirty: 10, unpushed: 10, recent: 2 });
  vi.spyOn(process, 'cwd').mockReturnValue(repo);

  await runMaintenance('test');

  expect(existsSync(idle)).toBe(false);
  expect(existsSync(dirty)).toBe(true);
  expect(existsSync(unpushed)).toBe(true);
  expect(existsSync(recent)).toBe(true);
  expect(clearedKinds()).toEqual(['worktree']);
}, 60_000);

test('the age sweep deletes a parked simulator unused for olderThanDays through teardown and keeps a recently parked one', async () => {
  vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
  const real = getExecutor();
  setExecutor({
    ...getExecutor(),
    findExecutable: (name) => (name === 'git' ? real.findExecutable(name) : null),
    runFileAsync: async (file, args: string[], opts) =>
      file === 'git' || file === 'du' ? real.runFileAsync(file, args, opts) : '',
  });
  const park = (udid: string, daysAgo: number) => {
    const source = join(projects, `source-${udid}`);
    mkdirSync(source, { recursive: true });
    upsertProject(source, { platforms: { ios: { deviceUdid: udid, deviceName: `stim-${udid}`, owned: true } } });
    parkSim({
      platform: 'ios',
      projectPath: source,
      max: 3,
      record: {
        udid,
        name: `stim-${udid}`,
        runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
        deviceTypeIdentifier: 'iphone',
        simslimManaged: false,
        parkedAt: ago(daysAgo).toISOString(),
      },
    });
  };
  park('OLD-PARKED', 10);
  park('NEW-PARKED', 2);
  const listed = (udid: string): ios.IosSimRecord => ({
    udid,
    name: `stim-${udid}`,
    state: 'Shutdown',
    runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
    deviceTypeIdentifier: 'iphone',
    available: true,
  });
  vi.spyOn(ios, 'listAllIosSimsAsync').mockResolvedValue([listed('OLD-PARKED'), listed('NEW-PARKED')]);
  vi.spyOn(ios, 'listIosDeviceTypesAsync').mockResolvedValue([]);
  const deleted: string[] = [];
  vi.spyOn(ios, 'deleteParkedIosSim').mockImplementation(async (udid) => {
    deleted.push(udid);
  });
  process.env.STIM_MAINTENANCE_REMOVE_FINISHED_WORKTREES = 'false';

  await runMaintenance('test');

  expect(deleted).toEqual(['OLD-PARKED']);
  expect(readParked('ios').map((record) => record.udid)).toEqual(['NEW-PARKED']);
  expect(clearedKinds()).toContain('parkedDevice');
});

test('report mode lists a worktree once when the worktree check plans one the last sweep already planned', async () => {
  process.env.STIM_DAEMON = 'report';
  const { repo, worktrees, heads } = gitRepoWithWorktrees(['shipped']);
  const shipped = worktrees.shipped ?? '';
  const merged = {
    number: 1,
    url: 'https://github.com/o/r/pull/1',
    state: 'MERGED',
    headRefOid: heads.shipped,
    mergedAt: '2026-09-01T00:00:00Z',
  };
  const real = getExecutor();
  setExecutor({
    ...real,
    findExecutable: (name) => (name === 'gh' ? '/usr/bin/gh' : real.findExecutable(name)),
    runFileAsync: async (file, args: string[], opts) => {
      if (file !== 'gh') return real.runFileAsync(file, args, opts);
      const fields = args.flatMap((arg) => {
        const variable = /^(b\d+)=(.*)$/s.exec(arg);
        return variable ? [[variable[1], { nodes: variable[2] === 'shipped' ? [merged] : [] }]] : [];
      });
      return JSON.stringify({ data: { repository: Object.fromEntries(fields) } });
    },
  });
  process.env.STIM_MAINTENANCE_PROTECT_RECENT_HOURS = '0';
  const now = Date.now();
  mkdirSync(maintenanceDir(), { recursive: true });
  writeFileSync(
    maintenanceStateFile(),
    JSON.stringify({
      version: 1,
      lastAt: { pressure: now, size: now, sweep: now },
      pressure: null,
      sizes: [],
      lastPass: null,
      recent: [],
      plan: [{ kind: 'would-remove-worktree', target: shipped, bytes: 0, reason: 'idle 9d', check: 'sweep' }],
    }),
  );
  vi.spyOn(process, 'cwd').mockReturnValue(repo);

  await runMaintenance('test');

  expect(readMaintenanceState()?.plan.filter((action) => action.target === shipped)).toHaveLength(1);
  expect(existsSync(shipped)).toBe(true);
}, 60_000);

test("two worktree removals running at once in one process each report their own outcome, not the other's", async () => {
  vi.spyOn(measurements, 'measureDisk').mockReturnValue([{ volume: '/', freeMb: 100 * 1024 }]);
  const candidate = (path: string): gcWorktrees.WorktreeSweep['worktrees'][number] => ({
    path,
    keys: [path],
    idleDays: null,
    merge: null,
    head: null,
    pullRequest: null,
    skipCode: null,
    skipped: null,
    eligibleAt: null,
    activity: null,
  });
  const first = join(projects, 'first');
  const second = join(projects, 'second');
  let started!: () => void;
  const firstStarted = new Promise<void>((done) => (started = done));
  let finishFirst!: () => void;
  const firstHeld = new Promise<void>((done) => (finishFirst = done));
  vi.spyOn(gcWorktrees, 'removeWorktrees').mockImplementation(async (sweep) => {
    const path = sweep.worktrees[0]?.path ?? '';
    recordGcResult('worktree', 'done', path, { detail: `removed ${path}` });
    if (path === first) {
      started();
      await firstHeld;
    }
    return 0;
  });
  const context: ActContext = {
    settings: resolveMaintenanceSettings(),
    protectedRoot: '/nowhere',
    worktreeSweep: {
      idle: null,
      graceMs: 0,
      now: Date.now(),
      noOwnCommitsIdleMs: null,
      worktrees: [candidate(first), candidate(second)],
    },
  };
  const remove = (target: string): MaintenanceAction => ({
    kind: 'would-remove-worktree',
    target,
    bytes: 0,
    reason: 'merged',
  });

  const removingFirst = executeAction(remove(first), context);
  await firstStarted;
  const removingSecond = executeAction(remove(second), context);
  await new Promise((done) => setImmediate(done));
  finishFirst();

  expect(await removingFirst).toMatchObject({ status: 'done', detail: `removed ${first}` });
  expect(await removingSecond).toMatchObject({ status: 'done', detail: `removed ${second}` });
});
