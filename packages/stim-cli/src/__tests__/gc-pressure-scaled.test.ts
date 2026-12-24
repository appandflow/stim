import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  metroLogActivityAt,
  workspaceLastUsed,
  workspaceLogsDir,
  workspaceMetadataFile,
  workspaceStateFile,
} from '@stim-cli/core/state';
import { worktreeActivityOfAsync } from '../commands/gc/worktrees.ts';
import { writeWorkspaceEvent } from '../daemon/idle.ts';
import { clearStoppedOutputs } from '../daemon/stages.ts';
import { writeIdleShutdownEvent } from '../devices/idle-shutdown.ts';
import {
  buildOutputStalenessMs,
  linkedDependencyStalenessMs,
  runtimeStalenessDays,
  sourceDependencyStalenessMs,
} from '../policy/staleness.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { executeAction } from '../stimd/passes/act.ts';
import { measureCargoTargets } from '../stimd/passes/cargo-target.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { planRung6 } from '../stimd/passes/sweep.ts';
import { planSystemImages, surveySystemImages } from '../stimd/passes/system-images.ts';
import { loadConfig, saveConfig, upsertProject } from '../workspace/config.ts';
import { discoveredEvidence } from '../workspace/discovered-activity.ts';
import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import * as runningFrom from '../workspace/running-from.ts';
import { updateWorkspaceState } from '../workspace/workspace-state.ts';
import { testContext } from './_context.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function ageTree(path: string, date: Date): void {
  utimesSync(path, date, date);
}

describe('pressure-scaled staleness policy', () => {
  test('scales build output, linked dependency, source dependency, and runtime staleness across pressure levels', () => {
    expect(buildOutputStalenessMs('normal', 3)).toBe(3 * DAY_MS);
    expect(buildOutputStalenessMs('high', 3)).toBe(2 * HOUR_MS);
    expect(buildOutputStalenessMs('critical', 3)).toBe(2 * MINUTE_MS);

    expect(linkedDependencyStalenessMs('normal', 7 * DAY_MS)).toBe(7 * DAY_MS);
    expect(linkedDependencyStalenessMs('high', 7 * DAY_MS)).toBe(2 * DAY_MS);
    expect(linkedDependencyStalenessMs('critical', 7 * DAY_MS)).toBe(2 * MINUTE_MS);

    expect(sourceDependencyStalenessMs('normal', 14 * DAY_MS)).toBe(14 * DAY_MS);
    expect(sourceDependencyStalenessMs('high', 14 * DAY_MS)).toBe(5 * DAY_MS);
    expect(sourceDependencyStalenessMs('critical', 14 * DAY_MS)).toBe(1 * DAY_MS);
    expect(sourceDependencyStalenessMs('high', 7 * DAY_MS)).toBe(5 * DAY_MS);
    expect(sourceDependencyStalenessMs('critical', 7 * DAY_MS)).toBe(1 * DAY_MS);

    expect(runtimeStalenessDays('normal', 3)).toBe(14);
    expect(runtimeStalenessDays('normal', 30)).toBe(30);
    expect(runtimeStalenessDays('high', 3)).toBe(3);
    expect(runtimeStalenessDays('critical', 3)).toBe(1);
    expect(runtimeStalenessDays('critical', 0)).toBeNull();
  });
});

describe('Cargo target 6-per-scan cap lifts under disk pressure', () => {
  let root = '';
  let home = '';
  let managed = '';

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-cargo-pressure-cap-')));
    home = join(root, 'home');
    managed = join(root, 'projects');
    mkdirSync(home, { recursive: true });
    mkdirSync(managed, { recursive: true });
    vi.stubEnv('STIM_HOME', home);
    saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { managedFolders: [managed] } });
    for (let index = 0; index < 8; index++) {
      const app = join(managed, `rust-${index}`);
      mkdirSync(join(app, 'target', 'debug', '.fingerprint'), { recursive: true });
      writeFileSync(join(app, 'Cargo.toml'), '[package]\nname = "a"\nversion = "0.1.0"\n');
      writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
      writeFileSync(join(app, '.gitignore'), 'target/\n');
      writeFileSync(join(app, 'target', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
      for (const args of [
        ['init', '-q', '-b', 'main'],
        ['add', '-A'],
        ['commit', '-q', '-m', 'init'],
      ])
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: app });
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test('normal caps discovered targets at 6 while high and critical measure all 8', async () => {
    const now = Date.parse('2026-12-18T12:00:00Z');
    const atNormal = await measureCargoTargets(now, testContext(), [], { pressure: 'normal' });
    expect(atNormal).toHaveLength(6);

    const atHigh = await measureCargoTargets(now + 1000, testContext(), [], { pressure: 'high' });
    expect(atHigh).toHaveLength(8);

    const atCritical = await measureCargoTargets(now + 2000, testContext(), [], { pressure: 'critical' });
    expect(atCritical).toHaveLength(8);
  }, 30_000);
});

describe('unused Android system images use pressure-scaled staleness (14d / 3d / 1d)', () => {
  let root = '';
  let home = '';
  let sdk = '';
  let avdRoot = '';

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-sysimg-staleness-')));
    home = join(root, 'home');
    sdk = join(root, 'sdk');
    avdRoot = join(root, 'avds');
    mkdirSync(home, { recursive: true });
    mkdirSync(avdRoot, { recursive: true });
    vi.stubEnv('STIM_HOME', home);
    saveConfig({ version: 2, projects: {}, repos: {} });
    vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockResolvedValue({
      commands: [{ pid: process.pid, line: 'node vitest' }],
      cwds: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function makeImage(api: number, ageDays: number, now: number): { pkg: string; dir: string } {
    const pkg = `system-images;android-${api};google_apis;arm64-v8a`;
    const dir = join(sdk, 'system-images', `android-${api}`, 'google_apis', 'arm64-v8a');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'package.xml');
    writeFileSync(file, '<package/>');
    const at = new Date(now - ageDays * DAY_MS);
    utimesSync(file, at, at);
    utimesSync(dir, at, at);
    return { pkg, dir };
  }

  test('reclaims unused images after 14d at normal, 3d at high, and 1d at critical', async () => {
    const now = Date.parse('2026-12-18T12:00:00Z');
    const d15 = makeImage(33, 15, now);
    const d4 = makeImage(34, 4, now);
    const d2 = makeImage(35, 2, now);
    const d0 = makeImage(36, 0.25, now);
    const operation = testContext({
      env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: sdk, ANDROID_AVD_HOME: avdRoot },
    });
    const inventory = {
      devices: [],
      runtimes: [],
      notices: [],
      systemImages: [d15, d4, d2, d0].map(({ pkg, dir }) => ({
        package: pkg,
        directory: dir,
        avdCount: 0,
        stimInstalled: false,
        command: `sdkmanager --uninstall "${pkg}"`,
      })),
    };

    const eligibleAt = async (level: 'normal' | 'high' | 'critical') =>
      (await surveySystemImages(inventory, operation, { level, now }))
        .filter((plan) => plan.kept === null)
        .map((plan) => plan.cache.paths[0]);

    expect(await eligibleAt('normal')).toEqual([d15.dir]);
    expect(await eligibleAt('high')).toEqual([d15.dir, d4.dir]);
    expect(await eligibleAt('critical')).toEqual([d15.dir, d4.dir, d2.dir]);

    const normalSweep = await planSystemImages(operation, { now });
    expect(normalSweep.actions.map((action) => action.target)).toEqual([d15.pkg]);
  });
});

describe('idle-age false-active fixes', () => {
  let root = '';
  let home = '';
  let repo = '';

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-idle-false-active-')));
    home = join(root, 'home');
    repo = join(root, 'repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    vi.stubEnv('STIM_HOME', home);
    saveConfig({ version: 2, projects: {}, repos: {} });
    writeFileSync(join(repo, 'index.js'), 'export const x = 1;\n');
    const oldCommitDate = '2026-01-01T00:00:00Z';
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'init'],
    ])
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        env: { ...process.env, GIT_AUTHOR_DATE: oldCommitDate, GIT_COMMITTER_DATE: oldCommitDate },
      });
    const old = new Date(Date.parse('2026-01-01T00:00:00Z'));
    for (const path of [
      join(repo, 'index.js'),
      join(repo, '.git', 'index'),
      join(repo, '.git', 'HEAD'),
      join(repo, '.git', 'logs', 'HEAD'),
    ]) {
      if (existsSync(path)) ageTree(path, old);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test('background git fetch writes (.git/FETCH_HEAD, refs/remotes, objects) do not mark a repo active', async () => {
    const now = Date.parse('2026-12-18T12:00:00Z');
    mkdirSync(join(repo, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
    mkdirSync(join(repo, '.git', 'objects', 'ab'), { recursive: true });
    writeFileSync(join(repo, '.git', 'FETCH_HEAD'), '0000000000000000000000000000000000000000\t\tbranch main\n');
    writeFileSync(
      join(repo, '.git', 'refs', 'remotes', 'origin', 'main'),
      '0000000000000000000000000000000000000000\n',
    );
    writeFileSync(join(repo, '.git', 'objects', 'ab', 'cdef'), 'fetched');

    const activity = await worktreeActivityOfAsync(repo, []);
    if (!activity) throw new Error('expected worktree activity');
    expect(activity.at).toBeLessThan(now - 30 * DAY_MS);

    const evidence = await discoveredEvidence(repo, {
      now,
      idleMs: 7 * DAY_MS,
      reads: {
        processes: async () => ({ commands: [], cwds: [] }),
        sessions: async () => [],
      },
    });
    expect(evidence.keep).toEqual([]);
    expect(Math.max(...evidence.activity.map(({ at }) => at))).toBeLessThan(now - 30 * DAY_MS);
  });

  test('Stim cleanup log writes and preserveMtime state writes do not bump recent-activity or workspaceLastUsed', async () => {
    const oldMs = Date.parse('2026-06-01T00:00:00Z');
    const oldDate = new Date(oldMs);
    ensureWorkspaceStorage(repo);
    upsertProject(repo, { metroPort: null });
    const stateFile = workspaceStateFile(repo);
    writeFileSync(stateFile, JSON.stringify({ lastUsedAt: oldDate.toISOString() }));
    ageTree(stateFile, oldDate);
    ageTree(workspaceMetadataFile(repo), oldDate);
    mkdirSync(workspaceLogsDir(repo), { recursive: true });
    const metroLog = join(workspaceLogsDir(repo), 'metro.ndjson');
    writeFileSync(metroLog, `${JSON.stringify({ ts: oldMs, src: 'metro', level: 'info', event: 'bundle_request' })}\n`);
    ageTree(metroLog, oldDate);

    writeWorkspaceEvent(repo, 'info', 'pressure_action', 'trimmed cache');
    writeWorkspaceEvent(repo, 'info', 'workspace_dormant', 'entered dormant');
    writeWorkspaceEvent(repo, 'info', 'workspace_idle', 'entered idle');
    writeIdleShutdownEvent(repo, { level: 'info', event: 'device_idle_shutdown', msg: 'shut down idle sim' });
    updateWorkspaceState(repo, (state) => ({ ...state, dormantStage: { at: new Date().toISOString() } }), {
      preserveMtime: true,
    });

    expect(metroLogActivityAt(metroLog)).toBe(oldMs);
    expect(workspaceLastUsed(repo)).toBe(oldMs);
    const activity = await worktreeActivityOfAsync(repo, [repo]);
    if (!activity) throw new Error('expected worktree activity');
    expect(activity.at).toBeLessThanOrEqual(oldMs + 1000);
    expect(statSync(stateFile).mtimeMs).toBeLessThanOrEqual(oldMs + 1000);
  });

  test('registered workspace with empty state.json falls back to checkout evidence instead of failing as no longer idle', async () => {
    const cxx = join(repo, 'android', 'app', '.cxx');
    mkdirSync(cxx, { recursive: true });
    writeFileSync(join(cxx, 'build.ninja'), 'build');
    writeFileSync(join(repo, '.gitignore'), 'android/app/.cxx/\n');
    const old = new Date(Date.parse('2026-01-01T00:00:00Z'));
    ageTree(join(repo, '.gitignore'), old);
    ageTree(join(repo, 'android', 'app'), old);
    ageTree(join(repo, 'android'), old);
    ageTree(repo, old);
    ensureWorkspaceStorage(repo);
    upsertProject(repo, { metroPort: null });
    writeFileSync(workspaceStateFile(repo), JSON.stringify({}));
    vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockResolvedValue({ commands: [], cwds: [] });

    const config = loadConfig();
    if (!config) throw new Error('missing config');
    const result = await clearStoppedOutputs(
      { path: repo },
      config,
      2 * MINUTE_MS,
      testContext(),
      undefined,
      undefined,
      {
        act: true,
        devices: [],
        simsFailed: false,
        level: 'high',
      },
    );

    expect(result).toMatchObject({ outcome: 'done' });
    expect(existsSync(cxx)).toBe(false);
  });
});

describe('DerivedData critical staleness (planRung6 -> deleteDerivedDataAction)', () => {
  let root = '';

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-derived-data-critical-')));
    vi.stubEnv('HOME', root);
    vi.stubEnv('STIM_HOME', undefined);
    setExecutor({
      ...getExecutor(),
      runFileAsync: async () => '',
      runFileQuietAsync: async (file) => (file === 'ps' ? `${process.pid} node vitest\n` : null),
    });
    saveConfig({ version: 2, projects: {}, repos: {} });
    vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockResolvedValue({
      commands: [{ pid: process.pid, line: 'node vitest' }],
      cwds: [],
    });
  });

  afterEach(() => {
    resetExecutor();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test.skipIf(process.platform !== 'darwin')(
    'plans level 3 at critical and deletes DerivedData idle between 2 minutes and 2 hours, while keeping it at high',
    async () => {
      const ddRoot = join(root, 'Library', 'Developer', 'Xcode', 'DerivedData');
      const projectDir = join(ddRoot, 'DemoApp-aaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      const buildFile = join(projectDir, 'Build', 'Products', 'app');
      const infoPlist = join(projectDir, 'info.plist');
      mkdirSync(join(projectDir, 'Build', 'Products'), { recursive: true });
      writeFileSync(infoPlist, '<plist></plist>');
      writeFileSync(buildFile, 'built');
      const idle30m = new Date(Date.now() - 30 * MINUTE_MS);
      for (const path of [
        buildFile,
        join(projectDir, 'Build', 'Products'),
        join(projectDir, 'Build'),
        infoPlist,
        projectDir,
      ])
        ageTree(path, idle30m);

      const operation = testContext({ env: { ...process.env, HOME: root, STIM_HOME: undefined } });
      const settings = resolveMaintenanceSettings(loadConfig(), operation.env);

      const highPlan = await planRung6(settings, {
        disk: true,
        memory: false,
        critical: false,
        pressureIdleDays: buildOutputStalenessMs('high', 3) / DAY_MS,
        operation,
      });
      expect(highPlan.actions.filter((action) => action.kind === 'would-delete-derived-data')).toEqual([]);
      expect(existsSync(projectDir)).toBe(true);

      const criticalPlan = await planRung6(settings, {
        disk: true,
        memory: false,
        critical: true,
        pressureIdleDays: buildOutputStalenessMs('critical', 3) / DAY_MS,
        operation,
      });
      const ddAction = criticalPlan.actions.find((action) => action.kind === 'would-delete-derived-data');
      expect(ddAction).toMatchObject({ kind: 'would-delete-derived-data', target: ddRoot, level: 3 });
      if (!ddAction) throw new Error('expected would-delete-derived-data action');

      const outcome = await executeAction(ddAction, {
        settings,
        background: false,
        critical: true,
        throttleOutputs: false,
        protectedRoot: '',
        operation,
      });
      expect(outcome.status).toBe('done');
      expect(existsSync(projectDir)).toBe(false);
    },
  );
});
