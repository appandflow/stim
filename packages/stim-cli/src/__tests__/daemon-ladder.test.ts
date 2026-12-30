import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';
import { dormantAction } from '../policy/pressure.ts';
import { shellQuoted } from '../workspace/git.ts';
import * as runningFrom from '../workspace/running-from.ts';
import * as worktreeReads from '../workspace/worktree.ts';
import * as inventory from '../commands/gc/inventory.ts';
import * as cargoLocks from '../workspace/cargo-lock.ts';
import { ladderRun } from '../stimd/passes/ladder-run.ts';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';
import { windowsShortPath } from './_windows-short-path.ts';
import { realpath as nativeRealpath } from 'node:fs/promises';
import * as protectedLocations from '../workspace/protected-locations.ts';
import type { MockInstance } from 'vitest';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import type { DaemonLadderAction, DaemonPressure } from '@stim-cli/core/state';
import {
  daemonNdjsonFile,
  shortTermLogFile,
  diskUsageCacheFile,
  fingerprintIndexDir,
  gcMarkFile,
  readGcMark,
  IDLE_STOP_KEY,
  readArchives,
  readDormantStage,
  readIdleStage,
  readInteractions,
  readJsonObject,
  readMacosRecord,
  sharedCompilationCache,
  workspaceLightenedFile,
  workspaceNativeRunClaim,
} from '@stim-cli/core/state';
import * as checkoutDiscovery from '../workspace/discovery.ts';
import * as artifactPasses from '../stimd/passes/artifacts.ts';
import { register } from '../cache/cache-manifest.ts';
import * as cacheModule from '../cache/caches.ts';
import * as gcDevices from '../commands/gc/devices.ts';
import { recordGcResult } from '../commands/gc/results.ts';
import { collectOwnedDeviceActivityAsync, type OwnedDeviceActivity } from '../commands/gc/idle.ts';
import * as gcIdle from '../commands/gc/idle.ts';
import { REAL_BYTES_THRESHOLD, runDormantDependencies, SOURCE_RESTORE } from '../daemon/dependencies.ts';
import { recordWarmedFrom } from '../workspace/source-dependencies.ts';
import { normalDependencySelection } from '../daemon/normal-dependency-marks.ts';
import { runIdlePass } from '../daemon/idle.ts';
import { runLadder } from '../daemon/ladder.ts';
import * as acting from '../stimd/passes/act.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import * as cargoTargetPasses from '../stimd/passes/cargo-target.ts';
import * as cargoTargets from '../workspace/cargo-target.ts';
import * as sweep from '../stimd/passes/sweep.ts';
import * as unowned from '../stimd/passes/unowned.ts';
import * as toolchains from '../stimd/passes/toolchains.ts';
import { runDiskPass, runForcedLadder, runHomePasses, runLadderToFree, type LadderPass } from '../daemon/passes.ts';
import { runMaintenanceAtLevel } from '../stimd/passes/level-run.ts';
import { formatGcSummary } from '../commands/gc/summary.ts';
import { runGcPass } from '../commands/gc.ts';
import * as ladderModule from '../daemon/ladder.ts';
import * as bootedParked from '../daemon/booted-parked.ts';
import * as idlePass from '../daemon/idle.ts';
import * as stages from '../daemon/stages.ts';
import * as marks from '../daemon/marks.ts';
import * as checkoutRole from '../workspace/checkout-role.ts';
import { dormantCandidates, pendingDormant, runDormantPass } from '../daemon/stages.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { parkSim, readParked } from '../devices/sim-pool.ts';
import * as android from '../devices/android.ts';
import { wipeAvdUserData } from '../devices/android.ts';
import * as simPool from '../devices/sim-pool.ts';
import * as ios from '../devices/ios.ts';
import type { IosSimRecord } from '../devices/ios.ts';
import * as teardown from '../devices/teardown.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import * as fsUtil from '../fs-util.ts';
import { dependencyCloneGroup } from '../disk-usage.ts';
import { treeSignature } from '../private-size.ts';
import { writeCacheFile } from '../cache-file.ts';
import { getProject, loadConfig, saveConfig, upsertProject } from '../workspace/config.ts';
import { ensureWorkspaceStorage, workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { readWorkspaceState, recordWorkspaceUse, writeWorkspaceState } from '../workspace/workspace-state.ts';
import { startBuildProgress } from '../engine/build-progress.ts';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { serveShareList, shareRow } from './_share-list-server.ts';
import * as archive from '../archive.ts';
import { testContext } from './_context.ts';
import * as settings from '../workspace/settings.ts';
import { withWorkspaceProcessLock, WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import {
  acquireDisk,
  requestGcItem,
  requestGcPass,
  CRITICAL,
  HARD_FLOOR,
  LADDER,
  LADDER_CLOCK_SLOTS,
} from '../daemon/disk-owner.ts';
import * as daemonMeasure from '../daemon/measure.ts';
import * as focusProbe from '../daemon/probe.ts';
import * as diskBudget from '../stimd/passes/budget.ts';
import { installKnownPlugin, installPlugin, useFixturePlugin } from './_plugin-fixture.ts';

const fixtureSource = { dir: '' };
vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(await actual()),
);
useFixturePlugin(fixtureSource);

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

let home: string;
let projects: string;
let sims: IosSimRecord[];
let deleted: string[];
const log = vi.fn<(level: string, event: string, msg: string, fields?: Record<string, unknown>) => void>();

beforeEach(() => {
  mockFixedAgentDeviceMissing();
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-ladder-')));
  projects = realpathSync(mkdtempSync(join(tmpdir(), 'stim-ladder-projects-')));
  process.env.STIM_HOME = home;
  vi.stubEnv('HOME', home);
  const real = getExecutor();
  setExecutor({ ...real, runFileQuiet: (file) => (file === 'ps' ? '' : null) });
  saveConfig({ version: 2, projects: {}, repos: {} });
  sims = [];
  deleted = [];
  log.mockReset();
  vi.spyOn(ios, 'listAllIosSimsAsync').mockImplementation(async () => sims);
  vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([{ volume: '/', freeMb: 1024, device: statSync(home).dev }]);
  vi.spyOn(teardown, 'teardownOwnedIosSim').mockImplementation(async (udid, options) => {
    if (options?.del) deleted.push(udid);
    const sim = sims.find((entry) => entry.udid === udid);
    if (sim) sim.state = 'Shutdown';
    if (options?.del) sims = sims.filter((entry) => entry.udid !== udid);
    return { status: 'torn-down', label: `stim-${udid}` };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetExecutor();
  rmSync(home, { recursive: true, force: true });
  rmSync(projects, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function workspace(name: string, usedAgoMs: number, state: 'Booted' | 'Shutdown', dataPathSize?: number) {
  const root = join(projects, name);
  const udid = `UDID-${name}`;
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  ensureWorkspaceStorage(root);
  upsertProject(root, { metroPort: 59123, platforms: { ios: { deviceUdid: udid, owned: true } } });
  recordCreatedDevice('ios', udid);
  recordWorkspaceUse(root, new Date(Date.now() - usedAgoMs));
  mkdirSync(workspaceLogsDir(root), { recursive: true });
  writeFileSync(join(workspaceLogsDir(root), 'device.ndjson'), '{}\n');
  sims.push({
    udid,
    name: `stim-${name} (iPhone 17 26.0)`,
    state,
    runtime: 'iOS 26.0',
    deviceTypeIdentifier: 'iPhone',
    available: true,
    ...(dataPathSize === undefined ? {} : { dataPathSize }),
  });
  return { root, udid };
}

const pressure = (level: DaemonPressure['level'], cause: 'disk' | 'memory' = 'disk'): DaemonPressure => ({
  level,
  disk: cause === 'disk' ? level : 'normal',
  memory: cause === 'memory' ? level : 'normal',
  reasons: [`fixture ${cause} ${level}`],
  memoryWarningSince: null,
});

const GIB = 1024 ** 3;
const recordSize = (path: string, bytes: number, at = new Date()) =>
  writeCacheFile(diskUsageCacheFile(path), { path, measuredAt: at.toISOString(), bytes });

const devicesNow = () => collectOwnedDeviceActivityAsync(loadConfig(), sims, Date.now());

describe('the idle stage under pressure (rung 1)', () => {
  beforeEach(() => {
    const real = getExecutor();
    const notARepository = 'fatal: not a git repository (or any of the parent directories): .git\n';
    setExecutor({
      ...real,
      runFileAsync: async (file, args, options) => {
        if (file !== 'git') return real.runFileAsync(file, args, options);
        throw Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${notARepository}`), {
          status: 128,
          stdout: '',
          stderr: notARepository,
        });
      },
    });
  });

  test('takes a workspace idle 2 minutes at high pressure, which idle.minutes keeps running at normal', async () => {
    const { root } = workspace('recent', 5 * MINUTE_MS, 'Booted');
    const input = { config: loadConfig(), now: Date.now(), sims, simsError: null, act: true, log };
    expect(await runIdlePass({ ...input, devices: await devicesNow() })).toEqual([
      expect.objectContaining({ path: root, outcome: 'active' }),
    ]);
    const decisions = await runIdlePass({
      ...input,
      devices: await devicesNow(),
      pressure: { level: 'high', reasons: ['fixture'] },
    });
    expect(decisions).toEqual([expect.objectContaining({ path: root, outcome: 'idle' })]);
    expect(readIdleStage(readWorkspaceState(root))).toMatchObject({ idleMinutes: 2 });
  });

  function tick(
    cause: 'none' | 'disk' | 'memory' | 'both',
    drive: (device: OwnedDeviceActivity) => OwnedDeviceActivity = (device) => device,
  ) {
    const disk = [
      { volume: '/', freeMb: (cause === 'memory' || cause === 'none' ? 500 : 30) * 1024, device: statSync(home).dev },
    ];
    const memory = {
      level: 'normal' as const,
      availableBytes: (cause === 'disk' || cause === 'none' ? 8 : 1) * 1024 ** 3,
      totalBytes: 16 * 1024 ** 3,
    };
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
    vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async () => ({
      measurement: { disk, memory, load1: 0, cores: 8, bootedSimulators: 1, runningEmulators: null, interaction: null },
      sims,
      simsError: null,
      devices: (await devicesNow()).map(drive),
    }));
  }

  function withOutputs(name: string, usedAgoMs: number) {
    const { root, udid } = workspace(name, usedAgoMs, 'Booted');
    const outputs = join(workspaceDir(root), 'derived-data');
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, 'Build.o'), 'x'.repeat(4096));
    return { root, udid, outputs };
  }

  test.each([
    { cause: 'disk' as const, outcome: 'active', state: 'Booted', idleMinutes: null },
    { cause: 'memory' as const, outcome: 'idle', state: 'Shutdown', idleMinutes: 2 },
  ])('at high $cause pressure a workspace idle 3 minutes is stopped only for memory', async (row) => {
    const { root, udid, outputs } = withOutputs('running', 3 * MINUTE_MS);
    tick(row.cause);

    const passes = await runHomePasses({ act: true, log });

    expect(passes.workspaces).toEqual([expect.objectContaining({ path: root, outcome: row.outcome })]);
    expect(readIdleStage(readWorkspaceState(root))?.idleMinutes ?? null).toBe(row.idleMinutes);
    expect(sims.find((sim) => sim.udid === udid)?.state).toBe(row.state);
    expect(existsSync(outputs)).toBe(true);
  });

  test.each(['disk pressure on their volume', 'idle.dormantDays'])(
    'a workspace stopped at idle.minutes keeps its build outputs until %s takes them',
    async (reason) => {
      const { root, udid, outputs } = withOutputs('break', 120 * MINUTE_MS);
      tick('none');

      expect((await runHomePasses({ act: true, log })).workspaces).toEqual([
        expect.objectContaining({ path: root, outcome: 'idle' }),
      ]);
      expect(sims.find((sim) => sim.udid === udid)?.state).toBe('Shutdown');
      expect(readIdleStage(readWorkspaceState(root))).toMatchObject({ idleMinutes: 60, freedBytes: 0 });
      expect(existsSync(outputs)).toBe(true);

      // @ref LLP 0001#one-idle-day-reduces-a-workspace -- Windows cannot list processes, so dormancy keeps outputs
      if (reason === 'idle.dormantDays' && process.platform === 'win32') return;
      if (reason === 'idle.dormantDays') {
        recordWorkspaceUse(root, new Date(Date.now() - 2 * DAY_MS));
        await runDormantDependencies({ config: loadConfig(), act: true, log, devices: [], simsFailed: false });
      } else {
        tick('disk');
        await runHomePasses({ act: true, log });
      }
      expect(existsSync(outputs)).toBe(false);
    },
  );

  test.each([
    { at: 'critical on its volume', here: 1, other: null, outcome: 'idle', state: 'Shutdown', kept: false },
    { at: 'high on its volume', here: 30, other: null, outcome: 'active', state: 'Booted', kept: true },
    { at: 'normal', here: 500, other: null, outcome: 'active', state: 'Booted', kept: true },
    {
      at: 'high on its volume and critical on another',
      here: 30,
      other: 1,
      outcome: 'active',
      state: 'Booted',
      kept: true,
    },
  ])(
    'with disk $at and memory normal, a workspace idle 30 minutes is stopped only at critical on its volume',
    async (row) => {
      const { root, udid, outputs } = withOutputs('break', 30 * MINUTE_MS);
      const device = statSync(home).dev;
      const disk = [
        { volume: '/', freeMb: row.here * 1024, device },
        ...(row.other === null ? [] : [{ volume: '/Volumes/X', freeMb: row.other * 1024, device: device + 1 }]),
      ];
      const memory = { level: 'normal' as const, availableBytes: 8 * GIB, totalBytes: 16 * GIB };
      vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
      vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
      vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async () => ({
        measurement: {
          disk,
          memory,
          load1: 0,
          cores: 8,
          bootedSimulators: 1,
          runningEmulators: null,
          interaction: null,
        },
        sims,
        simsError: null,
        devices: await devicesNow(),
      }));

      const passes = await runHomePasses({ act: true, log });

      expect(passes.workspaces).toEqual([expect.objectContaining({ path: root, outcome: row.outcome })]);
      expect(sims.find((sim) => sim.udid === udid)?.state).toBe(row.state);
      expect(existsSync(outputs)).toBe(row.kept);
    },
  );

  test.each([
    { level: 'high' as const, stopped: false },
    { level: 'critical' as const, stopped: true },
  ])('a forced stim gc --pressure $level stops a workspace idle 30 minutes only at critical', async (row) => {
    const { root, udid, outputs } = withOutputs('break', 30 * MINUTE_MS);
    tick('disk');

    const ladder = await runForcedLadder({
      levels: [row.level],
      act: true,
      why: `stim gc at ${row.level}`,
      trigger: 'gc',
    });

    const idle = ladder?.levels[0]?.actions.filter((action) => action.kind === 'idle-stage') ?? [];
    expect(idle.map((action) => [action.target, action.outcome])).toEqual(row.stopped ? [[root, 'done']] : []);
    expect(sims.find((sim) => sim.udid === udid)?.state).toBe(row.stopped ? 'Shutdown' : 'Booted');
    expect(existsSync(outputs)).toBe(!row.stopped);
  });

  test.each([
    { at: 'high measured before the pass, critical on its volume now', level: 'high' as const, here: 1, other: null },
    { at: 'critical on its volume', level: 'critical' as const, here: 1, other: null },
    { at: 'critical on another volume only', level: 'critical' as const, here: 30, other: 1 },
  ])('a measured stim gc with disk $at caps the idle stage at 15 minutes on that volume only', async (row) => {
    const { root, udid } = withOutputs('break', 30 * MINUTE_MS);
    const device = statSync(home).dev;
    const disk = [
      { volume: '/', freeMb: row.here * 1024, device },
      ...(row.other === null ? [] : [{ volume: '/Volumes/X', freeMb: row.other * 1024, device: device + 1 }]),
    ];
    const memory = { level: 'normal' as const, availableBytes: 8 * GIB, totalBytes: 16 * GIB };
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
    vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async () => ({
      measurement: { disk, memory, load1: 0, cores: 8, bootedSimulators: 1, runningEmulators: null, interaction: null },
      sims,
      simsError: null,
      devices: await devicesNow(),
    }));
    const stopped = row.here === 1;

    const ladder = await runForcedLadder({
      levels: [row.level],
      act: true,
      why: `stim gc at ${row.level}`,
      trigger: 'gc',
      measured: true,
    });

    const idle = ladder?.levels[0]?.actions.filter((action) => action.kind === 'idle-stage') ?? [];
    expect(idle.map((action) => [action.target, action.outcome])).toEqual(stopped ? [[root, 'done']] : []);
    expect(sims.find((sim) => sim.udid === udid)?.state).toBe(stopped ? 'Shutdown' : 'Booted');
  });

  test('a forced stim gc --pressure high with memory normal stops a workspace only past idle.minutes', async () => {
    const recent = withOutputs('recent', 3 * MINUTE_MS);
    const old = withOutputs('old', 70 * MINUTE_MS);
    tick('disk');

    const ladder = await runForcedLadder({ levels: ['high'], act: true, why: 'stim gc at high', trigger: 'gc' });

    expect(ladder?.levels[0]?.actions.filter((action) => action.kind === 'idle-stage')).toEqual([
      expect.objectContaining({ target: old.root, outcome: 'done' }),
    ]);
    expect(readIdleStage(readWorkspaceState(recent.root))).toBeNull();
    expect(sims.find((sim) => sim.udid === recent.udid)?.state).toBe('Booted');
    expect(existsSync(recent.outputs)).toBe(true);
    expect(readIdleStage(readWorkspaceState(old.root))).toMatchObject({ idleMinutes: 60 });
    expect(existsSync(old.outputs)).toBe(false);
  });

  test("a forced stim gc --pressure high keeps the caller's own idle workspace", async () => {
    const caller = withOutputs('caller', 70 * MINUTE_MS);
    tick('disk');

    const ladder = await runForcedLadder({
      levels: ['high'],
      act: true,
      why: 'stim gc at high',
      trigger: 'gc',
      protectedRoot: caller.root,
    });

    expect(ladder?.levels[0]?.actions.filter((action) => action.kind === 'idle-stage')).toEqual([]);
    expect(sims.find((sim) => sim.udid === caller.udid)?.state).toBe('Booted');
    expect(existsSync(caller.outputs)).toBe(true);
  });

  test.each(['the daemon tick', 'a forced stim gc'])(
    'under disk pressure alone with idle.minutes 5, %s keeps a workspace whose agent-device command was 6 minutes ago',
    async (path) => {
      const { root, udid } = withOutputs('agent', 70 * MINUTE_MS);
      writeFileSync(join(root, '.stim.json'), JSON.stringify({ idle: { minutes: 5 } }));
      const at = new Date(Date.now() - 6 * MINUTE_MS).toISOString();
      tick('disk', (device) => ({
        ...device,
        activity: { ...device.activity, recent: { ...device.activity.recent, 'agent-action': at } },
      }));

      if (path === 'the daemon tick') await runHomePasses({ act: true, log });
      else
        await runForcedLadder({ levels: ['high'], act: true, why: 'stim gc at high', trigger: 'gc', measured: true });

      expect(readIdleStage(readWorkspaceState(root))).toBeNull();
      expect(sims.find((sim) => sim.udid === udid)?.state).toBe('Booted');
    },
  );

  test('a stim gc --dry-run under memory and disk pressure counts a running workspace outputs once', async () => {
    const { root } = withOutputs('running', 3 * MINUTE_MS);
    tick('both');

    const ladder = await runForcedLadder({ levels: ['high'], act: false, why: 'stim gc at high', trigger: 'gc' });

    const mine = ladder?.levels[0]?.actions.filter((action) => action.target === root) ?? [];
    expect(mine).toEqual([expect.objectContaining({ kind: 'idle-stage', outcome: 'would' })]);
    expect(mine[0]?.bytes).toBeGreaterThanOrEqual(4096);
  });

  test('a measured high dry run explains a discovered checkout kept for a recent file edit', async () => {
    tick('disk');
    const root = join(projects, 'discovered');
    mkdirSync(root);
    const file = join(root, 'index.js');
    writeFileSync(file, '');
    const at = new Date(Date.now() - 30 * MINUTE_MS);
    utimesSync(file, at, at);
    utimesSync(root, at, at);
    vi.spyOn(checkoutDiscovery, 'discoverCheckouts').mockResolvedValue([
      { path: root, origin: 'root', from: projects },
    ]);

    const run = await runMaintenanceAtLevel({ act: false });
    expect(run.discovered.find((entry) => entry.path === root)?.kept).toContain('file edit');
  });

  test('with daemon.mode report a stim gc --dry-run at normal pressure lists no idle stage, since the tick would not act', async () => {
    vi.stubEnv('STIM_DAEMON', 'report');
    withOutputs('old', 70 * MINUTE_MS);
    const disk = [{ volume: '/', freeMb: 500 * 1024, device: statSync(home).dev }];
    const memory = { level: 'normal' as const, availableBytes: 8 * GIB, totalBytes: 16 * GIB };
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
    vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async () => ({
      measurement: {
        disk,
        memory,
        load1: 0,
        cores: 8,
        bootedSimulators: 1,
        runningEmulators: null,
        interaction: null,
      },
      sims,
      simsError: null,
      devices: await devicesNow(),
    }));

    const run = await runMaintenanceAtLevel({ act: false });

    expect(run.actions.filter((action) => action.kind === 'idle-stage')).toEqual([]);
  });

  test('a stim gc --dry-run at normal pressure previews the idle stage the daemon tick then performs', async () => {
    vi.stubEnv('STIM_DAEMON', 'on');
    const recent = withOutputs('recent', 5 * MINUTE_MS);
    const old = withOutputs('old', 70 * MINUTE_MS);
    const disk = [{ volume: '/', freeMb: 500 * 1024, device: statSync(home).dev }];
    const memory = { level: 'normal' as const, availableBytes: 8 * GIB, totalBytes: 16 * GIB };
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
    vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async () => ({
      measurement: { disk, memory, load1: 0, cores: 8, bootedSimulators: 2, runningEmulators: null, interaction: null },
      sims,
      simsError: null,
      devices: await devicesNow(),
    }));

    const run = await runMaintenanceAtLevel({ act: false });

    expect(run.level).toBe('normal');
    expect(run.actions.filter((action) => action.kind === 'idle-stage')).toEqual([
      expect.objectContaining({
        rung: null,
        target: old.root,
        outcome: 'kept',
        reason: 'no activity for idle.minutes',
        detail: expect.stringContaining('idle.minutes is 60'),
        bytes: 0,
      }),
    ]);
    expect(readIdleStage(readWorkspaceState(old.root))).toBeNull();
    expect(sims.find((sim) => sim.udid === old.udid)?.state).toBe('Booted');
    expect(existsSync(old.outputs)).toBe(true);

    const passes = await runHomePasses({ act: true, log });

    expect(passes.workspaces.filter((entry) => entry.outcome === 'idle').map((entry) => entry.path)).toEqual([
      old.root,
    ]);
    expect(sims.find((sim) => sim.udid === old.udid)?.state).toBe('Shutdown');
    expect(existsSync(old.outputs)).toBe(true);
    expect(sims.find((sim) => sim.udid === recent.udid)?.state).toBe('Booted');
  });

  test('a stim gc --dry-run at normal pressure counts a focused simulator window without recording it', async () => {
    vi.stubEnv('STIM_DAEMON', 'on');
    const old = withOutputs('old', 70 * MINUTE_MS);
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([
      { volume: '/', freeMb: 500 * 1024, device: statSync(home).dev },
    ]);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue({
      level: 'normal',
      availableBytes: 8 * GIB,
      totalBytes: 16 * GIB,
    });
    vi.spyOn(focusProbe, 'probeFocusedDeviceUse').mockResolvedValue({ platform: 'ios', udid: old.udid, idleMs: 0 });
    const measureTick = daemonMeasure.measureTick;
    vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async (...args) => ({
      ...(await measureTick(...args)),
      sims,
      devices: await devicesNow(),
    }));

    const run = await runMaintenanceAtLevel({ act: false });

    expect(run.actions.filter((action) => action.kind === 'idle-stage')).toEqual([]);
    expect(readInteractions(readWorkspaceState(old.root))).toEqual({});
  });

  test('a focused window reading is timed when the probe reads it, after the device listing', async () => {
    const { root, udid } = workspace('focused', 70 * MINUTE_MS, 'Booted');
    vi.spyOn(gcIdle, 'collectOwnedDeviceActivityAsync').mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 30_000);
      return [];
    });
    vi.spyOn(focusProbe, 'probeFocusedDeviceUse').mockResolvedValue({ platform: 'ios', udid, idleMs: 5000 });
    const now = Date.now();

    const measured = await daemonMeasure.measureTick(loadConfig(), now, { record: false });

    expect(measured.focused).toEqual([{ root, at: now + 25_000 }]);
  });

  test('a stim gc --dry-run at normal pressure reports a workspace whose simulators cannot be listed', async () => {
    vi.stubEnv('STIM_DAEMON', 'on');
    const old = withOutputs('old', 20 * MINUTE_MS);
    const disk = [{ volume: '/', freeMb: 500 * 1024, device: statSync(home).dev }];
    const memory = { level: 'normal' as const, availableBytes: 8 * GIB, totalBytes: 16 * GIB };
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
    vi.spyOn(daemonMeasure, 'measureTick').mockResolvedValue({
      measurement: {
        disk,
        memory,
        load1: 0,
        cores: 8,
        bootedSimulators: null,
        runningEmulators: null,
        interaction: null,
      },
      sims: null,
      simsError: 'simctl list timed out',
      devices: [],
    });

    const run = await runMaintenanceAtLevel({ act: false });

    expect(run.actions.filter((action) => action.kind === 'idle-stage')).toEqual([
      expect.objectContaining({
        target: old.root,
        outcome: 'failed',
        detail: expect.stringContaining('simctl list timed out'),
      }),
    ]);
  });

  test('a stim gc --dry-run at normal pressure reports an idle check that failed as a failure, not a stop', async () => {
    vi.stubEnv('STIM_DAEMON', 'on');
    const disk = [{ volume: '/', freeMb: 500 * 1024, device: statSync(home).dev }];
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue({
      level: 'normal',
      availableBytes: 8 * GIB,
      totalBytes: 16 * GIB,
    });
    vi.spyOn(idlePass, 'runIdlePass').mockResolvedValue([
      { path: '/broken', lastActivity: null, outcome: 'failed', detail: 'settings unreadable' },
    ]);

    const run = await runMaintenanceAtLevel({ act: false });

    expect(run.actions.filter((action) => action.kind === 'idle-stage')).toEqual([
      expect.objectContaining({ target: '/broken', outcome: 'failed', detail: 'settings unreadable' }),
    ]);
  });
});

describe('the dormant stage', () => {
  const dormant = (simsFailed = false) =>
    runDormantPass({ config: loadConfig(), act: true, log, devices: [], simsFailed });

  test.each(['plain', 'workspace'])(
    'candidate selection preserves %s settings cleanup over cancellation',
    async (kind) => {
      const root = join(projects, 'candidate-cleanup');
      mkdirSync(root);
      ensureWorkspaceStorage(root);
      upsertProject(root, {});
      recordWorkspaceUse(root, new Date(Date.now() - 4 * DAY_MS));
      mkdirSync(workspaceLogsDir(root), { recursive: true });
      writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), '{}\n');
      const failure =
        kind === 'plain'
          ? Object.assign(new Error('unverified cleanup'), { code: 'STIM_CLAIM_UNAVAILABLE', reportCleanup: true })
          : new WorkspaceProcessCleanupError([], 'unverified cleanup', 'Inspect the child.');
      const controller = new AbortController();
      vi.spyOn(settings, 'resolveProjectSettingsAsync').mockImplementation(async () => {
        controller.abort();
        throw failure;
      });
      const config = loadConfig();
      if (!config) throw new Error('missing fixture config');
      await expect(
        dormantCandidates(
          config,
          { devices: [], simsFailed: false, operation: testContext({ signal: controller.signal }) },
          3 * DAY_MS,
        ),
      ).rejects.toBe(failure);
    },
  );

  test('candidate selection preserves unverified adb cleanup over cancellation', async () => {
    const root = join(projects, 'candidate-adb-cleanup');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    upsertProject(root, { platforms: { android: { owned: true, avdName: 'stim-candidate' } } });
    recordWorkspaceUse(root, new Date(Date.now() - 4 * DAY_MS));
    const failure = Object.assign(new Error('unverified cleanup'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
    });
    const controller = new AbortController();
    vi.spyOn(android, 'listAdbDevicesAsync').mockImplementation(async () => {
      controller.abort();
      throw failure;
    });
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    await expect(
      dormantCandidates(
        config,
        { devices: [], simsFailed: false, operation: testContext({ signal: controller.signal }) },
        3 * DAY_MS,
      ),
    ).rejects.toBe(failure);
  });

  test('pending dormant check passes its operation and preserves cleanup refusal', async () => {
    const root = join(projects, 'pending-cleanup');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    upsertProject(root, {});
    recordWorkspaceUse(root, new Date());
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), '{}\n');
    const failure = Object.assign(new Error('unverified cleanup'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
    });
    const controller = new AbortController();
    const operation = testContext({ signal: controller.signal });
    const probe = vi.spyOn(settings, 'resolveProjectSettingsAsync').mockImplementation(async () => {
      controller.abort();
      throw failure;
    });
    await expect(pendingDormant(loadConfig(), { simsFailed: false }, { graceMs: 0, operation })).rejects.toBe(failure);
    expect(probe).toHaveBeenCalledWith(root, { env: operation.env, signal: operation.signal, declareFor: operation });
  });

  test('passes the operation into archive and preserves cleanup refusal', async () => {
    const root = join(projects, 'archive-cleanup');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    upsertProject(root, {});
    recordWorkspaceUse(root, new Date(Date.now() - 4 * DAY_MS));
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), '{}\n');
    const operation = testContext();
    const failure = Object.assign(new Error('unverified archive cleanup'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
    });
    const write = vi.spyOn(archive, 'archiveWorkspace').mockRejectedValue(failure);
    await expect(
      runDormantPass({ config: loadConfig(), act: true, log, devices: [], simsFailed: false, operation }),
    ).rejects.toBe(failure);
    expect(write).toHaveBeenCalledWith(root, 'maintenance', expect.anything(), operation);
  });

  test('a refused archive leaves the logs in the workspace and the event does not claim them archived', async () => {
    const root = join(projects, 'refused-archive');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    upsertProject(root, {});
    recordWorkspaceUse(root, new Date(Date.now() - 4 * DAY_MS));
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), '{"kept":true}\n');
    const outside = join(home, 'outside');
    mkdirSync(outside);
    mkdirSync(join(workspaceDir(root), 'agent-device.noindex'));
    symlinkSync(
      outside,
      join(workspaceDir(root), 'agent-device.noindex', 'sessions'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    vi.stubEnv('STIM_ARCHIVE_ENABLED', 'true');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await dormant()).toEqual([expect.objectContaining({ target: root, outcome: 'done' })]);

    const [kept, event] = readFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), 'utf8')
      .trim()
      .split('\n');
    expect(kept).toBe('{"kept":true}');
    expect(JSON.parse(event ?? '')).toMatchObject({ event: 'workspace_dormant', archived: false });
    expect(JSON.parse(event ?? '').msg).not.toContain('archived its logs');
    expect(readArchives()).toEqual([]);
    expect(readdirSync(join(home, 'archive')).filter((name) => name.startsWith('.incoming-'))).toEqual([]);
    expect(readDormantStage(readWorkspaceState(root))).toMatchObject({ archived: false });
  });

  test.skipIf(process.platform !== 'darwin')(
    'after idle.dormantDays it deletes the owned simulators, keeps node_modules and the parked pool, and records the stage',
    async () => {
      const { root, udid } = workspace('old', 4 * DAY_MS, 'Shutdown');
      const parked = { udid: 'PARKED', name: 'stim-parked', parkedAt: new Date(0).toISOString() };
      saveConfig({ ...loadConfig()!, parked: { ios: [parked] } });

      const actions = await dormant();

      expect(actions).toEqual([
        expect.objectContaining({ rung: 4, kind: 'dormant-stage', target: root, outcome: 'done' }),
      ]);
      expect(deleted).toEqual([udid]);
      expect(getProject(root)?.platforms?.ios?.deviceUdid).toBeUndefined();
      expect(loadConfig()?.parked).toEqual({ ios: [parked] });
      expect(existsSync(join(root, 'node_modules'))).toBe(true);
      expect(readDormantStage(readWorkspaceState(root))).toMatchObject({
        dormantDays: 1,
        deletedDevices: ['stim-old (iPhone 17 26.0)'],
      });
      expect(log).toHaveBeenCalledWith('info', 'workspace_dormant', expect.stringContaining(root), expect.anything());

      deleted = [];
      expect(await dormant()).toEqual([]);
    },
  );

  test.skipIf(process.platform !== 'darwin')(
    'it reports the data size of each device it deletes as freed, and says which size it could not count',
    async () => {
      const sized = workspace('sized', 4 * DAY_MS, 'Shutdown', 3_000_000_000);
      const unsized = workspace('unsized', 4 * DAY_MS, 'Shutdown');

      const actions = await dormant();

      const byTarget = (root: string) => actions.find((action) => action.target === root);
      expect(byTarget(sized.root)).toMatchObject({ outcome: 'done', bytes: 3_000_000_000 });
      expect(byTarget(sized.root)?.detail).not.toContain('not counted');
      expect(byTarget(unsized.root)).toMatchObject({ outcome: 'done', bytes: 0 });
      expect(byTarget(unsized.root)?.detail).toContain('freed size not counted for stim-unsized');
      expect(log).toHaveBeenCalledWith(
        'info',
        'workspace_dormant',
        expect.stringContaining(sized.root),
        expect.objectContaining({ bytes: 3_000_000_000 }),
      );
    },
  );

  test('it reports the size of an owned emulator directory measured before teardown deletes it', async () => {
    const root = join(projects, 'android');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    const avdRoot = join(home, 'avds');
    const avdDir = join(avdRoot, 'stim-droid.avd');
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(avdRoot, 'stim-droid.ini'), `path=${avdDir}\n`);
    writeFileSync(join(avdDir, 'userdata-qemu.img'), Buffer.alloc(256 * 1024, 1));
    vi.stubEnv('ANDROID_AVD_HOME', avdRoot);
    upsertProject(root, { metroPort: 59127, platforms: { android: { avdName: 'stim-droid', owned: true } } });
    recordWorkspaceUse(root, new Date(Date.now() - 4 * DAY_MS));
    vi.spyOn(android, 'listAvdsAsync').mockResolvedValue(['stim-droid']);
    vi.spyOn(android, 'listAdbDevices').mockReturnValue({ emulators: [], physical: [], unhealthy: [] });
    recordCreatedDevice('android', 'stim-droid');
    vi.spyOn(teardown, 'teardownOwnedAvd').mockImplementation(async (name, options) => {
      rmSync(avdDir, { recursive: true, force: true });
      await options?.onRemoved?.();
      return { status: 'torn-down', label: name };
    });

    const actions = await dormant();

    expect(actions).toEqual([expect.objectContaining({ target: root, outcome: 'done' })]);
    expect(actions[0]?.bytes).toBeGreaterThanOrEqual(256 * 1024);
  });

  test('the restore hint names stim revive while the idle stop or a native-process launch survives and no device was deleted', async () => {
    const root = join(projects, 'revivable');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    upsertProject(root, { metroPort: 59126 });
    recordWorkspaceUse(root, new Date(Date.now() - 4 * DAY_MS));
    writeWorkspaceState(root, {
      [IDLE_STOP_KEY]: { reason: 'idle', at: new Date(Date.now() - 4 * DAY_MS).toISOString(), idleMinutes: 15 },
    });
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), '{}\n');
    const other = join(projects, 'never-served');
    mkdirSync(other);
    ensureWorkspaceStorage(other);
    upsertProject(other, {});
    recordWorkspaceUse(other, new Date(Date.now() - 4 * DAY_MS));
    mkdirSync(workspaceLogsDir(other), { recursive: true });
    writeFileSync(join(workspaceLogsDir(other), 'metro.ndjson'), '{}\n');

    const native = join(projects, 'native-process');
    mkdirSync(native);
    ensureWorkspaceStorage(native);
    upsertProject(native, {});
    recordWorkspaceUse(native, new Date(Date.now() - 4 * DAY_MS));
    writeWorkspaceState(native, {
      launches: {
        ios: {
          appId: 'com.example.exact',
          deviceId: 'U9',
          metroPort: null,
          release: false,
          runtime: 'process',
          launchedAt: new Date(Date.now() - 4 * DAY_MS).toISOString(),
        },
      },
    });
    mkdirSync(workspaceLogsDir(native), { recursive: true });
    writeFileSync(join(workspaceLogsDir(native), 'metro.ndjson'), '{}\n');

    const actions = await dormant();

    expect(actions.map(({ target, restore }) => [target, restore])).toEqual(
      expect.arrayContaining([
        [root, 'stim revive'],
        [other, 'stim ios or stim android'],
        [native, 'stim revive'],
      ]),
    );
    expect(actions.find(({ target }) => target === root)?.detail).toMatch(/stim revive resumes it\.$/);
  });

  test('a fraction of a day shortens the clock, and a Stim command since restarts it', async () => {
    saveConfig({ ...loadConfig()!, idle: { dormantDays: 0.01 } });
    const { root } = workspace('short', 20 * MINUTE_MS, 'Shutdown');
    recordWorkspaceUse(root, new Date(Date.now() - 10 * MINUTE_MS));
    expect(await dormant()).toEqual([]);
    recordWorkspaceUse(root, new Date(Date.now() - 20 * MINUTE_MS));
    expect(await dormant()).toEqual([expect.objectContaining({ target: root, outcome: 'done' })]);
  });

  test('a booted device, maintenance.keep, a live web share, or a failed simulator listing keeps a workspace out of it', async () => {
    const booted = workspace('booted', 4 * DAY_MS, 'Booted');
    const pinned = workspace('pinned', 4 * DAY_MS, 'Shutdown');
    writeFileSync(join(pinned.root, '.stim.json'), JSON.stringify({ maintenance: { keep: true } }));
    const shared = process.platform === 'win32' ? null : workspace('shared', 4 * DAY_MS, 'Shutdown');
    if (shared) {
      const server = await serveShareList(() => ({ shares: [shareRow(shared.root, '2099-01-01T00:00:00.000Z')] }));
      onTestFinished(() => server.close());
    }
    expect(
      await runDormantPass({ config: loadConfig(), act: true, log, devices: await devicesNow(), simsFailed: false }),
    ).toEqual([]);
    const listed = workspace('unlisted', 4 * DAY_MS, 'Shutdown');
    expect(await dormant(true)).toEqual([]);
    expect(deleted).toEqual([]);
    expect(
      [booted, pinned, ...(shared ? [shared] : []), listed].every(
        ({ root }) => readDormantStage(readWorkspaceState(root)) === null,
      ),
    ).toBe(true);
  });

  test('idle.dormantDays 0 turns the dormant stage off, and idle.minutes 0 keeps a workspace out of it', async () => {
    const { root } = workspace('off', 4 * DAY_MS, 'Shutdown');
    saveConfig({ ...loadConfig()!, idle: { dormantDays: 0 } });
    expect(await dormant()).toEqual([]);
    saveConfig({ ...loadConfig()!, idle: { dormantDays: 3 } });
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ idle: { minutes: 0 } }));
    expect(await dormant()).toEqual([]);
    expect(deleted).toEqual([]);
    expect(readDormantStage(readWorkspaceState(root))).toBeNull();
  });
});

describe('the pressure ladder', () => {
  const buildCache = () => join(home, 'build-cache');
  const metroCache = () => join(home, 'metro-cache');
  const memo = () => join(home, 'fingerprint');
  const old = (path: string) => {
    const at = (Date.now() - 2 * 60 * MINUTE_MS) / 1000;
    utimesSync(path, at, at);
  };

  function caches(protectedKey: string) {
    for (const key of [protectedKey, 'unused']) {
      const entry = join(buildCache(), 'ios', key);
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'App.app'), 'x'.repeat(1024));
      old(entry);
    }
    const transform = join(metroCache(), 'other-app', 'transform', 'aa');
    mkdirSync(transform, { recursive: true });
    writeFileSync(join(transform, 'file'), 'x');
    old(transform);
    mkdirSync(join(memo(), 'ios'), { recursive: true });
    writeFileSync(join(memo(), 'ios', 'digest.json'), '{}');
  }

  const input = (act = true, remeasure = async () => pressure('normal')) => ({
    config: loadConfig()!,
    act,
    log,
    devices: [],
    simsFailed: false,
    remeasure,
  });

  test('a kept action is returned for the snapshot but not logged, while a deleted one is logged', async () => {
    vi.spyOn(sweep, 'planRung6').mockResolvedValue({
      actions: [{ kind: 'would-delete-trash', target: home, bytes: 1, reason: 'owned trash' }],
      blocked: [],
      skips: [],
    });
    const execute = vi.spyOn(acting, 'executeAction');
    const tick = () =>
      runLadder(
        {
          ...input(true, async () => pressure('high')),
          fromRung: 6,
          lastRung: 6,
          force: { level: 'high', why: 'requested level' },
        },
        pressure('high'),
      );
    execute.mockResolvedValue({ status: 'kept', bytes: 0, detail: 'busy' });
    expect((await tick()).actions).toContainEqual(expect.objectContaining({ outcome: 'kept', detail: 'busy' }));
    expect(log.mock.calls.filter(([, event]) => event === 'pressure_action')).toEqual([]);
    execute.mockResolvedValue({ status: 'done', bytes: 0, detail: 'ready' });
    await tick();
    expect(
      log.mock.calls
        .filter(([, event]) => event === 'pressure_action')
        .map(([level, , , fields]) => [level, fields?.outcome]),
    ).toEqual([['info', 'done']]);
  });

  test.each([
    ['high', 'critical', 'automatic'],
    ['critical', 'high', 'automatic'],
    ['high', 'normal', 'automatic'],
    ['critical', 'normal', 'explicit'],
    ['high', 'critical', 'explicit'],
    ['high', 'normal', 'measured'],
  ] as const)(
    'rung 6 trash priority follows %s to %s (%s) without changing other actions',
    async (entry, current, mode) => {
      vi.spyOn(sweep, 'planRung6').mockResolvedValue({
        actions: [
          { kind: 'would-delete-trash', target: home, bytes: 1, reason: 'owned trash' },
          { kind: 'would-delete-temp-leftovers', target: home, bytes: 1, reason: 'old temp output' },
        ],
        blocked: [],
        skips: [],
      });
      const priorities: [string, boolean][] = [];
      vi.spyOn(acting, 'executeAction').mockImplementation(async (action, context) => {
        const throttled = context.trashPriority ? await context.trashPriority() : context.critical !== true;
        if (throttled !== null) priorities.push([action.kind, !throttled]);
        return { status: 'kept', bytes: 0, detail: 'test' };
      });
      const remeasure = vi.fn<() => Promise<DaemonPressure>>().mockResolvedValue(pressure(current));
      if (mode === 'automatic') remeasure.mockResolvedValueOnce(pressure(entry)).mockResolvedValueOnce(pressure(entry));

      await runLadder(
        {
          ...input(true, remeasure),
          fromRung: 6,
          lastRung: 6,
          volume: statSync(home).dev,
          ...(mode !== 'automatic'
            ? { force: { level: entry, why: 'requested level', measured: mode === 'measured' } }
            : {}),
        },
        pressure(entry),
      );

      const trash =
        current === 'normal' && mode !== 'explicit'
          ? []
          : [['would-delete-trash', (mode === 'explicit' ? entry : current) === 'critical']];
      const other =
        current === 'normal' && mode === 'automatic' ? [] : [['would-delete-temp-leftovers', entry === 'critical']];
      const restarts = entry === 'high' && current === 'critical' && mode === 'automatic';
      expect(priorities).toEqual(
        restarts ? [...trash, ...trash, ['would-delete-temp-leftovers', true]] : [...trash, ...other],
      );
      expect(remeasure.mock.calls.length === 0).toBe(mode === 'explicit');
    },
  );

  test('at critical it trims caches in rung order and stops once the level clears, before the dormant rung', async () => {
    const { root } = workspace('idle-hour', 60 * MINUTE_MS, 'Shutdown');
    writeWorkspaceState(root, { lastBuild: { cacheKey: 'kept-key' } });
    caches('kept-key');
    const remeasure = async () =>
      existsSync(join(metroCache(), 'other-app', 'transform', 'aa')) ? pressure('critical') : pressure('normal');

    const { actions } = await runLadder(input(true, remeasure), pressure('critical'));

    expect(existsSync(join(buildCache(), 'ios', 'kept-key'))).toBe(true);
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(false);
    expect(existsSync(join(metroCache(), 'other-app', 'transform', 'aa'))).toBe(false);
    expect(existsSync(memo())).toBe(true);
    expect(actions.map((action) => [action.rung, action.kind, action.outcome])).toEqual([
      [3, 'empty-cache', 'done'],
      [3, 'empty-cache', 'done'],
    ]);
    expect(deleted).toEqual([]);
  });

  test('a pass that rises from high to critical after rung 1 runs rungs 2, 3 and 1 again at critical before rung 4', async () => {
    caches('kept-key');
    const rungs = () =>
      log.mock.calls
        .filter(([, event, , fields]) => event === 'daemon_step' && fields?.step === 'rung')
        .map(([, , , fields]) => [fields?.rung, fields?.pressureLevel]);
    const remeasure = async () => pressure(rungs().some(([rung]) => rung === 1) ? 'critical' : 'high');

    const { actions } = await runLadder({ ...input(true, remeasure), lastRung: 4 }, pressure('high'));

    expect(rungs()).toEqual([
      [2, 'high'],
      [3, 'high'],
      [1, 'high'],
      [2, 'critical'],
      [3, 'critical'],
      [1, 'critical'],
      [4, 'critical'],
    ]);
    expect(actions).toContainEqual(expect.objectContaining({ rung: 3, kind: 'empty-cache', outcome: 'done' }));
  });

  test('a rung that sees the disk rise to critical stops there, and the pass starts again at critical even from its last rung', async () => {
    const leftovers = ['first', 'second'].map((name) => ({
      kind: 'would-delete-temp-leftovers' as const,
      target: join(home, name),
      bytes: 1,
      reason: 'old temp output',
    }));
    vi.spyOn(sweep, 'planRung6').mockResolvedValue({ actions: leftovers, blocked: [], skips: [] });
    const taken: string[] = [];
    vi.spyOn(acting, 'executeAction').mockImplementation(async (action, { critical }) => {
      taken.push(`${basename(action.target)} at ${critical ? 'critical' : 'high'}`);
      return { status: 'kept', bytes: 0, detail: 'test' };
    });

    await runLadder(
      {
        ...input(true, async () => pressure(taken.length ? 'critical' : 'high')),
        volume: statSync(home).dev,
        fromRung: 6,
        lastRung: 6,
      },
      pressure('high'),
    );

    expect(taken).toEqual(['first at high', 'first at critical', 'second at critical']);
  });

  test('rung 9 finishes when the disk rises to critical in it, and the pass starts again after it', async () => {
    vi.spyOn(toolchains, 'surveyToolchains').mockResolvedValue(
      ['first', 'second'].map((label) => ({
        cache: { tool: 'node', label, paths: [projects], command: null, running: /x/ },
        bytes: 1024,
        kept: null,
      })),
    );
    const surveys = vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue([]);
    const cleaned: string[] = [];
    vi.spyOn(unowned, 'cleanToolCache').mockImplementation(async ({ cache }) => {
      cleaned.push(cache.label);
      return { outcome: 'done', before: 1024, after: 0, detail: 'x' };
    });

    await runLadder(
      {
        ...input(true, async () => pressure(cleaned.length ? 'critical' : 'high')),
        volume: statSync(projects).dev,
        operation: testContext({ env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects } }),
        clocks: new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length),
        fromRung: 9,
      },
      pressure('high'),
    );

    expect(cleaned).toEqual(['first', 'second']);
    expect(surveys).toHaveBeenCalledTimes(2);
  });

  test('rung 9 skips toolchains and tool caches when STIM_HOME explicitly matches HOME/.stim', async () => {
    const privateHome = join(home, 'private-home');
    const scopedStimHome = join(privateHome, '.stim');
    const surveyedToolchains = vi.spyOn(toolchains, 'surveyToolchains');
    const surveyedCaches = vi.spyOn(unowned, 'surveyToolCaches');

    const result = await runLadder(
      {
        ...input(true, async () => pressure('critical')),
        volume: statSync(projects).dev,
        operation: testContext({
          home: scopedStimHome,
          env: { ...process.env, HOME: privateHome, STIM_HOME: scopedStimHome, ANDROID_HOME: projects },
        }),
        clocks: new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length),
        fromRung: 9,
        lastRung: 9,
      },
      pressure('critical'),
    );

    expect(result.actions).toEqual([]);
    expect(surveyedToolchains).not.toHaveBeenCalled();
    expect(surveyedCaches).not.toHaveBeenCalled();
  });

  test.each([
    ['failed', 0],
    ['failed', GIB],
    ['done', 0],
  ] as const)(
    'rung 9 leaves a tool cache alone for a day, or until it grows, after a clean that %s and freed %d bytes',
    async (outcome, freed) => {
      const cache = { tool: 'pnpm', label: 'pnpm store', paths: [projects], command: ['pnpm'], running: /x/ };
      let bytes = 4 * GIB;
      vi.spyOn(toolchains, 'surveyToolchains').mockResolvedValue([]);
      vi.spyOn(unowned, 'surveyToolCaches').mockImplementation(async () => [{ cache, bytes, kept: null }]);
      const clean = vi.spyOn(unowned, 'cleanToolCache').mockImplementation(async () => {
        const before = bytes;
        bytes -= freed;
        return { outcome, before, after: bytes, detail: 'x' };
      });
      const cleans = async (restsCleanups: boolean) => {
        clean.mockClear();
        await runLadder(
          {
            ...input(true, async () => pressure('high')),
            volume: statSync(projects).dev,
            operation: testContext({ env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects } }),
            clocks: new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length),
            restsCleanups: async () => restsCleanups,
            fromRung: 9,
            lastRung: 9,
          },
          pressure('high'),
        );
        return clean.mock.calls.length;
      };

      expect(await cleans(true)).toBe(1);
      bytes += GIB / 8;
      expect(await cleans(true)).toBe(0);
      expect(await cleans(false)).toBe(1);
      bytes += GIB;
      expect(await cleans(true)).toBe(1);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY_MS);
      expect(await cleans(true)).toBe(1);
    },
  );

  test("the tick's memory pass does not restart when the disk rises to critical", async () => {
    let measured = 0;
    const remeasure = async (): Promise<DaemonPressure> => {
      const disk = measured++ ? 'critical' : 'high';
      return { ...pressure('high', 'memory'), level: disk, disk };
    };

    await runLadder({ ...input(true, remeasure), only: 'memory' }, pressure('high', 'memory'));

    expect(
      log.mock.calls
        .filter(([, event, , fields]) => event === 'daemon_step' && fields?.step === 'rung')
        .map(([, , , fields]) => fields?.rung),
    ).toEqual([0, 6]);
  });

  test.each([
    ['keeps', true],
    ['deletes', false],
  ])('at critical it %s the cache entry an unrecorded run names while its claim is live: %s', async (_, live) => {
    const { root } = workspace('running', 0, 'Booted');
    const attempt = tryAcquireClaim({
      root: join(home, 'native-run.lock'),
      mode: 'exclusive',
      label: 'native-run lock',
    });
    if (!attempt.acquired) throw new Error('claim not acquired');
    const progress = startBuildProgress({ root, platform: 'ios', slot: 'default', claim: attempt.acquired });
    try {
      progress.cacheEntry('running-key');
      if (!live) releaseClaim(attempt.acquired);
      caches('running-key');

      await runLadder(
        input(true, async () => pressure('critical')),
        pressure('critical'),
      );

      expect(existsSync(join(buildCache(), 'ios', 'running-key'))).toBe(live);
      expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(false);
    } finally {
      progress.clear();
      if (live) releaseClaim(attempt.acquired);
    }
  });

  async function cargoApp(name = 'rust-app') {
    vi.stubEnv('STIM_DISK_MIN_FREE_GB', '100000000');
    vi.stubEnv('STIM_DISK_CRITICAL_FREE_GB', '0');
    vi.stubEnv('STIM_DISK_HARD_FLOOR_GB', '0');
    const app = join(projects, name);
    mkdirSync(join(app, 'ios', 'App.xcodeproj'), { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    writeFileSync(join(app, '.gitignore'), 'target/\n');
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'init'],
    ])
      execSync(`git -C ${app} -c user.name=t -c user.email=t@t ${args.join(' ')}`);
    const target = join(app, 'target');
    const incremental = join(target, 'debug', 'incremental');
    const fill = () => {
      mkdirSync(join(target, 'debug', '.fingerprint'), { recursive: true });
      writeFileSync(join(target, 'debug', '.cargo-lock'), '');
      mkdirSync(incremental, { recursive: true });
      writeFileSync(join(incremental, 'data'), 'x'.repeat(50_000));
    };
    fill();
    writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    upsertProject(app, { metroPort: null });
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    await marks.markWriter(config)({ path: app, at: Date.now(), lastActivityAt: null, kept: null });
    return { app, target, incremental, fill };
  }

  test.skipIf(process.platform === 'win32')(
    'rung 1 leaves a Cargo target it emptied alone, with no git read or action, until a build fills it again',
    async () => {
      const { app, target, incremental, fill } = await cargoApp();
      const cargo = (run: Awaited<ReturnType<typeof runLadder>>) =>
        run.actions.filter((action) => action.target === target);
      const pass = () =>
        runLadder({ ...input(true, async () => pressure('high')), fromRung: 1, lastRung: 1 }, pressure('high'));
      vi.setSystemTime(Date.now() + 3 * 60 * MINUTE_MS);
      recordWorkspaceUse(app, new Date(Date.now() - DAY_MS));
      expect(cargo(await pass())).toMatchObject([{ outcome: 'done' }]);
      expect(existsSync(join(target, 'debug', '.cargo-lock'))).toBe(true);

      const owner = vi.spyOn(checkoutRole, 'checkoutOwnerOf');
      expect(cargo(await pass())).toEqual([]);
      expect(owner).not.toHaveBeenCalled();

      fill();
      expect(cargo(await pass())).toMatchObject([{ outcome: 'done' }]);
      expect(existsSync(incremental)).toBe(false);
    },
    20_000,
  );

  test.skipIf(process.platform === 'win32')(
    'a rung 1 pass at high checks a target it kept once, though it reads the marks twice',
    async () => {
      const { app, target } = await cargoApp();
      recordWorkspaceUse(app, new Date());
      const run = await runLadder(
        { ...input(true, async () => pressure('high')), fromRung: 1, lastRung: 1 },
        pressure('high'),
      );
      expect(run.actions.filter((action) => action.target === target)).toMatchObject([{ outcome: 'kept' }]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a rung 1 pass at high checks a kept target again when the refreshed mark names another volume',
    async () => {
      const { app, incremental } = await cargoApp();
      vi.setSystemTime(Date.now() + 3 * 60 * MINUTE_MS);
      recordWorkspaceUse(app, new Date(Date.now() - DAY_MS));
      const current = readGcMark(app);
      if (!current) throw new Error('missing fixture mark');
      const device = current.device + 1;
      writeCacheFile(gcMarkFile(app), {
        ...current,
        device,
        candidates: current.candidates.map((candidate) => Object.assign({}, candidate, { device })),
      });
      vi.spyOn(marks, 'refreshOutputMarks').mockImplementation(async () => {
        writeCacheFile(gcMarkFile(app), current);
        return [current];
      });
      await runLadder({ ...input(true, async () => pressure('high')), fromRung: 1, lastRung: 1 }, pressure('high'));
      expect(existsSync(incremental)).toBe(false);
    },
  );

  test('critical Cargo pressure keeps unmarked targets without discovery or fresh marking', async () => {
    const { app, incremental } = await cargoApp();
    rmSync(gcMarkFile(app));
    const fullDiscovery = vi.spyOn(checkoutDiscovery, 'discoverCheckouts');
    const artifacts = vi.spyOn(artifactPasses, 'artifactCheckoutsAsync');
    const writer = vi.spyOn(marks, 'markWriter');
    await runLadder(
      { ...input(true, async () => pressure('critical')), fromRung: 3, lastRung: 3 },
      pressure('critical'),
    );
    expect(existsSync(incremental)).toBe(true);
    expect(fullDiscovery).not.toHaveBeenCalled();
    expect(artifacts).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
  });

  test('a headroom deadline stops Cargo refresh before the next holder and next plan', async () => {
    const first = await cargoApp('a-cargo');
    const second = await cargoApp('b-cargo');
    rmSync(gcMarkFile(first.app));
    rmSync(gcMarkFile(second.app));
    const stop = new AbortController();
    const operation = testContext();
    const plan = vi.spyOn(cargoTargetPasses, 'planCargoTargetsAtPressure');
    const read = vi.spyOn(stages, 'readCheckout').mockImplementation(async (_path, _project, reading) => {
      stop.abort(new Error('headroom deadline'));
      expect(reading.operation?.signal.aborted).toBe(true);
      throw stop.signal.reason;
    });
    const { actions } = await runLadder(
      { ...input(true, async () => pressure('high')), operation, stop: stop.signal, fromRung: 3, lastRung: 3 },
      pressure('high'),
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(operation.signal.aborted).toBe(false);
    expect(actions.filter((action) => action.outcome === 'failed')).toEqual([]);
    expect(readGcMark(first.app)).toBeNull();
    expect(readGcMark(second.app)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')(
    'high Cargo pressure refreshes a missing mark after its known sweep',
    async () => {
      const { app, incremental } = await cargoApp();
      rmSync(gcMarkFile(app));
      const fullDiscovery = vi.spyOn(checkoutDiscovery, 'discoverCheckouts');
      await runLadder({ ...input(true, async () => pressure('high')), fromRung: 3, lastRung: 3 }, pressure('high'));
      expect(fullDiscovery).toHaveBeenCalled();
      expect(readGcMark(app)?.candidates.some(({ kind }) => kind === 'cargo-target')).toBe(true);
      expect(existsSync(incremental)).toBe(false);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a Cargo candidate boundary releases its profile locks and rechecks a newly pinned target',
    async () => {
      const apps = [await cargoApp('first-cargo'), await cargoApp('second-cargo')];
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first: string | undefined;
      let selectedLocks: readonly string[] = [];
      let inside = false;
      const lock = cargoLocks.withCargoLocks;
      vi.spyOn(cargoLocks, 'withCargoLocks').mockImplementation(
        <T>(paths: readonly string[], body: () => Promise<T>, signal?: AbortSignal) =>
          lock(
            paths,
            async () => {
              const own = apps.find((app) => paths.some((path) => path.startsWith(app.target)));
              if (own && first === undefined) {
                first = own.target;
                selectedLocks = [...paths];
                inside = true;
                await held;
                try {
                  return await body();
                } finally {
                  inside = false;
                }
              }
              return body();
            },
            signal,
          ),
      );
      const high = requestGcPass(
        'high',
        'manual',
        async (_level, signal, _emit, found, turn) => {
          found('high');
          const done = await runLadder(
            {
              ...input(true, async () => pressure('high')),
              operation: testContext({ signal }),
              fromRung: 3,
              lastRung: 3,
              between: turn.boundary,
            },
            pressure('high'),
          );
          return { run: ladderRun('high', done.pressure, done.actions) };
        },
        () => {},
      );
      const outcome = high.result.catch((error: unknown) => error);
      try {
        await vi.waitFor(() => expect(first).toBeDefined(), { timeout: 5_000 });
        const selected = apps.find((app) => app.target === first);
        const remaining = apps.find((app) => app.target !== first);
        if (!selected || !remaining) throw new Error('the first Cargo target was not selected');
        const critical = requestGcItem(async () => {
          expect(inside).toBe(false);
          expect(selectedLocks.every((path) => existsSync(path))).toBe(true);
          expect(await lock(selectedLocks, async () => 'free')).toEqual({ value: 'free' });
          writeFileSync(join(remaining.app, '.stim.json'), JSON.stringify({ maintenance: { keep: true } }));
        }, CRITICAL);
        expect(inside).toBe(true);
        release();
        await critical.result;
        expect(await outcome).not.toBeInstanceOf(Error);
        expect(existsSync(selected.incremental)).toBe(false);
        expect(existsSync(remaining.incremental)).toBe(true);
      } finally {
        release();
        await outcome;
      }
    },
    15_000,
  );

  test.skipIf(process.platform === 'win32').each([
    { mode: 'measured high pressure', effect: 'deletes a stopped registered Cargo target/ and runs the dormant stage' },
    { mode: 'a predictive sweep', effect: 'only trims that Cargo target/ and skips the dormant stage' },
  ] as const)('under $mode the ladder $effect', async ({ mode }) => {
    const { app, target } = await cargoApp('fresh-cargo');
    const device = statSync(target).dev;
    const predictive = mode === 'a predictive sweep';
    const level = predictive ? 'normal' : 'high';
    vi.setSystemTime(Date.now() + 3 * 60 * MINUTE_MS);
    recordWorkspaceUse(app, new Date(Date.now() - DAY_MS));
    const { actions } = await runLadder(
      {
        ...input(true, async () => pressure(level)),
        lastRung: 8,
        ...(predictive ? { target: { device, freeMb: 1024 ** 3, available: () => 1 } } : {}),
      },
      pressure(level),
    );
    expect(existsSync(join(target, 'debug', '.fingerprint'))).toBe(predictive);
    expect(actions.some((action) => action.rung === 4)).toBe(!predictive);
  });

  test.each(['target met', 'abort'] as const)(
    'a resumed headroom Cargo candidate starts no deletion after %s',
    async (change) => {
      const app = await cargoApp('headroom-boundary');
      const device = statSync(app.target).dev;
      let freeMb = 10 * 1024;
      vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(async () => [{ volume: '/', device, freeMb }]);
      let boundaries = 0;
      const operation = testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } });
      const asked = requestGcItem(
        (signal, turn) =>
          runLadderToFree({
            operation,
            signal,
            device,
            freeMb: 24 * 1024,
            act: true,
            protectedRoot: join(projects, 'build'),
            between: async () => {
              boundaries++;
              const critical = requestGcItem(async () => {
                if (change === 'target met') freeMb = 30 * 1024;
                else asked.leave();
              }, CRITICAL);
              await turn.boundary();
              await critical.result;
            },
          }),
        LADDER,
      );
      await asked.result.catch((error: unknown) => {
        if (change !== 'abort') throw error;
      });
      expect(boundaries).toBeGreaterThan(0);
      expect(existsSync(app.incremental)).toBe(true);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'at high rung 3 trims the incremental data of a Cargo target first, again only after 10 minutes, with no size scan',
    async () => {
      const { target, incremental, fill } = await cargoApp();
      const remeasure = async () => pressure('high');

      const first = await runLadder(input(true, remeasure), pressure('high'));

      expect(existsSync(incremental)).toBe(false);
      expect(existsSync(join(target, 'debug', '.fingerprint'))).toBe(true);
      expect(
        first.actions
          .filter((action) => action.outcome !== 'kept')
          .map((action) => [action.rung, action.kind, action.target, action.outcome]),
      ).toEqual([[3, 'trim-cargo', target, 'done']]);

      fill();
      await runLadder(input(true, remeasure), pressure('high'));
      expect(existsSync(incremental)).toBe(true);

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 11 * MINUTE_MS);
      await runLadder(input(true, remeasure), pressure('high'));
      expect(existsSync(incremental)).toBe(false);
    },
    20_000,
  );

  test.skipIf(process.platform === 'win32').each([
    { level: 'critical' as const, trimmed: true },
    { level: 'high' as const, trimmed: false },
  ])('at $level rung 3 trims a Cargo target it trimmed under 10 minutes ago: $trimmed', async ({ level, trimmed }) => {
    const { incremental, fill } = await cargoApp();
    const clocks = new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length);
    const pass = () =>
      runLadder({ ...input(true, async () => pressure(level)), clocks, fromRung: 3, lastRung: 3 }, pressure(level));

    await pass();
    expect(existsSync(incremental)).toBe(false);
    fill();
    await pass();
    expect(existsSync(incremental)).toBe(!trimmed);
  });

  test.skipIf(process.platform === 'win32')(
    'at high rung 3 trims a Cargo target again within 10 minutes only once its volume fell 256 MB below its free space before the last trim',
    async () => {
      const { target, incremental, fill } = await cargoApp();
      const device = statSync(target).dev;
      let filledMb = 0;
      vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(async () => [
        { volume: '/', device, freeMb: 4096 + (existsSync(incremental) ? 0 : 2048) - filledMb },
      ]);
      const clocks = new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length);
      const pass = () =>
        runLadder({ ...input(true, async () => pressure('high')), clocks, fromRung: 3, lastRung: 3 }, pressure('high'));

      await pass();
      expect(existsSync(incremental)).toBe(false);

      fill();
      filledMb = 255;
      await pass();
      expect(existsSync(incremental)).toBe(true);

      filledMb = 256;
      await pass();
      expect(existsSync(incremental)).toBe(false);
    },
  );

  test.skipIf(process.platform === 'win32')(
    "the stim-daemon's Cargo trims at high wait 10 minutes by the clocks its disk passes share, whichever thread runs them",
    async () => {
      const { incremental } = await cargoApp();
      const remeasure = async () => pressure('high');
      const slots = Object.keys(LADDER_CLOCK_SLOTS).length;

      const trimmedRecently = new BigInt64Array(slots);
      trimmedRecently[LADDER_CLOCK_SLOTS['cargo high']] = BigInt(Date.now() - 5 * MINUTE_MS);
      await runLadder({ ...input(true, remeasure), clocks: trimmedRecently }, pressure('high'));
      expect(existsSync(incremental)).toBe(true);

      const neverTrimmed = new BigInt64Array(slots);
      const before = Date.now();
      await runLadder({ ...input(true, remeasure), clocks: neverTrimmed }, pressure('high'));
      expect(existsSync(incremental)).toBe(false);
      expect(Number(neverTrimmed[LADDER_CLOCK_SLOTS['cargo high']])).toBeGreaterThanOrEqual(before);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'at high rung 3 trims the shared caches before the Cargo targets, and the targets largest first by their last recorded size',
    async () => {
      const small = await cargoApp('small-app');
      const big = await cargoApp('big-app');
      for (const [target, gib] of [
        [small.target, 1],
        [big.target, 20],
      ] as const)
        writeCacheFile(diskUsageCacheFile(target), {
          path: target,
          measuredAt: new Date().toISOString(),
          bytes: gib * 1024 ** 3,
        });
      caches('kept-key');
      vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
      const real = getExecutor();
      setExecutor({
        ...real,
        runFileAsync: async (file, args, options) =>
          file === 'du' && args.at(-1) === buildCache()
            ? `${20 * 1024 * 1024}\t${buildCache()}\n`
            : real.runFileAsync(file, args, options),
      });

      const { actions } = await runLadder(
        input(true, async () => pressure('high')),
        pressure('high'),
      );

      expect(actions.filter((action) => action.rung === 3).map((action) => [action.kind, action.target])).toEqual([
        ['trim-cache', buildCache()],
        ['trim-cargo', big.target],
        ['trim-cargo', small.target],
      ]);
    },
  );

  const trimOrder = (actions: readonly DaemonLadderAction[]) =>
    actions.filter((action) => action.kind === 'trim-cargo').map((action) => action.target);

  test.skipIf(process.platform === 'win32')(
    'rung 3 orders Cargo targets by their recorded size, unsized ones last',
    async () => {
      const unsized = await cargoApp('unsized-app');
      const rescanned = await cargoApp('rescanned-app');
      const large = await cargoApp('large-app');
      recordSize(rescanned.target, GIB);
      recordSize(large.target, 5 * GIB);

      const { actions } = await runLadder(
        input(true, async () => pressure('high')),
        pressure('high'),
      );

      expect(trimOrder(actions)).toEqual([large.target, rescanned.target, unsized.target]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a Cargo target this process tried to trim goes after the sized ones until it is measured again',
    async () => {
      const small = await cargoApp('small-app');
      const big = await cargoApp('big-app');
      recordSize(small.target, GIB);
      recordSize(big.target, 20 * GIB);
      const ladder = () =>
        runLadder(
          input(true, async () => pressure('high')),
          pressure('high'),
        );
      expect(trimOrder((await ladder()).actions)).toEqual([big.target, small.target]);

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 11 * MINUTE_MS);
      small.fill();
      big.fill();
      recordSize(small.target, GIB);

      expect(trimOrder((await ladder()).actions)).toEqual([small.target, big.target]);
    },
    20_000,
  );

  test.skipIf(process.platform === 'win32')(
    'rung 3 skips a Cargo target whose own volume is no longer short when its turn comes',
    async () => {
      const recovered = await cargoApp('recovered-app');
      const short = await cargoApp('short-app');
      vi.spyOn(cargoTargetPasses, 'measuredDiskLevel').mockImplementation(async (dir) =>
        dir === recovered.target ? 'normal' : 'high',
      );

      const { actions } = await runLadder(
        input(true, async () => pressure('high')),
        pressure('high'),
      );

      expect(existsSync(recovered.incremental)).toBe(true);
      expect(existsSync(short.incremental)).toBe(false);
      expect(actions.filter((action) => action.kind === 'trim-cargo').map((action) => action.target)).toEqual([
        short.target,
      ]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'rung 3 still trims the Cargo targets after its shared caches fail, and records the failure',
    async () => {
      const { target } = await cargoApp();
      caches('kept-key');
      vi.spyOn(cacheModule, 'pruneCache').mockRejectedValue(new Error('ENOSPC: no space left on device'));

      const { actions } = await runLadder(
        input(true, async () => pressure('critical')),
        pressure('critical'),
      );

      expect(
        actions
          .filter((action) => action.rung === 3)
          .map((action) => [action.kind, action.outcome])
          .toSorted(),
      ).toEqual([
        ['rung', 'failed'],
        ['trim-cargo', 'done'],
      ]);
      expect(actions.find((action) => action.target === target)).toBeDefined();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'rung 3 plans no Cargo target when the level has cleared by the time it starts',
    async () => {
      const { incremental } = await cargoApp();
      const plan = vi.spyOn(cargoTargetPasses, 'planCargoTargetsAtPressure');
      let calls = 0;

      await runLadder(
        {
          ...input(true, async () => (++calls === 1 ? pressure('high') : pressure('normal'))),
          fromRung: 3,
          lastRung: 3,
        },
        pressure('high'),
      );

      expect(plan).not.toHaveBeenCalled();
      expect(existsSync(incremental)).toBe(true);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a command ladder leaves the Cargo target of its own workspace alone, and never dates it, which could load a plugin',
    async () => {
      const { app, incremental } = await cargoApp();
      const remeasure = async () => pressure('high');
      const dated = vi.spyOn(cargoTargets, 'staleCargoTargetPaths');

      const { actions } = await runLadder({ ...input(true, remeasure), protectedRoot: app }, pressure('high'));

      expect(existsSync(incremental)).toBe(true);
      expect(actions).toEqual([]);
      expect(dated).not.toHaveBeenCalled();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'only forced pressure trims a below-cap Cargo target on a short checkout-only disk',
    async () => {
      const { app, target } = await cargoApp();
      vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([
        { volume: '/stim', device: statSync(target).dev + 1, freeMb: 1024 },
      ]);
      const options = { settings: resolveMaintenanceSettings(), pinned: () => false, now: Date.now() };
      const sizes = [
        {
          name: 'Cargo target',
          category: 'other' as const,
          dir: target,
          workspace: app,
          bytes: 50000,
          measuredAt: Date.now(),
        },
      ];
      expect((await cargoTargetPasses.planCargoTargets({ ...options, sizes })).actions).toEqual([]);
      expect((await cargoTargetPasses.planCargoTargetsAtPressure(options)).actions).toEqual([]);
      const forced = await runLadder(
        { ...input(), fromRung: 3, lastRung: 3, force: { level: 'high', why: 'explicit gc' } },
        pressure('normal'),
      );
      expect(forced.actions).toContainEqual(expect.objectContaining({ target, kind: 'trim-cargo', outcome: 'done' }));
    },
  );

  test.skipIf(process.platform === 'win32')(
    'headroom retries Cargo trims per build device after a 256 MB drop even on a checkout-only disk',
    async () => {
      const { incremental, fill } = await cargoApp();
      vi.stubEnv('STIM_DISK_MIN_FREE_GB', '0');
      const device = statSync(home).dev;
      vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([
        { volume: '/other', freeMb: 100 * 1024, device: device + 1 },
      ]);
      const build = join(projects, 'build');
      let freeMb = 100 * 1024;
      const read = diskBudget.readVolumeSpaceAsync;
      vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async (paths, signal, options) =>
        paths[0] === build ? [{ volume: '/', device, freeMb }] : read(paths, signal, options),
      );
      const headroom = (buildDevice: number) =>
        runLadderToFree({
          operation: testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } }),
          signal: new AbortController().signal,
          device: buildDevice,
          freeMb: 200 * 1024,
          protectedRoot: build,
        });

      const dated = vi.spyOn(cargoTargets, 'staleCargoTargetPaths');
      await headroom(device + 1);
      expect(existsSync(incremental)).toBe(true);
      expect(dated).not.toHaveBeenCalled();

      await headroom(device);
      expect(existsSync(incremental)).toBe(false);
      fill();
      freeMb -= 255;
      await headroom(device);
      expect(existsSync(incremental)).toBe(true);
      freeMb -= 1;
      await headroom(device);
      expect(existsSync(incremental)).toBe(false);
    },
  );

  test.each([
    { level: 'high', age: 120, recentAge: 10 },
    { level: 'critical', age: 2, recentAge: 1 },
  ] as const)(
    'at $level rung 1 takes stopped workspace outputs after $age minutes',
    async ({ level, age, recentAge }) => {
      const outputs = async (name: string, usedAgoMs: number) => {
        const { root } = workspace(name, usedAgoMs, 'Shutdown');
        const dir = join(workspaceDir(root), 'derived-data');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'Build.o'), 'x'.repeat(4096));
        await marks.markWriter(input().config)({
          path: root,
          at: Date.now(),
          lastActivityAt: Date.now() - usedAgoMs,
          kept: null,
        });
        return { root, dir };
      };
      const idle = await outputs('idle', age * MINUTE_MS);
      const recent = await outputs('recent', recentAge * MINUTE_MS);
      const preview = await runLadder(
        { ...input(false), fromRung: 1, lastRung: 1, force: { level, measured: true, why: 'measured pressure' } },
        pressure(level),
      );
      expect(preview.actions.filter((row) => row.outcome === 'would').map((row) => row.workspace)).toEqual([idle.root]);
      const { actions } = await runLadder(
        { ...input(true, async () => pressure(level)), fromRung: 1, lastRung: 1 },
        pressure(level),
      );
      expect(existsSync(idle.dir)).toBe(false);
      expect(existsSync(recent.dir)).toBe(true);
      expect(actions).toContainEqual(
        expect.objectContaining({ rung: 1, kind: 'delete-build-outputs', outcome: 'done', bytes: expect.any(Number) }),
      );
      expect(deleted).toEqual([]);
    },
  );

  test.each(process.platform === 'win32' ? [] : ['new activity', 'pressure cleared', 'abort'])(
    'a stopped-output boundary releases claims before critical work and rechecks %s on resume',
    async (change) => {
      const root = workspace('one-checkout', 120 * MINUTE_MS, 'Shutdown').root;
      const paths = ['derived-data', 'gradle-build'].map((name) => join(workspaceDir(root), name));
      for (const path of paths) mkdirSync(path, { recursive: true });
      await marks.markWriter(input().config)({
        path: root,
        at: Date.now(),
        lastActivityAt: Date.now() - DAY_MS,
        kept: null,
      });
      const started = join(home, 'output-rm.pid');
      const go = join(home, 'output-rm.go');
      const script = join(home, 'held-output-rm.sh');
      writeFileSync(
        script,
        'echo $$ > "$1"\ni=0\nwhile [ ! -f "$2" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nshift 2\nexec /bin/rm "$@"\n',
      );
      const release = () => writeFileSync(go, 'go');
      let first: string | undefined;
      let removing = false;
      const real = getExecutor();
      setExecutor({
        ...real,
        runFileAsync: async (file, args, options) => {
          const target = args.at(-1);
          if (file !== 'rm' || !target || !paths.includes(target) || first !== undefined)
            return real.runFileAsync(file, args, options);
          first = target;
          removing = true;
          try {
            return await real.runFileAsync('/bin/sh', [script, started, go, ...args], options);
          } finally {
            removing = false;
          }
        },
      });
      let remainingKeep: unknown;
      let current = pressure('high');
      const high = requestGcPass(
        'high',
        'manual',
        async (_level, signal, _emit, found, turn) => {
          found('high');
          const done = await runLadder(
            {
              ...input(true, async () => current),
              operation: testContext({ signal }),
              fromRung: 1,
              lastRung: 1,
              between: turn.boundary,
            },
            current,
          );
          return { run: ladderRun('high', done.pressure, done.actions) };
        },
        () => {},
      );
      const outcome = high.result.catch((error: unknown) => error);
      try {
        await vi.waitFor(() => expect(existsSync(started)).toBe(true));
        const selected = first;
        const remaining = paths.find((path) => path !== selected);
        if (!selected || !remaining) throw new Error('the first stopped output was not selected');
        const critical = requestGcItem(async () => {
          expect(removing).toBe(false);
          remainingKeep = readGcMark(root)?.candidates.find((candidate) => candidate.path === remaining)?.keep;
          for (const lock of ['native-run', 'metro-start'])
            expect(
              await withWorkspaceProcessLock(workspaceDir(root), lock, async () => 'free', {
                external: true,
                waitMs: 0,
              }),
            ).toBe('free');
          if (change === 'new activity') recordWorkspaceUse(root, new Date());
          else if (change === 'pressure cleared') current = pressure('normal');
          else high.leave();
        }, CRITICAL);
        expect(removing).toBe(true);
        release();
        await critical.result;
        const result = await outcome;
        expect(result instanceof Error).toBe(change === 'abort');
        expect(existsSync(selected)).toBe(false);
        expect(existsSync(remaining)).toBe(true);
        const kept = readGcMark(root)?.candidates.find((candidate) => candidate.path === remaining)?.keep;
        expect(change === 'new activity' ? kept?.reason : kept).toEqual(
          change === 'new activity' ? 'it is no longer idle' : remainingKeep,
        );
      } finally {
        release();
        await outcome;
      }
    },
  );

  test.each(['same unit increase', 'later owner increase', 'predictive target met'] as const)(
    'first-free evidence uses the completed output unit before yielding: %s',
    async (change) => {
      const root = workspace('first-free', 120 * MINUTE_MS, 'Shutdown').root;
      const paths = ['derived-data', 'gradle-build'].map((name) => join(workspaceDir(root), name));
      for (const path of paths) mkdirSync(path, { recursive: true });
      await marks.markWriter(input().config)({
        path: root,
        at: Date.now(),
        lastActivityAt: Date.now() - DAY_MS,
        kept: null,
      });
      const device = statSync(paths[0] ?? root).dev;
      let freeMb = 10_000;
      let removed = false;
      let sampledAt = 0;
      const order: string[] = [];
      const points: { device: number; at: number }[] = [];
      vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async () => {
        if (removed) {
          await Promise.resolve();
          vi.advanceTimersByTime(250);
          sampledAt = Date.now();
          order.push('sampled');
        }
        return [{ volume: '/', freeMb, device }];
      });
      let current = pressure(change === 'predictive target met' ? 'normal' : 'high');
      const owner = await acquireDisk(LADDER);
      let critical: ReturnType<typeof requestGcItem> | undefined;
      vi.spyOn(idlePass, 'deleteOutputs').mockImplementation(async (selected, _signal, options) => {
        options?.removed?.push(...selected);
        for (const path of selected) rmSync(path, { recursive: true });
        removed = true;
        order.push('removed');
        if (change !== 'later owner increase') freeMb += 32;
        critical = requestGcItem(async () => {
          order.push('critical');
          freeMb += 1024;
          current = pressure('normal');
        }, CRITICAL);
        return { bytes: 0 };
      });
      try {
        await runLadder(
          {
            ...input(true, async () => current),
            fromRung: 1,
            lastRung: 1,
            operation: testContext(),
            between: owner.boundary,
            ...(change === 'predictive target met'
              ? { target: { device, freeMb: 10_016, available: () => freeMb } }
              : {}),
            firstFree: {
              pending: () => points.length === 0,
              observed: (sampleDevice, at) => {
                points.push({ device: sampleDevice, at });
              },
            },
          },
          current,
        );
        expect(order).toEqual(['removed', 'sampled', 'critical']);
        expect(points).toEqual(change !== 'later owner increase' ? [{ device, at: sampledAt }] : []);
        expect(paths.filter(existsSync)).toHaveLength(1);
      } finally {
        owner.release();
        await critical?.result;
      }
    },
  );

  test('keeping one stopped-output candidate preserves its sibling mark', async () => {
    const root = workspace('keep-one-output', 5 * MINUTE_MS, 'Shutdown').root;
    const paths = ['derived-data', 'gradle-build'].map((name) => join(workspaceDir(root), name));
    for (const path of paths) mkdirSync(path, { recursive: true });
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    const before = readGcMark(root);
    if (!before) throw new Error('missing output mark');
    const selected = before.candidates.filter((candidate) => candidate.path === paths[1]);
    for (const candidate of selected) marks.keepMarkCandidate(before, candidate, 'new activity');
    expect(readGcMark(root)?.candidates.find((candidate) => candidate.path === paths[0])).toEqual(
      before.candidates.find((candidate) => candidate.path === paths[0]),
    );
    expect(readGcMark(root)?.candidates.find((candidate) => candidate.path === paths[1])?.keep?.reason).toBe(
      'new activity',
    );
  });

  test.each([
    { freeMb: 50 * 1024, deleted: true },
    { freeMb: 200 * 1024, deleted: false },
  ])('a resumed critical output candidate preserves the minFreeGb device gate at $freeMb MB', async (sample) => {
    const root = workspace('device-recheck', 5 * MINUTE_MS, 'Shutdown').root;
    const output = join(workspaceDir(root), 'derived-data');
    mkdirSync(output, { recursive: true });
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    vi.stubEnv('STIM_DISK_MIN_FREE_GB', '100');
    vi.stubEnv('STIM_DISK_CRITICAL_FREE_GB', '2');
    const device = statSync(output).dev;
    let freeMb = 1024;
    vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(async () => [
      { volume: '/', device, freeMb },
      { volume: '/other', device: device + 1, freeMb: 1024 },
    ]);
    await runLadder(
      {
        ...input(true, async () => pressure('critical')),
        fromRung: 1,
        lastRung: 1,
        between: async () => {
          freeMb = sample.freeMb;
        },
      },
      pressure('critical'),
    );
    expect(existsSync(output)).toBe(!sample.deleted);
  });

  test('critical output sweep uses only marked paths and never refreshes or rediscovers candidates', async () => {
    const marked = workspace('marked', 5 * MINUTE_MS, 'Shutdown').root;
    const missing = workspace('unmarked', 5 * MINUTE_MS, 'Shutdown').root;
    const output = (root: string, name: string) => {
      const path = join(workspaceDir(root), name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'out'), 'regenerable');
      return path;
    };
    const known = output(marked, 'derived-data');
    const unknown = output(missing, 'derived-data');
    await marks.markWriter(input().config)({
      path: marked,
      at: Date.now(),
      lastActivityAt: Date.now() - 5 * MINUTE_MS,
      kept: null,
    });
    const newer = output(marked, 'gradle-build');
    const refresh = vi.spyOn(marks, 'refreshOutputMarks');
    const discover = vi.spyOn(stages, 'stoppedOutputCandidates');

    await runLadder(
      { ...input(true, async () => pressure('critical')), fromRung: 1, lastRung: 1 },
      pressure('critical'),
    );

    expect(existsSync(known)).toBe(false);
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(newer)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
    expect(readGcMark(missing)).toBeNull();
    expect(log).toHaveBeenCalledWith('info', 'gc_marks_missing', expect.any(String), { roots: 1 });
  });

  test.each(['recent activity', 'maintenance.keep', 'changed volume'] as const)(
    'a stale output mark does not override %s at critical pressure',
    async (change) => {
      const { root } = workspace('recheck', 5 * MINUTE_MS, 'Shutdown');
      const output = join(workspaceDir(root), 'derived-data');
      mkdirSync(output, { recursive: true });
      await marks.markWriter(input().config)({
        path: root,
        at: Date.now(),
        lastActivityAt: Date.now() - DAY_MS,
        kept: null,
      });
      if (change === 'recent activity') recordWorkspaceUse(root, new Date());
      else if (change === 'maintenance.keep')
        writeFileSync(join(root, '.stim.json'), JSON.stringify({ maintenance: { keep: true } }));
      else {
        const mark = readGcMark(root);
        if (!mark) throw new Error('missing fixture mark');
        writeCacheFile(gcMarkFile(root), { ...mark, device: mark.device + 1 });
      }

      const { actions } = await runLadder(
        { ...input(true, async () => pressure('critical')), fromRung: 1, lastRung: 1 },
        pressure('critical'),
      );

      expect(existsSync(output)).toBe(true);
      expect(actions).toContainEqual(expect.objectContaining({ rung: 1, outcome: 'kept' }));
      expect(readGcMark(root)?.candidates[0]?.keep).toBeDefined();
    },
  );

  test('a resumed saved output keeps a checkout whose only discovery route was removed', async () => {
    resetExecutor();
    const root = join(projects, 'discovered');
    const output = join(root, 'android', 'app', 'build');
    mkdirSync(output, { recursive: true });
    writeFileSync(join(root, 'android', 'build.gradle'), '');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    writeFileSync(join(root, '.gitignore'), 'android/app/build/\n');
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'init'],
    ])
      execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
      });
    const at = new Date(Date.now() - DAY_MS);
    const age = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) age(path);
        utimesSync(path, at, at);
      }
      utimesSync(directory, at, at);
    };
    age(root);
    const operation = testContext();
    const config = input().config;
    config.maintenance = { autoDiscover: false, managedFolders: [projects] };
    saveConfig(config);
    await marks.markWriter(config)({ path: root, at: Date.now(), lastActivityAt: Date.now() - DAY_MS, kept: null });
    expect((await marks.outputMarks(config, operation)).map((mark) => mark.root)).toContain(root);
    const before = readFileSync(gcMarkFile(root), 'utf8');
    let handoffs = 0;
    await runLadder(
      {
        ...input(true, async () => pressure('critical')),
        operation,
        fromRung: 1,
        lastRung: 1,
        between: async () => {
          handoffs++;
          saveConfig({ ...config, maintenance: { autoDiscover: false, managedFolders: [] } });
        },
      },
      pressure('critical'),
    );
    expect(handoffs).toBe(1);
    expect(existsSync(output)).toBe(true);
    expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
  });

  test('critical output sweep removes marked outputs of a recorded-only nested checkout after registration is removed', async () => {
    const { root } = workspace('team/app', 5 * MINUTE_MS, 'Shutdown');
    const output = join(workspaceDir(root), 'derived-data');
    mkdirSync(output, { recursive: true });
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    const current = input().config;
    delete current.projects[root];
    current.maintenance = { managedFolders: [projects] };
    saveConfig(current);

    await runLadder(
      { ...input(true, async () => pressure('critical')), fromRung: 1, lastRung: 1 },
      pressure('critical'),
    );

    expect(existsSync(output)).toBe(false);
  });

  test('high output sweep does not refresh once the disk reaches critical', async () => {
    workspace('missing', 5 * MINUTE_MS, 'Shutdown');
    const refresh = vi.spyOn(marks, 'refreshOutputMarks');
    const remeasure = vi
      .fn<() => Promise<DaemonPressure>>()
      .mockResolvedValueOnce(pressure('high'))
      .mockResolvedValue(pressure('critical'));

    await runLadder({ ...input(true, remeasure), fromRung: 1, lastRung: 1 }, pressure('high'));

    expect(refresh).not.toHaveBeenCalled();
  });

  test('a forced stopped-output candidate retains its selected level after a boundary', async () => {
    const root = workspace('forced-output', 5 * MINUTE_MS, 'Shutdown').root;
    const output = join(workspaceDir(root), 'derived-data');
    mkdirSync(output, { recursive: true });
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    const between = vi.fn<() => Promise<void>>(async () => {});
    await runLadder(
      {
        ...input(true, async () => pressure('normal')),
        fromRung: 1,
        lastRung: 1,
        between,
        force: { level: 'high', why: 'explicit high' },
      },
      pressure('normal'),
    );
    expect(between).toHaveBeenCalled();
    expect(existsSync(output)).toBe(false);
  });

  test.each([false, true])(
    'saved output ranking keeps estimates, unknowns and individual keep=%s honest',
    async (kept) => {
      const root = workspace('ranked-outputs', 5 * MINUTE_MS, 'Shutdown').root;
      const paths = ['derived-data', 'gradle-build', 'android-cas', 'cache-provider', 'js-swap-tmp'].map((name) =>
        join(workspaceDir(root), name),
      );
      for (const path of paths) {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'output'), 'build');
      }
      for (const [index, bytes] of [GIB, 4 * GIB, 0].entries()) {
        const path = paths[index];
        if (!path) throw new Error('missing output path');
        recordSize(path, bytes);
      }
      await marks.markWriter(input().config)({
        path: root,
        at: Date.now(),
        lastActivityAt: Date.now() - DAY_MS,
        kept: null,
      });
      const before = readGcMark(root);
      if (!before) throw new Error('missing output mark');
      const dirtyAt = new Date(Date.parse(before.markedAt) + 1000).toISOString();
      writeCacheFile(gcMarkFile(root), { ...before, dirtyAt });
      const largest = before.candidates.find((candidate) => candidate.path === paths[1]);
      if (!largest) throw new Error('missing largest candidate');
      if (kept) marks.keepMarkCandidate(before, largest, 'another operation held this output');
      const saved = readGcMark(root);
      expect(saved?.dirtyAt).toBe(dirtyAt);
      const expected = kept
        ? [paths[0], paths[2], paths[3], paths[4], paths[1]]
        : [paths[1], paths[0], paths[2], paths[3], paths[4]];
      const walk = vi.spyOn(fsUtil, 'measureDirectoryAsync');
      const preview = await runLadder(
        { ...input(false, async () => pressure('critical')), fromRung: 1, lastRung: 1 },
        pressure('critical'),
      );
      expect(preview.actions.map((action) => action.target)).toEqual(expected);
      expect(preview.actions.every((action) => action.workspace === root)).toBe(true);
      expect(readGcMark(root)).toEqual(saved);
      expect(walk).not.toHaveBeenCalled();
      const applied = await runLadder(
        {
          ...input(true, async () =>
            paths.every((path) => existsSync(path)) ? pressure('critical') : pressure('normal'),
          ),
          fromRung: 1,
          lastRung: 1,
        },
        pressure('critical'),
      );
      expect(applied.actions.map((action) => action.target)).toEqual([expected[0]]);
      expect(walk.mock.calls.map(([path]) => path)).toEqual([expected[0]]);
      expect(
        readGcMark(root)
          ?.candidates.filter((candidate) => candidate.path === paths[3] || candidate.path === paths[4])
          .map((candidate) => candidate.bytes),
      ).toEqual([null, null]);
    },
  );

  test('critical daemon report mode previews only known marks without writing them', async () => {
    const { root } = workspace('known-report', 5 * MINUTE_MS, 'Shutdown');
    const output = join(workspaceDir(root), 'derived-data');
    mkdirSync(output, { recursive: true });
    workspace('unmarked-report', 5 * MINUTE_MS, 'Shutdown');
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    const before = readGcMark(root);
    const discover = vi.spyOn(stages, 'stoppedOutputCandidates');
    const between = vi.fn<() => Promise<void>>(async () => {});

    const { actions } = await runLadder(
      { ...input(false, async () => pressure('critical')), fromRung: 1, lastRung: 1, between },
      pressure('critical'),
    );

    expect(actions).toContainEqual(
      expect.objectContaining({ rung: 1, target: output, workspace: root, outcome: 'would' }),
    );
    expect(existsSync(output)).toBe(true);
    expect(discover).not.toHaveBeenCalled();
    expect(readGcMark(root)).toEqual(before);
    expect(between).not.toHaveBeenCalled();
  });

  test('marked output removal reports failure after an earlier output was deleted', async () => {
    const { root } = workspace('partial-output', 5 * MINUTE_MS, 'Shutdown');
    const first = join(workspaceDir(root), 'derived-data');
    const second = join(workspaceDir(root), 'gradle-build');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    const remove = vi.spyOn(idlePass, 'deleteOutputs');
    remove.mockImplementationOnce(async () => {
      rmSync(first, { recursive: true });
      throw new Error('removal refused');
    });

    const { actions } = await runLadder(
      { ...input(true, async () => pressure('critical')), fromRung: 1, lastRung: 1 },
      pressure('critical'),
    );

    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(actions).toContainEqual(expect.objectContaining({ rung: 1, outcome: 'failed', detail: 'removal refused' }));
  });

  test.skipIf(process.platform !== 'win32')(
    'preserves saved Windows short-name keys while matching native Git routes',
    async (context) => {
      vi.stubEnv('STIM_HOME', '');
      vi.spyOn(protectedLocations, 'isProtectedLocation').mockReturnValue(false);
      const short = windowsShortPath(projects);
      const known = join(short, 'known-long-name');
      const saved = join(short, 'saved-long-name');
      for (const root of [known, saved]) {
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
      }
      writeFileSync(join(saved, '.gitignore'), 'android/app/build/\n');
      for (const root of [known, saved]) {
        execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
        execFileSync('git', [
          '-C',
          root,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'init',
        ]);
      }
      const output = join(saved, 'android', 'app', 'build');
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'app.bin'), 'regenerable build artifact');
      const native = await nativeRealpath(saved);
      if (saved === native) context.skip();
      const config = { projects: { [known]: {} }, repos: {}, maintenance: { autoDiscover: true } };
      saveConfig(config);
      await marks.markWriter(config)({ path: saved, at: Date.now(), lastActivityAt: null, kept: null });

      expect((await marks.outputMarks(config, testContext())).map(({ root }) => root)).toEqual([saved]);
      expect(readGcMark(saved)?.candidates).toContainEqual(expect.objectContaining({ kind: 'outputs', path: output }));
      expect(saved).not.toBe(native);
      let handoffs = 0;
      const { actions } = await runLadder(
        {
          ...input(true, async () => pressure('critical')),
          operation: testContext(),
          fromRung: 1,
          lastRung: 1,
          force: { level: 'critical', why: 'saved Windows scope' },
          between: async () => {
            handoffs++;
          },
        },
        pressure('critical'),
      );
      expect(handoffs).toBe(1);
      expect(actions).toContainEqual(expect.objectContaining({ rung: 1, workspace: saved, target: output }));
    },
  );

  test('high output sweep stops after known marks clear pressure, before refreshing unmarked roots', async () => {
    const { root } = workspace('known', 120 * MINUTE_MS, 'Shutdown');
    const output = join(workspaceDir(root), 'derived-data');
    mkdirSync(output, { recursive: true });
    workspace('missing', 5 * MINUTE_MS, 'Shutdown');
    await marks.markWriter(input().config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    const refresh = vi.spyOn(marks, 'refreshOutputMarks');
    const remeasure = async () => pressure(existsSync(output) ? 'high' : 'normal');

    await runLadder({ ...input(true, remeasure), fromRung: 1, lastRung: 1 }, pressure('high'));

    expect(existsSync(output)).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === 'win32')(
    'stim gc --dry-run at high lists the Cargo target/ of a stopped registered workspace that the acting run deletes',
    async () => {
      const { app, target } = await cargoApp('dry-run-cargo');
      recordWorkspaceUse(app, new Date(Date.now() - DAY_MS));
      const run = (act: boolean) =>
        runLadder(
          {
            ...input(act, async () => pressure('high')),
            fromRung: 1,
            lastRung: 1,
            force: { level: 'high', why: 'requested level' },
          },
          pressure('high'),
        );

      const preview = await run(false);
      expect(preview.actions).toEqual([expect.objectContaining({ rung: 1, workspace: app, outcome: 'would' })]);
      expect(existsSync(target)).toBe(true);

      const acted = await run(true);
      expect(acted.actions).toContainEqual(
        expect.objectContaining({ rung: 1, workspace: app, target, outcome: 'done' }),
      );
      expect(existsSync(join(target, 'debug', '.fingerprint'))).toBe(false);
    },
  );

  test('rung 1 deletes the other outputs of a stopped workspace and reports why it keeps a Cargo target/ git cannot vouch for', async () => {
    const { root } = workspace('mixed', 120 * MINUTE_MS, 'Shutdown');
    mkdirSync(join(root, 'target'));
    writeFileSync(join(root, 'target', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    writeFileSync(join(root, 'target', '.rustc_info.json'), '{}');
    const derived = join(workspaceDir(root), 'derived-data');
    mkdirSync(derived, { recursive: true });
    writeFileSync(join(derived, 'Build.o'), 'x'.repeat(4096));

    const { actions } = await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );

    expect(existsSync(derived)).toBe(false);
    expect(existsSync(join(root, 'target', 'CACHEDIR.TAG'))).toBe(true);
    expect(actions.filter((action) => action.rung === 1)).toEqual([
      expect.objectContaining({ outcome: 'done', detail: expect.stringContaining(`kept ${join(root, 'target')}`) }),
      expect.objectContaining({
        outcome: 'kept',
        target: join(root, 'target'),
        detail: expect.stringContaining('git cannot tell whether it holds tracked files'),
      }),
    ]);
  });

  test('a pass whose last rung freed disk returns the level measured after it', async () => {
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([
      { volume: '/', freeMb: 1024, device: statSync(projects).dev },
    ]);
    const cache = { tool: 'npm', label: 'npm', paths: [projects], command: null, running: /npm/ };
    vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue([{ cache, bytes: 1024, kept: null }]);
    vi.spyOn(unowned, 'cleanToolCache').mockResolvedValue({ outcome: 'done', before: 1024, after: 0, detail: 'x' });
    const remeasure = vi
      .fn<() => Promise<DaemonPressure>>(async () => pressure('normal'))
      .mockResolvedValueOnce(pressure('critical'));
    const operation = testContext({ env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects } });

    const pass = await runLadder({ ...input(true, remeasure), fromRung: 9, operation }, pressure('critical'));

    expect(pass.actions).toContainEqual(expect.objectContaining({ rung: 9, outcome: 'done' }));
    expect(pass.pressure.level).toBe('normal');
  });

  test('the last rung reports the shared cache of each plugin plugins turns on, with the command that clears each, and records no clean', async () => {
    installKnownPlugin('exact', home);
    installPlugin(home, fixtureSource.dir, '@stim-cli/plugin-fixture');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: ['exact', 'fixture'] }));
    vi.stubEnv('USERPROFILE', home);
    const exact = join(home, '.cache', 'exact');
    const fixture = join(home, '.cache', 'fixture');
    for (const cache of [exact, fixture]) {
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, 'toolchain'), 'x'.repeat(4096));
    }
    setExecutor({ ...getExecutor(), findExecutable: () => null });
    vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockResolvedValue({
      commands: [{ pid: process.pid, line: 'node vitest' }],
      cwds: [],
    });
    vi.spyOn(inventory, 'collectInventory').mockRejectedValue(new Error('no inventory fixture'));
    const operation = testContext({
      env: {
        ...process.env,
        STIM_HOME: undefined,
        ANDROID_HOME: projects,
        XDG_CACHE_HOME: undefined,
        XDG_DATA_HOME: undefined,
        GRADLE_USER_HOME: undefined,
      },
    });

    const pass = await runLadder(
      { ...input(true, async () => pressure('critical')), fromRung: 9, operation },
      pressure('critical'),
    );

    const endsWith = (suffix: string) => new RegExp(`${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    expect(pass.actions.filter((action) => action.kind === 'report-tool-cache')).toEqual([
      expect.objectContaining({
        rung: 9,
        target: `Exact's shared cache (${exact})`,
        outcome: 'kept',
        bytes: 0,
        detail: expect.stringMatching(
          endsWith(`; Stim only reports it; clear it (when no Exact build runs) with: rm -rf ${shellQuoted(exact)}`),
        ),
      }),
      expect.objectContaining({
        rung: 9,
        target: `Fixture's shared cache (${fixture})`,
        outcome: 'kept',
        detail: expect.stringMatching(
          endsWith(
            `; Stim only reports it; clear it (when no Fixture build runs) with: rm -rf ${shellQuoted(fixture)}`,
          ),
        ),
      }),
    ]);
    expect(pass.actions.filter((action) => action.kind === 'clean-tool-cache')).toEqual([]);
  });

  test.each([
    { act: true, marked: false, absent: false },
    { act: true, marked: true, absent: false },
    { act: false, marked: true, absent: false },
    { act: true, marked: true, absent: true },
  ])(
    'a shared Metro output preserves selected refusal and absent-path evidence: $act/$marked/$absent',
    async ({ act, marked, absent }) => {
      const { root } = workspace('stopped', 5 * MINUTE_MS, 'Shutdown');
      const sharer = join(projects, 'sharer');
      mkdirSync(sharer);
      upsertProject(sharer, { metroPort: 59124, supervisor: { pid: process.pid, port: 59999 } });
      const store = join(metroCache(), 'app');
      mkdirSync(store, { recursive: true });
      if (marked)
        await marks.markWriter(input().config)({
          path: root,
          at: Date.now(),
          lastActivityAt: Date.now() - DAY_MS,
          kept: null,
        });
      const before = readGcMark(root);
      expect(before?.candidates.some((candidate) => candidate.kind === 'outputs' && candidate.path === store)).toBe(
        marked ? true : undefined,
      );
      if (absent) rmSync(store, { recursive: true });
      const unmarked = marked
        ? null
        : await stages.clearStoppedOutputs({ path: root }, input().config, idlePass.PRESSURE_IDLE_MS, testContext());
      expect(unmarked).toBeNull();
      const level = 'critical';
      const { actions } = await runLadder(
        input(act, async () => pressure(level)),
        pressure(level),
      );
      expect(existsSync(store)).toBe(!absent);
      const keptRow = expect.objectContaining({
        outcome: 'kept',
        target: store,
        workspace: root,
        detail: expect.stringContaining('shares it'),
      });
      expect(actions.filter((action) => action.rung === 1)).toEqual(marked && !absent ? [keptRow] : []);
      const reason = expect.stringContaining('shares it');
      const at = expect.any(String);
      const expected =
        act && marked && !absent
          ? {
              ...before,
              candidates: before?.candidates.map((candidate) =>
                candidate.kind === 'outputs' && candidate.path === store
                  ? { ...candidate, keep: { reason, at } }
                  : candidate,
              ),
            }
          : before;
      expect(readGcMark(root)).toEqual(expected);
    },
  );

  test.each([
    { level: 'high' as const, kept: ['NEWER'] },
    { level: 'critical' as const, kept: [] },
  ])(
    'rung 2 at $level takes the oldest parked devices: until the level clears at high, all at critical',
    async ({ level, kept }) => {
      const sim = { deviceTypeIdentifier: 'iPhone', runtimeIdentifier: 'iOS-26-0', simslimManaged: false };
      vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
      const parked = [
        { ...sim, udid: 'NEWER', name: 'stim-newer', parkedAt: new Date(Date.now() - DAY_MS).toISOString() },
        { ...sim, udid: 'OLDER', name: 'stim-older', parkedAt: new Date(Date.now() - 2 * DAY_MS).toISOString() },
      ];
      saveConfig({ ...loadConfig()!, parked: { ios: parked } });
      const rung2 = () =>
        log.mock.calls.filter(([, event, , fields]) => event === 'pressure_action' && fields?.rung === 2);
      const remeasure = async () => (level === 'high' && rung2().length >= 1 ? pressure('normal') : pressure(level));
      const { actions } = await runLadder(input(false, remeasure), pressure(level));
      const taken = actions.filter((action) => action.rung === 2).map((action) => action.target);
      expect(taken[0]).toBe('OLDER');
      expect(parked.map((device) => device.udid).filter((udid) => !taken.includes(udid))).toEqual(kept);
    },
  );

  test.each(['high clears', 'critical clears', 'abort'] as const)(
    'a completed parked-device action hands off before the next admission: %s',
    async (change) => {
      vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
      const sim = { deviceTypeIdentifier: 'iPhone', runtimeIdentifier: 'iOS-26-0', simslimManaged: false };
      saveConfig({
        ...loadConfig()!,
        parked: {
          ios: ['first', 'second'].map((udid, index) =>
            Object.assign({}, sim, {
              udid,
              name: `stim-${udid}`,
              parkedAt: new Date(index * DAY_MS).toISOString(),
            }),
          ),
        },
      });
      const level = change === 'critical clears' ? 'critical' : 'high';
      let current = pressure(level);
      const controller = new AbortController();
      const owner = await acquireDisk(level === 'critical' ? CRITICAL : LADDER);
      const order: string[] = [];
      let during: string[] = [];
      let critical: ReturnType<typeof requestGcItem> | undefined;
      vi.spyOn(acting, 'executeAction').mockImplementation(async (action) => {
        order.push(action.target);
        if (action.target === 'first') {
          critical = requestGcItem(
            async () => {
              order.push('critical');
              current = pressure('normal');
              if (change === 'abort') controller.abort(new Error('cancelled between parked devices'));
            },
            level === 'critical' ? HARD_FLOOR : CRITICAL,
          );
          await Promise.resolve();
          during = [...order];
        }
        return { status: 'done', bytes: 0, detail: 'device operation settled' };
      });
      try {
        const result = runLadder(
          {
            ...input(true, async () => current),
            fromRung: 2,
            lastRung: 2,
            operation: testContext({ signal: controller.signal }),
            between: owner.boundary,
          },
          current,
        );
        const failure = await result.then(
          () => null,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        expect(failure).toBe(change === 'abort' ? 'cancelled between parked devices' : null);
        expect(during).toEqual(['first']);
        expect(order).toEqual(change === 'critical clears' ? ['first', 'critical', 'second'] : ['first', 'critical']);
      } finally {
        owner.release();
        await critical?.result;
      }
    },
  );

  test.each(['done', 'failed and cleared', 'failed and still critical'] as const)(
    'a resumed tool-cache plan rechecks critical volume eligibility before the next command: %s',
    async (result) => {
      const cache = (name: string) => ({
        tool: name,
        label: name,
        paths: [projects],
        command: null,
        running: /not-running/,
      });
      vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue(
        ['first', 'second'].map((name) => ({
          cache: cache(name),
          bytes: 1024,
          kept: null,
        })),
      );
      let critical: ReturnType<typeof requestGcItem> | undefined;
      const order: string[] = [];
      const owner = await acquireDisk(CRITICAL);
      const clean = vi.spyOn(unowned, 'cleanToolCache').mockImplementation(async (plan) => {
        order.push(plan.cache.label);
        if (plan.cache.label === 'second')
          return { outcome: 'done', before: 1024, after: 0, detail: 'second command settled' };
        vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([
          {
            volume: '/',
            freeMb: (result === 'failed and still critical' ? 5 : 25) * 1024,
            device: statSync(projects).dev,
          },
        ]);
        critical = requestGcItem(async () => {
          order.push('critical');
        }, HARD_FLOOR);
        await Promise.resolve();
        expect(order).toEqual(['first']);
        return {
          outcome: result === 'done' ? 'done' : 'failed',
          before: 1024,
          after: 0,
          detail: 'tool command settled after freeing space',
        };
      });
      try {
        await runLadder(
          {
            ...input(true, async () => pressure('critical')),
            fromRung: 9,
            lastRung: 9,
            operation: testContext({ env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects } }),
            between: owner.boundary,
          },
          pressure('critical'),
        );
        expect(order).toEqual(
          result === 'failed and still critical' ? ['first', 'critical', 'second'] : ['first', 'critical'],
        );
        expect(clean).toHaveBeenCalledTimes(result === 'failed and still critical' ? 2 : 1);
      } finally {
        owner.release();
        await critical?.result;
      }
    },
  );

  test
    .skipIf(process.platform !== 'darwin')
    .each([
      'new activity',
      'pressure cleared',
      'abort',
      'forced cleared',
      'critical to high',
      'already completed',
    ] as const)('a completed dormant workspace releases its claim before the next admission: %s', async (change) => {
    const forced = change === 'forced cleared';
    const first = workspace('first-dormant', 3 * DAY_MS, 'Shutdown');
    const next = workspace('next-dormant', change === 'critical to high' ? 5 * MINUTE_MS : 2 * DAY_MS, 'Shutdown');
    let completed: ReturnType<typeof readDormantStage> = null;
    const controller = new AbortController();
    const reason = new Error('cancel at a completed dormant workspace');
    let current = pressure(change === 'critical to high' ? 'critical' : 'high');
    let finish = () => {};
    const held = new Promise<void>((done) => {
      finish = done;
    });
    const native = vi.mocked(teardown.teardownOwnedIosSim).getMockImplementation();
    if (!native) throw new Error('missing teardown fixture');
    const order: string[] = [];
    vi.mocked(teardown.teardownOwnedIosSim).mockImplementation(async (udid, options) => {
      order.push(udid);
      if (udid === first.udid) await held;
      return native(udid, options);
    });
    const owner = await acquireDisk(LADDER);
    const running = runLadder(
      {
        ...input(true, async () => current),
        fromRung: 4,
        lastRung: 4,
        force: forced ? { level: 'high', why: 'explicit high' } : undefined,
        operation: testContext({ signal: controller.signal }),
        between: owner.boundary,
      },
      current,
    );
    const outcome = running.then(
      () => undefined,
      (error: unknown) => error,
    );
    let higher: ReturnType<typeof requestGcItem> | undefined;
    try {
      await vi.waitFor(() => expect(order).toEqual([first.udid]));
      higher = requestGcItem(async () => {
        order.push('critical');
        expect(readDormantStage(readWorkspaceState(first.root))).not.toBeNull();
        expect(
          await withWorkspaceProcessLock(workspaceDir(first.root), 'native-run', async () => 'free', {
            external: true,
            waitMs: 0,
          }),
        ).toBe('free');
        if (change === 'already completed') {
          await stages.enterDormantStage(dormantAction(next.root, 10 * MINUTE_MS, 'higher owner'), testContext());
          completed = readDormantStage(readWorkspaceState(next.root));
        } else if (change === 'critical to high') current = pressure('high');
        else if (change === 'new activity') recordWorkspaceUse(next.root, new Date());
        else if (change === 'pressure cleared' || forced) {
          current = pressure('normal');
          vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([
            { volume: '/', freeMb: 100 * 1024, device: statSync(home).dev },
          ]);
        } else controller.abort(reason);
      }, CRITICAL);
      await Promise.resolve();
      expect(order).toEqual([first.udid]);
      finish();
      expect(await outcome).toBe(change === 'abort' ? reason : undefined);
      expect(order).toEqual(
        forced || change === 'already completed' ? [first.udid, 'critical', next.udid] : [first.udid, 'critical'],
      );
      expect(deleted).toEqual(forced || change === 'already completed' ? [first.udid, next.udid] : [first.udid]);
      expect(Boolean(readDormantStage(readWorkspaceState(next.root)))).toBe(forced || change === 'already completed');
      expect(change === 'already completed' ? readDormantStage(readWorkspaceState(next.root)) : null).toEqual(
        completed,
      );
      expect(
        change !== 'already completed' ||
          (readDormantStage(readWorkspaceState(next.root))?.deletedDevices.length ?? 0) > 0,
      ).toBe(true);
    } finally {
      finish();
      owner.release();
      await outcome;
      await higher?.result;
    }
  });

  test('the final tool-cache cleanup hands off before inventory reporting starts', async () => {
    const order: string[] = [];
    vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue([
      {
        cache: { tool: 'fixture', label: 'only', paths: [projects], command: null, running: /not-running/ },
        bytes: 1024,
        kept: null,
      },
    ]);
    vi.spyOn(unowned, 'reportedCaches').mockReturnValue([]);
    vi.spyOn(inventory, 'collectInventory').mockImplementation(async () => {
      order.push('inventory');
      throw new Error('no inventory fixture');
    });
    const owner = await acquireDisk(CRITICAL);
    let higher: ReturnType<typeof requestGcItem> | undefined;
    vi.spyOn(unowned, 'cleanToolCache').mockImplementation(async () => {
      order.push('cleanup');
      higher = requestGcItem(async () => {
        order.push('hard floor');
      }, HARD_FLOOR);
      return { outcome: 'done', before: 1024, after: 0, detail: 'cleanup settled' };
    });
    try {
      await runLadder(
        {
          ...input(true, async () => pressure('critical')),
          fromRung: 9,
          lastRung: 9,
          operation: testContext({ env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects } }),
          between: owner.boundary,
        },
        pressure('critical'),
      );
      expect(order).toEqual(['cleanup', 'hard floor', 'inventory']);
    } finally {
      owner.release();
      await higher?.result;
    }
  });

  test('a resumed forced tool cleanup credits none of the next cache already removed by another owner', async () => {
    setExecutor({
      ...getExecutor(),
      runFileAsync: async () => '16\tfixture\n',
    });
    vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockResolvedValue({
      commands: [{ pid: process.pid, line: 'node vitest' }],
      cwds: [{ pid: process.pid, path: projects }],
    });
    const paths = ['first-tool-cache', 'second-tool-cache'].map((name) => join(projects, name));
    for (const path of paths) {
      mkdirSync(path);
      writeFileSync(join(path, 'artifact'), 'x'.repeat(16_384));
    }
    vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue(
      paths.map((path) => ({
        cache: { tool: 'fixture', label: path, paths: [path], command: null, running: /never-a-tool-fixture/ },
        bytes: 16_384,
        kept: null,
      })),
    );
    vi.spyOn(unowned, 'reportedCaches').mockReturnValue([]);
    vi.spyOn(inventory, 'collectInventory').mockRejectedValue(new Error('no inventory fixture'));
    const real = unowned.cleanToolCache;
    const owner = await acquireDisk(CRITICAL);
    let higher: ReturnType<typeof requestGcItem> | undefined;
    vi.spyOn(unowned, 'cleanToolCache').mockImplementation(async (plan, ...args) => {
      const result = await real(plan, ...args);
      if (plan.cache.paths[0] === paths[0])
        higher = requestGcItem(async () => {
          const next = paths[1];
          if (next) rmSync(next, { recursive: true });
        }, HARD_FLOOR);
      return result;
    });
    try {
      const result = await runLadder(
        {
          ...input(true, async () => pressure('critical')),
          fromRung: 9,
          lastRung: 9,
          force: { level: 'critical', why: 'explicit critical' },
          operation: testContext({ env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects } }),
          between: owner.boundary,
        },
        pressure('critical'),
      );
      expect(
        result.actions.filter((action) => action.kind === 'clean-tool-cache' && action.outcome !== 'done'),
      ).toEqual([]);
      expect(paths.some(existsSync)).toBe(false);
      expect(result.actions).toContainEqual(
        expect.objectContaining({
          kind: 'clean-tool-cache',
          target: expect.stringContaining('second-tool-cache'),
          bytes: 0,
        }),
      );
    } finally {
      owner.release();
      await higher?.result;
    }
  });

  test('a whole shared-cache trim settles before critical work and the next cache rechecks its volume', async () => {
    caches('kept-key');
    const first = join(buildCache(), 'ios', 'unused');
    const next = join(metroCache(), 'other-app', 'transform', 'aa');
    const owner = await acquireDisk(CRITICAL);
    let critical: ReturnType<typeof requestGcItem> | undefined;
    const order: string[] = [];
    let firstGone = false;
    let nextPresent = false;
    let during: string[] = [];
    const prune = cacheModule.pruneCache;
    vi.spyOn(cacheModule, 'pruneCache').mockImplementation(async (cache, options) => {
      const result = await prune(cache, options);
      if (cache.dir === buildCache()) {
        order.push('cache settled');
        firstGone = !existsSync(first);
        critical = requestGcItem(async () => {
          order.push('critical');
          nextPresent = existsSync(next);
          vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([
            { volume: '/', freeMb: 100 * 1024, device: statSync(home).dev },
          ]);
        }, HARD_FLOOR);
        await Promise.resolve();
        during = [...order];
      }
      return result;
    });
    try {
      await runLadder(
        { ...input(true, async () => pressure('critical')), fromRung: 3, lastRung: 3, between: owner.boundary },
        pressure('critical'),
      );
      expect(order).toEqual(['cache settled', 'critical']);
      expect(during).toEqual(['cache settled']);
      expect(firstGone).toBe(true);
      expect(nextPresent).toBe(true);
      expect(existsSync(next)).toBe(true);
    } finally {
      owner.release();
      await critical?.result;
    }
  });

  test('rung 3 at high trims a cache over half its cap down to half, keeping protected entries', async () => {
    const { root } = workspace('idle-hour', 60 * MINUTE_MS, 'Shutdown');
    writeWorkspaceState(root, { lastBuild: { cacheKey: 'kept-key' } });
    for (const key of ['kept-key', 'unused']) {
      const entry = join(buildCache(), 'ios', key);
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'App.app'), 'x');
      const at = (Date.now() - 3 * 60 * MINUTE_MS) / 1000;
      utimesSync(entry, at, at);
    }
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
    vi.spyOn(fsUtil, 'measuredDirectorySizeAsync').mockResolvedValue(10 * 1024 ** 3);
    const { actions } = await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );
    expect(actions).toContainEqual(expect.objectContaining({ rung: 3, kind: 'trim-cache', target: buildCache() }));
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(false);
    expect(existsSync(join(buildCache(), 'ios', 'kept-key'))).toBe(true);
  });

  test.each([
    ['compilation cache', sharedCompilationCache, 12, 2],
    ['registered cache', () => join(home, 'registered'), 13, 3],
    ['build cache', buildCache, 14, 4],
    ['fingerprint index', fingerprintIndexDir, 15, 5],
    ['fingerprint memo', () => join(home, 'fingerprint-memo'), 16, 6],
    ['negative delta', sharedCompilationCache, 9, 0],
    ['unreadable volume', () => join(home, 'fingerprint-memo'), null, 0],
  ] as const)(
    'rung 3 at critical reports the volume gain for %s without a size walk',
    async (name, dir, after, freed) => {
      const target = dir();
      const entry = join(target, 'ios', 'artifact');
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'blob'), 'data');
      old(entry);
      if (target === sharedCompilationCache()) register({ dir: target, name, prune: 'atomic' });
      if (name === 'registered cache') register({ dir: target, name, entriesDepth: 2 });
      const walks = vi.spyOn(fsUtil, 'measuredDirectorySizeAsync');
      const volumeReads = vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async (paths) => {
        if (paths[0] !== target) return [];
        const freeMb = existsSync(entry) ? 10 : after;
        return freeMb === null ? [] : [{ volume: home, device: statSync(home).dev, freeMb }];
      });

      const { actions } = await runLadder(
        { ...input(true, async () => pressure('critical')), fromRung: 3, lastRung: 3 },
        pressure('critical'),
      );

      const fields = { rung: 3, kind: 'empty-cache', outcome: 'done', target, bytes: freed * 1024 ** 2 };
      expect(existsSync(entry)).toBe(false);
      expect(walks).not.toHaveBeenCalled();
      expect(volumeReads.mock.calls.map(([paths]) => paths)).toEqual([[target], [target]]);
      expect(actions).toContainEqual(expect.objectContaining(fields));
      expect(log).toHaveBeenCalledWith(
        'info',
        'pressure_action',
        expect.stringContaining(`(${freed ? `${freed}M` : '0K'} freed)`),
        expect.objectContaining(fields),
      );
    },
  );

  test.skipIf(process.platform === 'win32')(
    'rung 3 at critical reports the volume gain of a compilation cache empty that removed only some entries',
    async () => {
      const target = sharedCompilationCache();
      const removable = join(target, 'removable');
      const locked = join(target, 'stuck', 'locked');
      mkdirSync(removable, { recursive: true });
      writeFileSync(join(removable, 'blob'), 'data');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, 'blob'), 'data');
      chmodSync(locked, 0o555);
      register({ dir: target, name: 'compilation cache', prune: 'atomic' });
      vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async (paths) =>
        paths[0] === target
          ? [{ volume: home, device: statSync(home).dev, freeMb: existsSync(removable) ? 10 : 13 }]
          : [],
      );

      const { actions } = await runLadder(
        { ...input(true, async () => pressure('critical')), fromRung: 3, lastRung: 3 },
        pressure('critical'),
      ).finally(() => chmodSync(locked, 0o755));

      expect(existsSync(removable)).toBe(false);
      expect(existsSync(locked)).toBe(true);
      expect(actions).toContainEqual(
        expect.objectContaining({
          rung: 3,
          kind: 'empty-cache',
          target,
          outcome: 'failed',
          bytes: 3 * 1024 ** 2,
          partial: true,
        }),
      );
    },
  );

  test('rung 3 sizes no cache entry at critical, and sizes entries at high only with a bounded walk that does not block', async () => {
    const walks = (level: 'high' | 'critical') => {
      const sync: string[] = [];
      const async: string[] = [];
      const real = getExecutor();
      setExecutor({
        ...real,
        runFile: (file, args, options) => {
          if (file === 'du') sync.push(String(args.at(-1)));
          return real.runFile(file, args, options);
        },
        runFileAsync: async (file, args, options) => {
          if (file !== 'du') return real.runFileAsync(file, args, options);
          async.push(String(args.at(-1)));
          if (args.at(-1) === buildCache()) return `${20 * 1024 * 1024}\t${buildCache()}\n`;
          return real.runFileAsync(file, args, options);
        },
      });
      return { level, sync, async };
    };
    const entry = join(buildCache(), 'ios', 'unused');
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');

    for (const level of ['critical', 'high'] as const) {
      caches('kept-key');
      const hoursAgo = (Date.now() - 3 * 60 * MINUTE_MS) / 1000;
      utimesSync(entry, hoursAgo, hoursAgo);
      const seen = walks(level);
      await runLadder(
        input(true, async () => pressure(level)),
        pressure(level),
      );
      expect(existsSync(entry)).toBe(false);
      expect(seen.sync).toEqual([]);
      const entryWalks = seen.async.filter((path) => path.startsWith(`${buildCache()}${sep}`));
      expect(entryWalks.includes(entry)).toBe(level === 'high');
      expect(entryWalks.length === 0).toBe(level === 'critical');
    }
  });

  test('rung 3 at high removes an entry whose size walk timed out and stops the trim there', async () => {
    caches('kept-key');
    const at = (hours: number) => (Date.now() - hours * 60 * MINUTE_MS) / 1000;
    const oldest = join(buildCache(), 'ios', 'unused');
    const next = join(buildCache(), 'ios', 'kept-key');
    utimesSync(oldest, at(4), at(4));
    utimesSync(next, at(3), at(3));
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
    const real = getExecutor();
    setExecutor({
      ...real,
      runFileAsync: async (file, args, options) => {
        if (file === 'du' && args.at(-1) === buildCache()) return `${20 * 1024 * 1024}\t${buildCache()}\n`;
        if (file === 'du' && args.at(-1) === oldest)
          throw Object.assign(new Error('Command timed out after 60000ms: du'), { code: 'ETIMEDOUT' });
        return real.runFileAsync(file, args, options);
      },
    });

    await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );

    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(next)).toBe(true);
  });

  test('rung 3 at high keeps a cache or the Swift compilation cache whose size walk timed out with a kept action, and logs the failure once per 6 hours', async () => {
    workspace('idle-hour', 60 * MINUTE_MS, 'Shutdown');
    mkdirSync(join(buildCache(), 'ios'), { recursive: true });
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
    const real = getExecutor();
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args, options) => {
        if (file !== 'du') return real.runFileAsync(file, args, options);
        throw Object.assign(new Error('Command timed out after 120000ms: du'), { code: 'ETIMEDOUT' });
      },
    });
    const sizeRecords = () =>
      readFileSync(daemonNdjsonFile(), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line): { event?: unknown; path?: unknown } => JSON.parse(line))
        .filter((record) => record.event === 'size_failed' && record.path === buildCache());
    const kept = (actions: { rung: number | null; kind: string; target: string; outcome: string }[]) =>
      actions.find((action) => action.rung === 3 && action.kind === 'trim-cache' && action.target === buildCache());

    const startedAt = Date.now();
    const first = await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );
    expect(kept(first.actions)).toMatchObject({
      outcome: 'kept',
      detail: 'its size walk did not finish within 120 seconds, so it was left alone',
    });
    expect(sizeRecords()).toEqual([
      expect.objectContaining({
        level: 'warn',
        caller: 'sharedCachesStep',
        reason: 'timeout',
        limitMs: 120_000,
        ms: expect.any(Number),
      }),
    ]);

    const again = await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );
    expect(kept(again.actions)?.outcome).toBe('kept');
    expect(sizeRecords()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 6 * 60 * MINUTE_MS);
    await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );
    expect(sizeRecords()).toHaveLength(2);

    const compilation = join(home, 'compilation-cache');
    mkdirSync(compilation);
    vi.stubEnv('STIM_CACHES_SWIFT_COMPILATION_CACHE_MAX_GB', '1');
    const swift = await runLadder(
      input(true, async () => pressure('high')),
      pressure('high'),
    );
    expect(swift.actions.find((action) => action.rung === 3 && action.target === compilation)).toMatchObject({
      kind: 'empty-cache',
      outcome: 'kept',
      detail: 'its size walk did not finish within 120 seconds, so it was left alone',
    });
    vi.setSystemTime(startedAt);
  });

  test('headroom expiry during cache sizing never starts eviction', async () => {
    caches('kept-key');
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
    const device = statSync(home).dev;
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([{ volume: '/', freeMb: 100 * 1024, device }]);
    const stop = new AbortController();
    const prune = vi.spyOn(cacheModule, 'pruneCache');
    const size = vi.spyOn(fsUtil, 'measuredDirectorySizeAsync').mockImplementation(async () => {
      stop.abort();
      return 20 * 1024 ** 3;
    });
    await expect(
      runLadderToFree({
        operation: testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } }),
        signal: stop.signal,
        device,
        freeMb: 200 * 1024,
        protectedRoot: join(projects, 'build'),
      }),
    ).resolves.toBeUndefined();
    expect(size).toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(true);
  });

  test('a build headroom run goes on to the Metro cache after the build cache could not be sized and was kept', async () => {
    caches('kept-key');
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
    vi.stubEnv('STIM_CACHES_METRO_CACHE_MAX_GB', '1');
    const device = statSync(home).dev;
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([{ volume: '/', freeMb: 100 * 1024, device }]);
    const real = getExecutor();
    const sized: unknown[] = [];
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args, options) => {
        if (file === 'du' && args.at(-1) === buildCache()) throw Object.assign(new Error('du: denied'), { status: 1 });
        if (file === 'du') sized.push(args.at(-1));
        if (file === 'du' && args.at(-1) === metroCache()) return `${4 * 1024 * 1024}\t${metroCache()}\n`;
        return real.runFileAsync(file, args, options);
      },
    });

    await runLadderToFree({
      operation: testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } }),
      signal: new AbortController().signal,
      device,
      freeMb: 200 * 1024,
      protectedRoot: join(projects, 'build'),
    });

    expect(sized).toContain(metroCache());
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(true);
  });

  test('a build headroom run goes on past a build cache trim that evicted nothing', async () => {
    mkdirSync(join(buildCache(), 'ios', 'recent'), { recursive: true });
    const transform = join(metroCache(), 'other-app', 'transform', 'aa');
    mkdirSync(transform, { recursive: true });
    const lastWeek = (Date.now() - 7 * DAY_MS) / 1000;
    utimesSync(transform, lastWeek, lastWeek);
    vi.stubEnv('STIM_CACHES_BUILD_CACHE_MAX_GB', '12');
    vi.stubEnv('STIM_CACHES_METRO_CACHE_MAX_GB', '1');
    const device = statSync(home).dev;
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([{ volume: '/', freeMb: 100 * 1024, device }]);
    const real = getExecutor();
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args, options) => {
        if (file === 'du' && args.at(-1) === buildCache()) return `${20 * 1024 * 1024}\t${buildCache()}\n`;
        if (file === 'du' && args.at(-1) === metroCache()) return `${4 * 1024 * 1024}\t${metroCache()}\n`;
        return real.runFileAsync(file, args, options);
      },
    });

    await runLadderToFree({
      operation: testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } }),
      signal: new AbortController().signal,
      device,
      freeMb: 200 * 1024,
      protectedRoot: join(projects, 'build'),
    });

    const reached = [daemonNdjsonFile(), shortTermLogFile(daemonNdjsonFile())]
      .flatMap((file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []))
      .filter(Boolean)
      .map((line): { event?: unknown; target?: unknown; outcome?: unknown } => JSON.parse(line))
      .filter((record) => record.event === 'pressure_action');
    expect(reached).toEqual([expect.objectContaining({ target: metroCache(), outcome: 'done' })]);
    expect(existsSync(transform)).toBe(false);
  });

  test('a memory-only level never trims a cache or deletes a device', async () => {
    workspace('idle-hour', 60 * MINUTE_MS, 'Shutdown');
    caches('kept-key');
    const { actions } = await runLadder(
      input(true, async () => pressure('critical', 'memory')),
      pressure('critical', 'memory'),
    );
    expect(actions).toEqual([]);
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(true);
    expect(deleted).toEqual([]);
  });

  test('under memory pressure rung 0 shuts down a parked simulator kept booted, and touches no workspace device', async () => {
    const { udid } = workspace('in-use', 60 * MINUTE_MS, 'Booted');
    sims.push({
      udid: 'PARKED',
      name: 'stim-parked (iPhone 17 26.0) park',
      state: 'Booted',
      runtime: 'iOS 26.0',
      deviceTypeIdentifier: 'iPhone',
      available: true,
    });
    saveConfig({
      ...(loadConfig() ?? { version: 2, projects: {}, repos: {} }),
      parked: {
        ios: [
          {
            udid: 'PARKED',
            name: 'stim-parked (iPhone 17 26.0) park',
            deviceTypeIdentifier: 'iPhone',
            runtimeIdentifier: 'iOS 26.0',
            parkedAt: new Date(Date.now() - MINUTE_MS).toISOString(),
            bootedUntil: new Date(Date.now() + 10 * MINUTE_MS).toISOString(),
            simslimManaged: false,
          },
        ],
      },
    });
    const shutDown = vi
      .spyOn(teardown, 'shutDownBootedParkedIosSim')
      .mockResolvedValue({ status: 'torn-down', label: 'stim-parked' });
    const { actions } = await runLadder(
      { ...input(true, async () => pressure('high', 'memory')), sims },
      pressure('high', 'memory'),
    );
    expect(actions).toEqual([
      expect.objectContaining({ rung: 0, kind: 'shut-down-parked-device', target: 'PARKED', outcome: 'done' }),
    ]);
    expect(shutDown).toHaveBeenCalledTimes(1);
    expect(teardown.teardownOwnedIosSim).not.toHaveBeenCalledWith(udid, expect.anything());
  });

  test('a measured stim gc with disk short on another volume idles and deletes nothing on this one', async () => {
    const { root: running } = workspace('running', 5 * MINUTE_MS, 'Booted');
    const { root: stopped } = workspace('stopped', 5 * MINUTE_MS, 'Shutdown');
    const outputs = join(workspaceDir(stopped), 'derived-data');
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, 'Build.o'), 'x');
    const device = statSync(home).dev;
    const disk = [
      { volume: '/', freeMb: 500 * 1024, device },
      { volume: '/Volumes/X', freeMb: 30 * 1024, device: device + 1 },
    ];
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue(disk);
    vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async () => ({
      measurement: {
        disk,
        memory: { level: 'normal', availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
        load1: 0,
        cores: 8,
        bootedSimulators: 1,
        runningEmulators: null,
        interaction: null,
      },
      sims,
      simsError: null,
      devices: await devicesNow(),
    }));

    const ladder = await runForcedLadder({
      levels: ['high'],
      act: true,
      why: 'stim gc at high',
      trigger: 'gc',
      measured: true,
    });

    expect(ladder?.pressure.disk).toBe('high');
    expect(ladder?.levels[0]?.actions.filter((action) => action.outcome === 'done')).toEqual([]);
    expect(readIdleStage(readWorkspaceState(running))).toBeNull();
    expect(existsSync(outputs)).toBe(true);
  });

  test('at critical on another volume it takes nothing from the volume the workspaces and caches are on', async () => {
    const { root } = workspace('idle-five', 5 * MINUTE_MS, 'Shutdown');
    const outputs = join(workspaceDir(root), 'derived-data');
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, 'Build.o'), 'x');
    caches('kept-key');
    const device = statSync(home).dev;
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([
      { volume: '/', freeMb: 500 * 1024, device },
      { volume: '/Volumes/X', freeMb: 1024, device: device + 1 },
    ]);
    const { actions } = await runLadder(
      { ...input(true, async () => pressure('critical')), lastRung: 8 },
      pressure('critical'),
    );
    expect(existsSync(outputs)).toBe(true);
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(true);
    expect(existsSync(join(metroCache(), 'other-app', 'transform', 'aa'))).toBe(true);
    expect(existsSync(memo())).toBe(true);
    expect(actions.filter((action) => action.outcome === 'done')).toEqual([]);
    expect(deleted).toEqual([]);
  });

  test('daemon.mode report plans each rung and deletes nothing', async () => {
    const { udid } = workspace('idle-hour', 60 * MINUTE_MS, 'Shutdown');
    caches('kept-key');
    const { actions } = await runLadder(
      input(false, async () => pressure('critical')),
      pressure('critical'),
    );
    expect(existsSync(join(buildCache(), 'ios', 'unused'))).toBe(true);
    expect(existsSync(join(metroCache(), 'other-app', 'transform', 'aa'))).toBe(true);
    expect(existsSync(memo())).toBe(true);
    expect(sims.some((sim) => sim.udid === udid)).toBe(true);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((action) => action.outcome === 'would')).toBe(true);
    const rungs = actions.map((action) => action.rung);
    expect(rungs).toEqual(rungs.toSorted((a, b) => a - b));
    expect(actions.some((action) => action.rung === 4 && action.kind === 'dormant-stage')).toBe(true);
  });

  function ownedAvd(name: string, port: number, bootedAgoMs: number) {
    const root = join(projects, name);
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    const avdRoot = join(home, 'avds');
    const avdName = `stim-${name}`;
    const avdDir = join(avdRoot, `${avdName}.avd`);
    mkdirSync(join(avdDir, 'snapshots'), { recursive: true });
    writeFileSync(join(avdRoot, `${avdName}.ini`), `path=${avdDir}\n`);
    writeFileSync(join(avdDir, 'config.ini'), 'image.sysdir.1=system-images/android-36/google_apis/arm64-v8a/\n');
    writeFileSync(join(avdDir, 'userdata-qemu.img.qcow2'), Buffer.alloc(256 * 1024, 1));
    writeFileSync(join(avdDir, 'hardware-qemu.ini'), '');
    const bootedAt = (Date.now() - bootedAgoMs) / 1000;
    utimesSync(join(avdDir, 'hardware-qemu.ini'), bootedAt, bootedAt);
    vi.stubEnv('ANDROID_AVD_HOME', avdRoot);
    upsertProject(root, { metroPort: port, platforms: { android: { avdName, owned: true } } });
    recordCreatedDevice('android', avdName);
    recordWorkspaceUse(root, new Date());
    return { root, avdName, avdDir };
  }

  test('rung 4 wipes the user data of an owned emulator not booted for maintenance.olderThanDays, of a workspace in use', async () => {
    const idle = ownedAvd('idle', 59131, 5 * DAY_MS);
    ownedAvd('recent', 59132, DAY_MS);
    vi.spyOn(android, 'resolveOwnedAvdSerialAsync').mockResolvedValue({});
    const wipe = vi.spyOn(teardown, 'teardownOwnedAvd').mockImplementation(async (name) => {
      await wipeAvdUserData(idle.avdDir);
      return { status: 'torn-down', label: name };
    });
    const rung4 = (actions: DaemonLadderAction[]) => actions.filter((action) => action.kind === 'wipe-device-data');

    const preview = await runLadder(
      {
        ...input(false),
        fromRung: 4,
        lastRung: 4,
        measure: true,
        force: { level: 'high', why: 'requested level' },
      },
      pressure('high'),
    );
    expect(rung4(preview.actions)).toEqual([
      expect.objectContaining({
        rung: 4,
        target: idle.avdName,
        workspace: idle.root,
        outcome: 'would',
        bytes: expect.any(Number),
      }),
    ]);
    expect(rung4(preview.actions)[0]?.bytes).toBeGreaterThanOrEqual(256 * 1024);
    expect(wipe).not.toHaveBeenCalled();

    const acted = await runLadder(
      { ...input(true, async () => pressure('high')), fromRung: 4, lastRung: 4 },
      pressure('high'),
    );
    expect(wipe).toHaveBeenCalledExactlyOnceWith(
      idle.avdName,
      expect.objectContaining({
        wipe: true,
        owner: {
          projectPath: idle.root,
          slot: 'default',
          expectedRecord: { avdName: idle.avdName, owned: true },
        },
      }),
    );
    expect(rung4(acted.actions)).toEqual([
      expect.objectContaining({ target: idle.avdName, outcome: 'done', bytes: expect.any(Number) }),
    ]);
    expect(rung4(acted.actions)[0]?.bytes).toBeGreaterThanOrEqual(256 * 1024);
    expect(existsSync(join(idle.avdDir, 'userdata-qemu.img.qcow2'))).toBe(false);
    expect(existsSync(join(idle.avdDir, 'config.ini'))).toBe(true);
  });

  test('rung 4 keeps the data of an owned emulator not booted for days while its emulator runs', async () => {
    const idle = ownedAvd('running', 59133, 5 * DAY_MS);
    vi.spyOn(android, 'resolveOwnedAvdSerialAsync').mockResolvedValue({ serial: 'emulator-5554' });
    const wipe = vi.spyOn(teardown, 'teardownOwnedAvd');

    const { actions } = await runLadder(
      { ...input(true, async () => pressure('high')), fromRung: 4, lastRung: 4 },
      pressure('high'),
    );

    expect(wipe).not.toHaveBeenCalled();
    expect(actions.filter((action) => action.kind === 'wipe-device-data')).toEqual([
      expect.objectContaining({ target: idle.avdName, outcome: 'kept', detail: 'its emulator runs as emulator-5554' }),
    ]);
    expect(existsSync(join(idle.avdDir, 'userdata-qemu.img.qcow2'))).toBe(true);
  });

  test('rung 4 keeps the data of an owned emulator not booted for days in a workspace pinned by maintenance.keep', async () => {
    const idle = ownedAvd('pinned', 59134, 5 * DAY_MS);
    writeFileSync(join(idle.root, '.stim.json'), JSON.stringify({ maintenance: { keep: true } }));
    vi.spyOn(android, 'resolveOwnedAvdSerialAsync').mockResolvedValue({});
    const wipe = vi.spyOn(teardown, 'teardownOwnedAvd');
    const rung4 = (actions: DaemonLadderAction[]) => actions.filter((action) => action.kind === 'wipe-device-data');

    const preview = await runLadder(
      { ...input(false), fromRung: 4, lastRung: 4, force: { level: 'high', why: 'requested level' } },
      pressure('high'),
    );
    const acted = await runLadder(
      { ...input(true, async () => pressure('high')), fromRung: 4, lastRung: 4 },
      pressure('high'),
    );

    expect(rung4(preview.actions)).toEqual([]);
    expect(rung4(acted.actions)).toEqual([]);
    expect(wipe).not.toHaveBeenCalled();
    expect(existsSync(join(idle.avdDir, 'userdata-qemu.img.qcow2'))).toBe(true);
  });

  test('rung 9 removes a system image no AVD uses, keeps the one an AVD uses, and keeps both while an AVD cannot be read', async () => {
    const sdk = join(projects, 'sdk');
    const image = (api: number) => {
      const dir = join(sdk, 'system-images', `android-${api}`, 'google_apis', 'arm64-v8a');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'system.img'), Buffer.alloc(64 * 1024, 1));
      return dir;
    };
    const unused = image(34);
    const used = image(36);
    const oldAt = new Date(Date.now() - 4 * DAY_MS);
    utimesSync(join(unused, 'system.img'), oldAt, oldAt);
    utimesSync(unused, oldAt, oldAt);
    const avdRoot = join(home, 'avds');
    const avdDir = join(avdRoot, 'phone.avd');
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(avdRoot, 'phone.ini'), `path=${avdDir}\n`);
    writeFileSync(join(avdDir, 'config.ini'), 'image.sysdir.1=system-images/android-36/google_apis/arm64-v8a/\n');
    writeFileSync(join(avdRoot, 'broken.ini'), `path=${join(avdRoot, 'missing.avd')}\n`);
    const real = getExecutor();
    setExecutor({ ...real, runFileAsync: (file, args, options) => real.runFileAsync(file, args, options) });
    vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue([]);
    vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockResolvedValue({
      commands: [{ pid: process.pid, line: 'node vitest' }],
      cwds: [],
    });
    const operation = testContext({
      env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: sdk, ANDROID_AVD_HOME: avdRoot },
    });
    const rung9 = async () =>
      (
        await runLadder(
          {
            ...input(true, async () => pressure('critical')),
            fromRung: 9,
            operation,
            force: { level: 'critical', why: 'requested level' },
          },
          pressure('critical'),
        )
      ).actions.filter((action) => action.kind === 'clean-tool-cache');
    const row = (dir: string, outcome: string) =>
      expect.objectContaining({ rung: 9, target: expect.stringContaining(`(${dir})`), outcome });

    expect(await rung9()).toEqual([row(unused, 'kept')]);
    expect(existsSync(unused)).toBe(true);

    rmSync(join(avdRoot, 'broken.ini'));
    expect(await rung9()).toEqual([row(unused, 'done')]);
    expect(existsSync(unused)).toBe(false);
    expect(existsSync(used)).toBe(true);
  });
});

describe('the ladder stim gc forces', () => {
  test('runs every rung at the forced level whatever the measured level', async () => {
    vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
    for (const [udid, days] of [
      ['OLD-PARKED', 10],
      ['NEW-PARKED', 1],
    ] as const) {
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
          parkedAt: new Date(Date.now() - days * DAY_MS).toISOString(),
        },
      });
    }
    const parkedTargets = async () =>
      (
        await runLadder(
          {
            config: loadConfig()!,
            act: false,
            log,
            devices: [],
            simsFailed: false,
            remeasure: async () => pressure('normal'),
            force: { level: 'high', why: 'stim gc' },
            fromRung: 2,
          },
          pressure('normal'),
        )
      ).actions.flatMap((action) => (action.kind === 'delete-parked-device' ? [action.target] : []));

    expect(await parkedTargets()).toEqual(['OLD-PARKED', 'NEW-PARKED']);
  });

  test('in a scoped home it deletes the parked simulators its ledger lists and keeps the others', async () => {
    const parked = ['OWNED', 'FOREIGN'].map((udid) => ({
      udid,
      name: `stim-${udid} (iPhone 17 26.0)`,
      runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-0',
      deviceTypeIdentifier: 'iPhone',
      simslimManaged: false,
      parkedAt: new Date(Date.now() - DAY_MS).toISOString(),
    }));
    const config = { version: 2 as const, projects: {}, repos: {}, parked: { ios: parked } };
    saveConfig(config);
    for (const { udid, name } of parked)
      sims.push({
        udid,
        name,
        state: 'Shutdown',
        runtime: 'iOS 26.0',
        deviceTypeIdentifier: 'iPhone',
        available: true,
      });
    recordCreatedDevice('ios', 'OWNED');
    const simctl: string[][] = [];
    const unexpected = (file: string, args: readonly string[] = []) => {
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    };
    setExecutor({
      runFile: unexpected,
      runFileQuiet: (file, args) => (file === 'ps' ? '' : unexpected(file, args)),
      runFileQuietAsync: async (file, args) => unexpected(file, args),
      spawn: (cmd, args) => unexpected(cmd, args),
      findExecutable: () => null,
      runFileAsync: async (file, args) => {
        if (file !== 'xcrun' || args[0] !== 'simctl') return unexpected(file, args);
        simctl.push(args);
        if (args[1] === 'list')
          return JSON.stringify({
            devices: {
              'com.apple.CoreSimulator.SimRuntime.iOS-26-0': sims.map((sim) => ({ ...sim, isAvailable: true })),
            },
          });
        if (args[1] === 'delete') return '';
        return unexpected(file, args);
      },
    });
    const ladder = async (act: boolean) =>
      (
        await runLadder(
          {
            config,
            act,
            log,
            devices: [],
            sims,
            simsFailed: false,
            remeasure: async () => pressure('high'),
            force: { level: 'high', why: 'stim gc' },
            fromRung: 2,
            lastRung: 2,
          },
          pressure('normal'),
        )
      ).actions.map(({ target, outcome }) => [target, outcome]);

    expect(await ladder(false)).toEqual([
      ['OWNED', 'would'],
      ['FOREIGN', 'kept'],
    ]);
    expect(simctl).toEqual([]);

    expect(await ladder(true)).toEqual([
      ['OWNED', 'done'],
      ['FOREIGN', 'kept'],
    ]);
    expect(simctl.filter((args) => args[1] === 'delete')).toEqual([['simctl', 'delete', 'OWNED']]);
    expect(readParked('ios').map((record) => record.udid)).toEqual(['FOREIGN']);
  });

  const forced = (
    level: 'high' | 'critical',
    fromRung: number,
    operation = testContext(),
    { measured = false, lastRung }: { measured?: boolean; lastRung?: number } = {},
  ) => {
    const config = loadConfig();
    if (!config) throw new Error('the test home has no config');
    return runLadder(
      {
        config,
        act: false,
        log,
        devices: [],
        simsFailed: false,
        remeasure: async () => pressure('normal'),
        force: { level, why: 'stim gc', measured },
        fromRung,
        ...(lastRung === undefined ? {} : { lastRung }),
        operation,
      },
      pressure('normal'),
    );
  };

  test.skipIf(process.platform === 'win32')(
    'rung 9 plans external tool cache cleaners at high and critical on short volumes, never from a scoped home',
    async () => {
      setExecutor({
        ...getExecutor(),
        runFileAsync: async (file) => (file === 'du' ? `8\t${projects}\n` : ''),
        runFileQuietAsync: async (file) =>
          file === 'ps' ? `${process.pid} node vitest\n` : file === 'lsof' ? `p${process.pid}\nn/\n` : null,
        findExecutable: (name) => (name === 'npm' ? '/usr/local/bin/npm' : null),
      });
      mkdirSync(join(projects, '.npm', '_cacache'), { recursive: true });
      const unscoped = testContext({
        env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects, npm_config_cache: join(projects, '.npm') },
      });
      const planned = async (
        level: 'high' | 'critical',
        operation = unscoped,
        options: { measured?: boolean; lastRung?: number } = {},
      ) => (await forced(level, 9, operation, options)).actions.filter((action) => action.kind === 'clean-tool-cache');

      expect(await planned('high')).toEqual([expect.objectContaining({ rung: 9, outcome: 'would' })]);
      expect(await planned('high', testContext())).toEqual([]);
      expect(await planned('critical', testContext())).toEqual([]);
      expect(await planned('critical')).toEqual([expect.objectContaining({ rung: 9, outcome: 'would' })]);
      expect(await planned('critical', unscoped, { lastRung: 8 })).toEqual([]);

      const cacheDevice = statSync(join(projects, '.npm')).dev;
      const disk = vi.spyOn(daemonMeasure, 'measureDisk');
      disk.mockResolvedValue([{ volume: '/', freeMb: 500 * 1024, device: cacheDevice }]);
      expect(await planned('high', unscoped, { measured: true })).toEqual([]);
      expect(await planned('critical', unscoped, { measured: true })).toEqual([]);
      disk.mockResolvedValue([{ volume: '/', freeMb: 25 * 1024, device: cacheDevice }]);
      expect(await planned('high', unscoped, { measured: true })).toEqual([
        expect.objectContaining({ rung: 9, outcome: 'would' }),
      ]);
      disk.mockResolvedValue([{ volume: '/', freeMb: 1024, device: cacheDevice }]);
      expect(await planned('critical', unscoped, { measured: true })).toEqual([
        expect.objectContaining({ rung: 9, outcome: 'would' }),
      ]);
      disk.mockResolvedValue([
        { volume: '/', freeMb: 1024, device: cacheDevice + 1 },
        { volume: '/', freeMb: 500 * 1024, device: cacheDevice },
      ]);
      expect(await planned('critical', unscoped, { measured: true })).toEqual([
        expect.objectContaining({
          rung: 9,
          outcome: 'kept',
          detail: expect.stringContaining('not under the critical level'),
        }),
      ]);
    },
  );

  test('rung 9 removes the toolchains no known project uses from high, never from a build or a scoped home', async () => {
    const cache = { tool: 'node', label: 'Node v20.1.0 (nvm)', paths: [projects], command: null, running: /x/ };
    vi.spyOn(toolchains, 'surveyToolchains').mockResolvedValue([{ cache, bytes: 1024, kept: null }]);
    vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue([]);
    const unscoped = testContext({ env: { ...process.env, STIM_HOME: undefined } });
    const planned = async (operation = unscoped, options: { lastRung?: number } = {}) =>
      (await forced('high', 9, operation, options)).actions.filter((action) => action.kind === 'clean-tool-cache');

    expect(await planned()).toEqual([
      expect.objectContaining({ rung: 9, target: `Node v20.1.0 (nvm) (${projects})`, outcome: 'would' }),
    ]);
    expect(await planned(unscoped, { lastRung: 8 })).toEqual([]);
    expect(await planned(testContext())).toEqual([]);
  });

  test.skipIf(process.platform === 'win32')(
    "the stim-daemon's rung 9 runs at most hourly by the clock its disk passes share, whichever thread runs them",
    async () => {
      setExecutor({
        ...getExecutor(),
        runFileAsync: async (file) => (file === 'du' ? `8\t${projects}\n` : ''),
        runFileQuietAsync: async (file) =>
          file === 'ps' ? `${process.pid} node vitest\n` : file === 'lsof' ? `p${process.pid}\nn/\n` : null,
        findExecutable: (name) => (name === 'npm' ? '/usr/local/bin/npm' : null),
      });
      mkdirSync(join(projects, '.npm', '_cacache'), { recursive: true });
      vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([
        { volume: '/', freeMb: 1024, device: statSync(join(projects, '.npm')).dev },
      ]);
      const operation = testContext({
        env: { ...process.env, STIM_HOME: undefined, ANDROID_HOME: projects, npm_config_cache: join(projects, '.npm') },
      });
      const cleaned = async (cadence: BigInt64Array) =>
        (
          await runDiskPass(
            { act: false, pressure: pressure('critical'), devices: [], sims: [], requested: false },
            log,
            operation,
            cadence,
          )
        ).actions.filter((action) => action.kind === 'clean-tool-cache');

      const ranRecently = new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length);
      ranRecently[LADDER_CLOCK_SLOTS.unowned] = BigInt(Date.now() - 10 * MINUTE_MS);
      expect(await cleaned(ranRecently)).toEqual([]);

      const neverRan = new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length);
      const before = Date.now();
      expect(await cleaned(neverRan)).toEqual([expect.objectContaining({ rung: 9, outcome: 'would' })]);
      expect(Number(neverRan[LADDER_CLOCK_SLOTS.unowned])).toBeGreaterThanOrEqual(before);
      expect(await cleaned(neverRan)).toEqual([]);
    },
  );

  test("the stim-daemon's disk pass tries a resting cleanup again below the hard floor, for a waiting command and for a gc request", async () => {
    vi.stubEnv('STIM_DISK_HARD_FLOOR_GB', '5');
    const rests: (boolean | undefined)[] = [];
    let joins = false;
    let falls = false;
    vi.spyOn(ladderModule, 'runLadder').mockImplementation(async (ladder, level) => {
      await ladder.remeasure();
      if (falls) free(4);
      if (joins)
        void requestGcPass(
          'high',
          'manual',
          async () => {
            throw new Error('the request started a pass of its own');
          },
          () => {},
        );
      rests.push(await ladder.restsCleanups?.());
      return { actions: [], pressure: level };
    });
    const disk = vi.spyOn(daemonMeasure, 'measureDisk');
    const pass = (requested: boolean) =>
      runDiskPass({ act: true, pressure: pressure('critical'), devices: [], sims: [], requested }, log, testContext());
    const free = (gb: number) =>
      disk.mockResolvedValue([{ volume: '/', freeMb: gb * 1024, device: statSync(projects).dev }]);

    free(10);
    await pass(false);
    await pass(true);
    joins = true;
    await pass(false);
    joins = false;
    falls = true;
    await pass(false);
    expect(rests).toEqual([true, false, false, false]);
  });

  test("the stim-daemon's toolchain and cache surveys at high run at most hourly on their own clocks", async () => {
    const survey = vi.spyOn(toolchains, 'surveyToolchains').mockResolvedValue([]);
    const caches = vi.spyOn(unowned, 'surveyToolCaches').mockResolvedValue([]);
    vi.spyOn(inventory, 'collectInventory').mockResolvedValue({
      devices: [],
      runtimes: [],
      systemImages: [],
      notices: [],
    });
    vi.spyOn(daemonMeasure, 'measureDisk').mockResolvedValue([
      { volume: '/', freeMb: 30 * 1024, device: statSync(projects).dev },
    ]);
    const operation = testContext({ env: { ...process.env, STIM_HOME: undefined } });
    const clocks = new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length);
    const pass = () =>
      runDiskPass(
        { act: false, pressure: pressure('high'), devices: [], sims: [], requested: false },
        log,
        operation,
        clocks,
      );

    await pass();
    await pass();
    expect(survey).toHaveBeenCalledTimes(1);
    expect(caches).toHaveBeenCalledTimes(1);
    expect(clocks[LADDER_CLOCK_SLOTS['unowned high']]).toBeGreaterThan(0n);
    expect(clocks[LADDER_CLOCK_SLOTS.unowned]).toBe(0n);
  });
});

describe('the ladder a build runs for its headroom', () => {
  let DEVICE: number;
  beforeEach(() => {
    DEVICE = statSync(home).dev;
  });

  function parked(count: number) {
    vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
    vi.spyOn(gcDevices, 'deleteParkedSims').mockImplementation(async (taken) => {
      deleted.push(...taken.map((sim) => sim.udid));
      for (const sim of taken) recordGcResult('parkedDevice', 'done', sim.name);
      return taken.length;
    });
    const sim = { deviceTypeIdentifier: 'iPhone', runtimeIdentifier: 'iOS-26-0', simslimManaged: false };
    const config = loadConfig();
    if (!config) throw new Error('the test home has no config');
    saveConfig({
      ...config,
      parked: {
        ios: Array.from({ length: count }, (_, index) => ({
          ...sim,
          udid: `PARKED-${index}`,
          name: `stim-parked-${index}`,
          parkedAt: new Date(Date.now() - (10 - index) * DAY_MS).toISOString(),
        })),
      },
    });
  }

  function freeOnBuildDevice(startGb: number, perDeletionGb: number) {
    const disk = vi.spyOn(daemonMeasure, 'measureDisk');
    disk.mockImplementation(async () => [
      { volume: '/', freeMb: (startGb + deleted.length * perDeletionGb) * 1024, device: DEVICE },
      { volume: '/other', freeMb: 1024, device: DEVICE + 1 },
    ]);
    return disk;
  }

  const run = (targetGb: number, device = DEVICE, act?: boolean) =>
    runLadderToFree({
      operation: testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } }),
      signal: new AbortController().signal,
      device,
      freeMb: targetGb * 1024,
      act,
      protectedRoot: join(projects, 'build'),
    });

  test('frees only what the target needs on the build device, below and above disk.minFreeGb, and ignores other volumes', async () => {
    parked(4);
    freeOnBuildDevice(22, 1);
    await run(24);
    expect(deleted).toEqual(['PARKED-0', 'PARKED-1']);

    deleted.length = 0;
    freeOnBuildDevice(35, 5);
    await run(50);
    expect(deleted).toEqual(['PARKED-0', 'PARKED-1', 'PARKED-2']);

    deleted.length = 0;
    freeOnBuildDevice(10, 0);
    await run(24);
    expect(deleted).toEqual(['PARKED-0']);

    deleted.length = 0;
    freeOnBuildDevice(10, 1);
    await run(24, DEVICE + 1);
    expect(deleted).toEqual([]);
  });

  test('a disk pass on the owner measures again before it acts, so a level that fell from critical to high takes only what high needs', async () => {
    parked(3);
    vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(async () => [
      { volume: '/', freeMb: (30 + deleted.length * 20) * 1024, device: DEVICE },
    ]);
    const critical: DaemonPressure = { ...pressure('critical'), reasons: ['critical when the pass was asked'] };

    await runDiskPass({ act: true, pressure: critical, devices: [], sims: [], requested: false }, log, testContext());

    expect(deleted).toEqual(['PARKED-0']);
  });

  test('a disk pass logs one pressure_pass record with the free disk its own readings measured at its start and end', async () => {
    parked(2);
    vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(async () => [
      { volume: '/', freeMb: (30 + deleted.length * 2) * 1024, device: DEVICE },
    ]);

    await runDiskPass(
      { act: true, pressure: pressure('high'), devices: [], sims: [], requested: false },
      log,
      testContext(),
    );

    const passes = log.mock.calls.filter(([, event]) => event === 'pressure_pass');
    expect(deleted.length).toBeGreaterThan(0);
    expect(passes).toEqual([
      [
        'info',
        'pressure_pass',
        expect.any(String),
        expect.objectContaining({
          act: true,
          volumes: [
            {
              volume: '/',
              device: DEVICE,
              freeBeforeBytes: 30 * GIB,
              freeAfterBytes: (30 + deleted.length * 2) * GIB,
              freeDeltaBytes: deleted.length * 2 * GIB,
            },
          ],
        }),
      ],
    ]);
  });

  test('an acting stim gc reports the free disk it measured before and after beside what it removed', async () => {
    let reads = 0;
    vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(async () => [
      { volume: '/', freeMb: (reads++ === 0 ? 10 : 12) * 1024, device: DEVICE },
    ]);

    const { run: gcRun } = await runGcPass({ level: 'normal', client: 'manual' }, testContext(), () => {});

    expect(gcRun.freeDisk).toEqual([
      { volume: '/', device: DEVICE, freeBeforeBytes: 10 * GIB, freeAfterBytes: 12 * GIB, freeDeltaBytes: 2 * GIB },
    ]);
    expect(formatGcSummary(gcRun, { act: true, chosen: false, detail: '' })[1]).toContain(
      'Measured free disk on / 10.0G -> 12.0G (+2.0G).',
    );
  });

  test('a headroom read that outlives its deadline releases the owner before the filesystem answers', async () => {
    vi.useFakeTimers();
    let finish!: (disk: Awaited<ReturnType<typeof daemonMeasure.measureDisk>>) => void;
    vi.spyOn(daemonMeasure, 'measureDisk').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const asked = requestGcItem(() => run(24), LADDER);
    const next = vi.fn<() => Promise<boolean>>(async () => true);
    const waiting = requestGcItem(next);
    await vi.advanceTimersByTimeAsync(60_000);
    await asked.result;
    await expect(waiting.result).resolves.toBe(true);
    expect(next).toHaveBeenCalledOnce();
    finish([]);
    await Promise.resolve();
  });

  test.each(['report', 'off'] as const)(
    'a queued headroom turn respects a change to %s mode before grant',
    async (mode) => {
      parked(2);
      freeOnBuildDevice(10, 1);
      const turn = await acquireDisk(LADDER);
      const asked = requestGcItem(() => run(24, DEVICE, true), LADDER);
      const config = loadConfig();
      if (!config) throw new Error('missing config');
      saveConfig({ ...config, daemon: { ...config.daemon, mode } });
      turn.release();
      await asked.result;
      expect(deleted).toEqual([]);
    },
  );

  test('a queued headroom turn remeasures prior cleanup and starts no duplicate deletion when its target is met', async () => {
    parked(2);
    let freeMb = 10 * 1024;
    const disk = vi
      .spyOn(daemonMeasure, 'measureDisk')
      .mockImplementation(async () => [{ volume: '/', freeMb, device: DEVICE }]);
    const turn = await acquireDisk(LADDER);
    const asked = requestGcItem(() => run(24), LADDER);
    expect(disk).not.toHaveBeenCalled();
    freeMb = 30 * 1024;
    turn.release();
    await asked.result;
    expect(deleted).toEqual([]);
    expect(disk).toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')(
  'the dormant stage for dependencies (skipped on win32, where Stim cannot list the running processes)',
  () => {
    test('after idle.dormantDays it deletes trees holding their own bytes or of unknown size, even ones worktree warm cannot restore, and keeps a workspace idle less long', async () => {
      vi.setSystemTime(Date.now() + 2 * DAY_MS);
      resetExecutor();
      const real = getExecutor();
      setExecutor({
        ...real,
        runFileQuiet: (file, args, opts) =>
          file === 'git' ? real.runFileQuiet(file, args, opts) : file === 'ps' ? '' : null,
        runFileQuietAsync: async (file, args, opts) =>
          file === 'ps' ? `${process.pid} node\n` : real.runFileQuietAsync(file, args, opts),
      });
      const repo = join(projects, 'repo');
      mkdirSync(join(repo, 'ios'), { recursive: true });
      const git = (args: string) => execSync(`git ${args}`, { cwd: repo, encoding: 'utf-8', timeout: 15_000 });
      git('init -q -b main');
      git('config user.email test@example.com');
      git('config user.name test');
      writeFileSync(join(repo, '.gitignore'), 'node_modules/\nios/Pods/\n');
      writeFileSync(join(repo, 'package.json'), '{}');
      writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
      writeFileSync(join(repo, 'ios', 'Podfile.lock'), 'PODFILE CHECKSUM: 1\n');
      git('add -A');
      git('commit -q -m init');
      const trees = (root: string) => [join(root, 'node_modules'), join(root, 'ios', 'Pods')];
      for (const tree of trees(repo)) mkdirSync(join(tree, 'pkg'), { recursive: true });
      writeFileSync(join(repo, 'node_modules', 'pkg', 'file'), 'x');
      writeFileSync(join(repo, 'ios', 'Pods', 'Manifest.lock'), 'PODFILE CHECKSUM: 1\n');
      const worktree = (name: string) => {
        git(`worktree add -q "${join(projects, name)}" -b ${name}`);
        const root = realpathSync.native(join(projects, name));
        for (const tree of trees(root)) mkdirSync(join(tree, 'pkg'), { recursive: true });
        writeFileSync(join(root, 'node_modules', 'pkg', 'file'), 'x');
        writeFileSync(join(root, 'ios', 'Pods', 'Manifest.lock'), 'PODFILE CHECKSUM: 1\n');
        upsertProject(root, { metroPort: null });
        ensureWorkspaceStorage(root);
        return root;
      };
      const old = worktree('old');
      const recent = worktree('recent');
      writeFileSync(join(old, 'pnpm-lock.yaml'), 'lockfileVersion: 9\npackages: {}\n');
      recordWorkspaceUse(old, new Date(Date.now() - 4 * DAY_MS));
      recordWorkspaceUse(recent, new Date(Date.now() - DAY_MS / 2));
      const cache = (path: string, privateBytes: number) =>
        writeCacheFile(diskUsageCacheFile(path), {
          path,
          measuredAt: new Date().toISOString(),
          bytes: 2 * 1024 ** 3,
          privateBytes,
          signature: treeSignature(path),
        });
      cache(join(old, 'node_modules'), 2 * REAL_BYTES_THRESHOLD);
      cache(join(recent, 'node_modules'), 2 * REAL_BYTES_THRESHOLD);

      const actions = await runDormantDependencies({
        config: loadConfig(),
        act: true,
        log,
        devices: [],
        simsFailed: false,
      });

      expect(actions).toEqual([
        expect.objectContaining({
          rung: 4,
          kind: 'delete-dependencies',
          target: join(old, 'node_modules'),
          outcome: 'done',
          restore: 'stim worktree warm',
        }),
        expect.objectContaining({ kind: 'delete-dependencies', target: join(old, 'ios', 'Pods'), outcome: 'done' }),
      ]);
      expect(existsSync(join(old, 'node_modules'))).toBe(false);
      expect(existsSync(join(old, 'ios', 'Pods'))).toBe(false);
      expect(readJsonObject(workspaceLightenedFile(old))?.dirs).toEqual([
        join(old, 'node_modules'),
        join(old, 'ios', 'Pods'),
      ]);
      expect(existsSync(join(recent, 'node_modules'))).toBe(true);
    }, 20_000);
  },
);

describe.skipIf(process.platform === 'win32')('critical linked-worktree cleanup', () => {
  let main: string;

  beforeEach(() => {
    vi.setSystemTime(Date.now() + 3 * DAY_MS);
    const real = getExecutor();
    setExecutor({
      ...real,
      runFileQuiet: (file, args, opts) =>
        file === 'git' ? real.runFileQuiet(file, args, opts) : file === 'ps' ? '' : null,
      runFileQuietAsync: async (file, args, opts) => {
        if (file === 'ps') return `${process.pid} ${args.includes('pid=,ppid=') ? process.ppid : 'node'}\n`;
        if (file === 'lsof') return `p${process.pid}\nn${process.cwd()}\n`;
        return real.runFileQuietAsync(file, args, opts);
      },
    });
    main = join(projects, 'main');
    mkdirSync(join(main, 'ios'), { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(main, '.gitignore'), 'node_modules/\nios/Pods/\n');
    writeFileSync(join(main, 'ios', 'Podfile.lock'), 'PODFILE CHECKSUM: 1\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    saveConfig({ version: 2, projects: {}, repos: {}, idle: { dormantDays: 1, sourceDormantDays: 1 } });
  });

  function git(...args: string[]) {
    execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { cwd: main });
  }

  function tree(
    name: string,
    bytes: number,
    dir = 'node_modules',
    privateBytes: number | null = bytes,
    idleMs = 2 * DAY_MS,
  ) {
    const root = join(projects, name);
    if (!existsSync(root)) git('worktree', 'add', '-q', '-b', name, root);
    upsertProject(root, { metroPort: null });
    recordWorkspaceUse(root, new Date(Date.now() - idleMs));
    const path = join(root, dir);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'installed'), 'fixture dependency');
    writeCacheFile(diskUsageCacheFile(path), {
      path,
      measuredAt: new Date().toISOString(),
      bytes,
      ...(privateBytes === null ? {} : { privateBytes }),
      signature: treeSignature(path),
    });
    return path;
  }

  async function ageMeasurement(path: string, hours: number) {
    const file = diskUsageCacheFile(path);
    const measurement = readJsonObject(file);
    const cloneGroup = await dependencyCloneGroup(path);
    if (!measurement || cloneGroup === null) throw new Error('missing fixture measurement or clone group');
    writeCacheFile(file, {
      ...measurement,
      cloneGroup,
      measuredAt: new Date(Date.now() - hours * 60 * MINUTE_MS).toISOString(),
    });
  }

  function setIdle(idle: { dormantDays: number; sourceDormantDays: number }) {
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    saveConfig({ ...config, idle });
  }

  const mark = () =>
    runDormantDependencies({
      config: loadConfig(),
      act: false,
      marks: true,
      log,
      devices: [],
      simsFailed: false,
      operation: testContext(),
    });

  const run = (level: 'high' | 'critical', options: Partial<Parameters<typeof runLadder>[0]> = {}) => {
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    return runLadder(
      {
        config,
        act: true,
        log,
        devices: [],
        simsFailed: false,
        remeasure: async () => pressure(level),
        fromRung: 10,
        operation: testContext(),
        ...options,
      },
      pressure(level),
    );
  };

  function activeSession(app: string): string {
    const sessions = join(home, '.claude', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const active = join(sessions, `${process.pid}.json`);
    writeFileSync(active, JSON.stringify({ pid: process.pid, sessionId: 'active', cwd: app }));
    return active;
  }

  test('critical pressure reclaims marked idle linked builds inside worktree grace, retaining locks and keypairs', async () => {
    const root = join(projects, 'swift-rust');
    const app = join(root, 'apps', 'apple');
    const build = join(app, '.build');
    const target = join(root, 'target');
    git('worktree', 'add', '-q', '-b', 'swift-rust', root);
    mkdirSync(build, { recursive: true });
    writeFileSync(join(app, 'Package.swift'), '');
    writeFileSync(join(build, 'build.db'), 'output');
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\n');
    writeFileSync(join(root, '.gitignore'), 'target/\n.build/\n');
    const artifacts = ['debug', 'aarch64-apple-ios/debug'].map((name) => {
      const dir = join(target, name);
      mkdirSync(join(dir, '.fingerprint'), { recursive: true });
      mkdirSync(join(dir, 'deps'));
      writeFileSync(join(dir, '.cargo-lock'), '');
      const artifact = join(dir, 'deps', 'lib.rlib');
      writeFileSync(artifact, 'recent');
      return artifact;
    });
    const keypair = join(target, 'app-keypair.json');
    writeFileSync(keypair, 'keep');
    const config = { projects: {}, repos: {}, maintenance: { managedFolders: [projects] } };
    saveConfig(config);
    const at = Date.now() - 10 * MINUTE_MS;
    recordWorkspaceUse(root, new Date(at));
    const alias = join(home, 'checkout-link');
    symlinkSync(root, alias, 'dir');
    await marks.markWriter(config)({ path: alias, at, lastActivityAt: at, kept: null });
    const runOutputs = (level: 'high' | 'critical', act = true) =>
      run(level, {
        act,
        fromRung: 1,
        lastRung: 1,
        force: { level, why: 'explicit gc' },
      });
    await runOutputs('high');
    expect(artifacts.every(existsSync)).toBe(true);
    expect(existsSync(build)).toBe(true);
    git('worktree', 'lock', root);
    await runOutputs('critical');
    expect(artifacts.every(existsSync)).toBe(true);
    expect(existsSync(build)).toBe(true);
    git('worktree', 'unlock', root);
    const active = activeSession(app);
    await runOutputs('critical');
    expect(artifacts.every(existsSync)).toBe(true);
    expect(existsSync(build)).toBe(true);
    rmSync(active);
    const preview = await runOutputs('critical', false);
    expect(preview.actions.filter(({ outcome }) => outcome === 'would').map((action) => action.target)).toEqual(
      expect.arrayContaining([target, build]),
    );
    expect(artifacts.every(existsSync)).toBe(true);
    expect(existsSync(build)).toBe(true);
    await runOutputs('critical');
    expect(artifacts.some(existsSync)).toBe(false);
    expect(existsSync(build)).toBe(false);
    expect(readFileSync(keypair, 'utf8')).toBe('keep');
    expect(existsSync(join(root, 'Cargo.toml'))).toBe(true);
  }, 20_000);

  async function registeredCargoOutput(nested: boolean, freeGb: number) {
    const root = join(projects, 'registered');
    git('worktree', 'add', '-q', '-b', 'registered', root);
    const app = nested ? join(root, 'apps', 'native') : root;
    const target = join(app, 'target');
    const profile = join(target, 'debug');
    mkdirSync(join(profile, '.fingerprint'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'target/\n');
    writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    writeFileSync(join(profile, '.cargo-lock'), '');
    upsertProject(app, { metroPort: null });
    recordWorkspaceUse(app, new Date(Date.now() - DAY_MS));
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    await marks.markWriter(config)({ path: app, at: Date.now(), lastActivityAt: null, kept: null });
    const device = statSync(home).dev;
    vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([
      { volume: '/', device, freeMb: freeGb * 1024 },
      { volume: '/other', device: device + 1, freeMb: 1024 },
    ]);
    const runOutputs = (act: boolean) =>
      run('critical', {
        fromRung: 1,
        lastRung: 1,
        act,
        force: { level: 'critical', why: 'measured pressure', measured: true },
      });
    return { app, target, profile, runOutputs };
  }

  test('a registered linked root on a critical volume keeps its target until the active session ends', async () => {
    const { app, target, profile, runOutputs } = await registeredCargoOutput(false, 1);
    const active = activeSession(app);
    const busy = await runOutputs(true);
    expect(busy.actions).toContainEqual(expect.objectContaining({ target, outcome: 'kept' }));
    expect(existsSync(join(profile, '.fingerprint'))).toBe(true);
    rmSync(active);
    await runOutputs(true);
    expect(existsSync(join(profile, '.fingerprint'))).toBe(false);
  });

  test('a session hosted on another machine does not keep a linked target, and an unreadable placement does', async () => {
    const { app, target, profile, runOutputs } = await registeredCargoOutput(false, 1);
    writeWorkspaceState(app, { ...readWorkspaceState(app), ios: { host: { machine: 'mini', session: '' } } });
    const unreadable = await runOutputs(true);
    expect(unreadable.actions).toContainEqual(expect.objectContaining({ target, outcome: 'kept' }));
    expect(existsSync(join(profile, '.fingerprint'))).toBe(true);

    const macos = {
      launchId: 'launch',
      arguments: [],
      product: 'App',
      bundle: 'App.app',
      bundleId: 'com.example.app',
      executable: 'App',
      build: { state: 'ok', startedAt: new Date(Date.now() - DAY_MS).toISOString() },
      host: {
        machine: 'mini',
        session: '00000000-0000-4000-8000-000000000001',
        appSlot: 1,
        appAttempt: 'attempt',
        bundleId: 'com.example.app.hosted1',
        agent: { driver: 'none', setting: 'hosting.agentDriver' },
      },
    };
    writeWorkspaceState(app, { ...readWorkspaceState(app), ios: undefined, macos });
    expect(readMacosRecord(app)?.host?.machine).toBe('mini');
    await runOutputs(true);
    expect(existsSync(join(profile, '.fingerprint'))).toBe(false);
    expect(readMacosRecord(app)?.host).toEqual(macos.host);
  });

  test.each([
    { location: 'nested app', freeGb: 1 },
    { location: 'root on a high volume', freeGb: 25 },
  ])('a critical pass still clears ordinary registered Cargo output at a $location', async ({ location, freeGb }) => {
    const { app, profile, runOutputs } = await registeredCargoOutput(location === 'nested app', freeGb);
    const preview = await runOutputs(false);
    expect(preview.actions).toContainEqual(expect.objectContaining({ workspace: app, outcome: 'would' }));
    expect(existsSync(profile)).toBe(true);
    await runOutputs(true);
    expect(existsSync(join(profile, '.fingerprint'))).toBe(false);
  });

  test('a critical dry run sizes only removable Cargo entries and keeps targets owned by another project type', async () => {
    const { target, profile } = await registeredCargoOutput(false, 1);
    writeFileSync(join(profile, 'artifact'), 'a'.repeat(4096));
    const deploy = join(target, 'deploy');
    mkdirSync(deploy, { recursive: true });
    writeFileSync(join(deploy, 'program-keypair.json'), 'k'.repeat(65_536));
    const dryRun = () =>
      run('critical', {
        fromRung: 1,
        lastRung: 1,
        act: false,
        measure: true,
        force: { level: 'critical', why: 'measured pressure', measured: true },
      });
    const sized = await dryRun();
    const would = sized.actions.find((action) => action.target === target);
    expect(would).toMatchObject({ outcome: 'would' });
    expect(would?.bytes).toBeGreaterThan(0);
    expect(would?.bytes).toBeLessThan(65_536);

    writeFileSync(join(target, '.exact-sweep.json'), '{}');
    const kept = await dryRun();
    expect(kept.actions).toContainEqual(
      expect.objectContaining({
        target,
        outcome: 'kept',
        bytes: 0,
        detail: expect.stringContaining('.exact-sweep.json'),
      }),
    );
  });

  test('a worktree disappearing during the volume check keeps only its own output', async () => {
    const root = join(projects, 'moving');
    git('worktree', 'add', '-q', '-b', 'moving', root);
    const app = join(root, 'apps', 'apple');
    const build = join(app, '.build');
    mkdirSync(build, { recursive: true });
    writeFileSync(join(app, 'Package.swift'), '');
    writeFileSync(join(root, '.gitignore'), '.build/\n');
    const config = { projects: { [root]: {} }, repos: {} };
    saveConfig(config);
    await marks.markWriter(config)({ path: root, at: Date.now(), lastActivityAt: null, kept: null });
    const device = statSync(home).dev;
    const moved = join(projects, 'moved');
    vi.mocked(daemonMeasure.measureDisk).mockImplementationOnce(async () => {
      renameSync(root, moved);
      return [{ volume: '/', device, freeMb: 1024 }];
    });
    const { actions } = await run('critical', { fromRung: 1, lastRung: 1, volume: device });
    expect(actions).toContainEqual(expect.objectContaining({ target: build, outcome: 'kept' }));
    expect(existsSync(join(moved, 'apps', 'apple', '.build'))).toBe(true);
  });

  test('a shared root target waits for the registered nested app to be idle and unpinned', async () => {
    const root = join(projects, 'shared-rust');
    git('worktree', 'add', '-q', '-b', 'shared-rust', root);
    const app = join(root, 'apps', 'apple');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'Package.swift'), '');
    upsertProject(app, { metroPort: null });
    recordWorkspaceUse(app, new Date());
    const target = join(root, 'target');
    const profile = join(target, 'debug');
    mkdirSync(join(profile, '.fingerprint'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'target/\n');
    writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    writeFileSync(join(profile, '.cargo-lock'), '');
    const artifact = join(profile, 'binary');
    writeFileSync(artifact, 'built');
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    await marks.markWriter(config)({ path: root, at: Date.now(), lastActivityAt: null, kept: null });
    const runOutputs = () => run('critical', { fromRung: 1, lastRung: 1, between: async () => {} });
    await runOutputs();
    expect(existsSync(artifact)).toBe(true);
    recordWorkspaceUse(app, new Date(Date.now() - 10 * MINUTE_MS));
    const pin = join(app, '.stim.json');
    writeFileSync(pin, JSON.stringify({ maintenance: { keep: true } }));
    await runOutputs();
    expect(existsSync(artifact)).toBe(true);
    rmSync(pin);
    const disk = vi.mocked(daemonMeasure.measureDisk);
    disk.mockResolvedValue([{ volume: '/', device: statSync(home).dev, freeMb: 25 * 1024 }]);
    await runOutputs();
    expect(existsSync(artifact)).toBe(true);
    disk.mockResolvedValue([{ volume: '/', device: statSync(home).dev, freeMb: 1024 }]);
    await withWorkspaceProcessLock(workspaceDir(app), 'native-run', runOutputs, { external: true });
    expect(existsSync(artifact)).toBe(true);
    await runOutputs();
    expect(existsSync(artifact)).toBe(false);
  }, 20_000);

  test('at high rung 1 reclaims idle linked-worktree Cargo target/ and SwiftPM .build/ after 2 hours, even when unpushed, and critical takes 30-minute idle outputs', async () => {
    const makeWorktree = (name: string, ageMs: number) => {
      const root = join(projects, name);
      git('worktree', 'add', '-q', '-b', name, root);
      const at = new Date(Date.now() - ageMs);
      const commitDate = at.toISOString();
      const app = join(root, 'apps', 'apple');
      mkdirSync(app, { recursive: true });
      writeFileSync(join(root, 'unpushed.txt'), 'local unpushed work\n');
      writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "a"\nversion = "0.1.0"\n');
      writeFileSync(join(app, 'Package.swift'), '// swift-tools-version: 5.9\n');
      writeFileSync(join(root, '.gitignore'), 'target/\n.build/\n');
      execFileSync('git', ['add', 'unpushed.txt', 'Cargo.toml', 'apps/apple/Package.swift', '.gitignore'], {
        cwd: root,
      });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'unpushed work'], {
        cwd: root,
        env: { ...process.env, GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate },
      });
      const target = join(root, 'target');
      const profile = join(target, 'debug');
      mkdirSync(join(profile, '.fingerprint'), { recursive: true });
      writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
      writeFileSync(join(profile, '.cargo-lock'), '');
      const artifact = join(profile, 'binary');
      writeFileSync(artifact, 'built');
      const swiftBuild = join(app, '.build');
      mkdirSync(join(swiftBuild, 'debug'), { recursive: true });
      writeFileSync(join(swiftBuild, 'build.db'), 'db');
      for (const path of [
        join(root, 'unpushed.txt'),
        join(root, 'Cargo.toml'),
        join(app, 'Package.swift'),
        join(root, '.gitignore'),
        artifact,
        join(profile, '.cargo-lock'),
        join(profile, '.fingerprint'),
        profile,
        join(target, 'CACHEDIR.TAG'),
        target,
        join(swiftBuild, 'build.db'),
        join(swiftBuild, 'debug'),
        swiftBuild,
        app,
        join(root, 'apps'),
        root,
      ])
        utimesSync(path, at, at);
      const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], {
        cwd: root,
        encoding: 'utf8',
      }).trim();
      for (const entry of ['index', 'HEAD', join('logs', 'HEAD')]) {
        const file = join(gitDir, entry);
        if (existsSync(file)) utimesSync(file, at, at);
      }
      return { root, artifact, swiftBuild };
    };

    const stale = makeWorktree('held-stale', 3 * 60 * MINUTE_MS);
    const recent = makeWorktree('held-recent', 30 * MINUTE_MS);
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    saveConfig({ ...config, maintenance: { managedFolders: [projects] } });
    const updated = loadConfig();
    if (!updated) throw new Error('missing updated config');
    await marks.markWriter(updated)({ path: stale.root, at: Date.now(), lastActivityAt: null, kept: null });
    await marks.markWriter(updated)({ path: recent.root, at: Date.now(), lastActivityAt: null, kept: null });

    const device = statSync(home).dev;
    vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([{ volume: '/', device, freeMb: 25 * 1024 }]);
    await run('high', { fromRung: 1, lastRung: 1, volume: device });
    expect(existsSync(stale.artifact)).toBe(false);
    expect(existsSync(stale.swiftBuild)).toBe(false);
    expect(existsSync(recent.artifact)).toBe(true);
    expect(existsSync(recent.swiftBuild)).toBe(true);
    expect(existsSync(join(stale.root, 'unpushed.txt'))).toBe(true);

    vi.mocked(daemonMeasure.measureDisk).mockResolvedValue([{ volume: '/', device, freeMb: 1024 }]);
    await run('critical', { fromRung: 1, lastRung: 1, volume: device });
    expect(existsSync(recent.artifact)).toBe(false);
    expect(existsSync(recent.swiftBuild)).toBe(false);
    expect(existsSync(join(recent.root, 'unpushed.txt'))).toBe(true);
  }, 20_000);

  test('takes both trees by private size and records the volume gain rather than the estimate', async () => {
    const modules = tree('old', 5 * GIB, 'node_modules', 2 * GIB);
    const pods = tree('old', 3 * GIB, 'ios/Pods');
    await mark();
    expect(readGcMark(join(projects, 'old'))?.dependencies?.candidates.map(({ keep }) => keep)).toEqual([
      undefined,
      undefined,
    ]);
    const device = statSync(projects).dev;
    const real = diskBudget.readVolumeSpaceAsync;
    vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async (paths, signal) =>
      paths[0] === modules || paths[0] === pods
        ? [{ volume: '/', device, freeMb: paths[0] === modules && !existsSync(modules) ? 1280 : 1024 }]
        : real(paths, signal),
    );

    const { actions } = await run('critical');

    expect(actions).toEqual([
      expect.objectContaining({ rung: 10, target: pods, outcome: 'done', bytes: 0 }),
      expect.objectContaining({ rung: 10, target: modules, outcome: 'done', bytes: 256 * 1024 ** 2 }),
    ]);
    expect(existsSync(modules)).toBe(false);
    expect(existsSync(pods)).toBe(false);
    expect(readJsonObject(workspaceLightenedFile(join(projects, 'old')))?.dirs).toEqual([pods, modules]);
  }, 20_000);

  test('high pressure takes stale marked linked dependencies and keeps recently idle ones', async () => {
    const dormant = tree('old', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    const idle = tree('idle', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    await mark();

    const { actions } = await run('high');
    expect(actions).toEqual([expect.objectContaining({ rung: 10, target: dormant, outcome: 'done' })]);
    expect(existsSync(dormant)).toBe(false);
    expect(existsSync(idle)).toBe(true);
  }, 20_000);

  test('takes dormant trees first then idle non-dormant ones, each largest first, listing each once on dry run', async () => {
    const dormantSmall = tree('dormant-small', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    const dormantLarge = tree('dormant-large', 3 * GIB, 'node_modules', 3 * GIB, 2 * DAY_MS);
    const idleSmall = tree('idle-small', 2.5 * GIB, 'node_modules', 2.5 * GIB, 5 * MINUTE_MS);
    const idleLarge = tree('idle-large', 4 * GIB, 'node_modules', 4 * GIB, 5 * MINUTE_MS);
    await mark();

    const collect = vi.spyOn(artifactPasses, 'collectArtifactsAsync');
    const linkedInventories = () => collect.mock.calls.filter(([, options]) => !options.source).length;
    const dry = await run('critical', { act: false, force: { level: 'critical', why: 'explicit gc' } });
    expect(linkedInventories()).toBe(1);
    expect(dry.actions).toEqual([
      expect.objectContaining({ rung: 10, target: dormantLarge, outcome: 'would', bytes: 3 * GIB }),
      expect.objectContaining({ rung: 10, target: dormantSmall, outcome: 'would', bytes: 2 * GIB }),
      expect.objectContaining({ rung: 10, target: idleLarge, outcome: 'would', bytes: 4 * GIB }),
      expect.objectContaining({ rung: 10, target: idleSmall, outcome: 'would', bytes: 2.5 * GIB }),
    ]);

    log.mockClear();
    collect.mockClear();
    const { actions } = await run('critical');
    expect(linkedInventories()).toBe(1);
    expect(actions).toEqual([
      expect.objectContaining({
        rung: 10,
        target: dormantLarge,
        outcome: 'done',
        restore: 'the project install (network)',
      }),
      expect.objectContaining({
        rung: 10,
        target: dormantSmall,
        outcome: 'done',
        restore: 'the project install (network)',
      }),
      expect.objectContaining({
        rung: 10,
        target: idleLarge,
        outcome: 'done',
        restore: 'the project install (network)',
      }),
      expect.objectContaining({
        rung: 10,
        target: idleSmall,
        outcome: 'done',
        restore: 'the project install (network)',
      }),
    ]);
    expect(
      log.mock.calls
        .filter(([, event]) => event === 'pressure_action')
        .map(([, , , fields]) => [fields?.target, fields?.reason]),
    ).toEqual([
      [dormantLarge, expect.stringContaining('dormant for idle.dormantDays; 3.0G private')],
      [dormantSmall, expect.stringContaining('dormant for idle.dormantDays; 2.0G private')],
      [idleLarge, expect.stringContaining('idle 5 minutes, not yet dormant; 4.0G private')],
      [idleSmall, expect.stringContaining('idle 5 minutes, not yet dormant; 2.5G private')],
    ]);
    expect([dormantLarge, dormantSmall, idleLarge, idleSmall].some(existsSync)).toBe(false);
  }, 20_000);

  test('stops before the idle non-dormant tier once dormant deletions clear critical pressure', async () => {
    const dormant = tree('dormant', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    const idle = tree('idle', 4 * GIB, 'node_modules', 4 * GIB, 5 * MINUTE_MS);
    await mark();
    vi.mocked(daemonMeasure.measureDisk).mockImplementation(async () => [
      { volume: '/', device: statSync(projects).dev, freeMb: existsSync(dormant) ? 1024 : 25 * 1024 },
    ]);

    const { actions } = await run('critical');

    expect(actions).toEqual([expect.objectContaining({ rung: 10, target: dormant, outcome: 'done' })]);
    expect(existsSync(dormant)).toBe(false);
    expect(existsSync(idle)).toBe(true);
  });

  test('takes an idle main checkout tree last, scaled by pressure (high 5d, critical 1d), and only once linked trees did not clear the level', async () => {
    setIdle({ dormantDays: 1, sourceDormantDays: 7 });
    const linked = tree('linked', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    const source = tree('main', 4 * GIB, 'ios/Pods', 4 * GIB, 2 * DAY_MS);
    await ageMeasurement(source, 0);
    await mark();

    const highDry = await run('high', { act: false, force: { level: 'high', why: 'explicit gc' } });
    expect(highDry.actions).toEqual([expect.objectContaining({ rung: 10, target: linked, outcome: 'would' })]);

    const dry = await run('critical', { act: false, force: { level: 'critical', why: 'explicit gc' } });
    expect(dry.actions).toEqual([
      expect.objectContaining({ rung: 10, target: linked, outcome: 'would' }),
      expect.objectContaining({ rung: 10, target: source, outcome: 'would', bytes: 4 * GIB }),
    ]);

    const disk = vi.mocked(daemonMeasure.measureDisk);
    disk.mockImplementation(async () => [
      { volume: '/', device: statSync(projects).dev, freeMb: existsSync(linked) ? 1024 : 25 * 1024 },
    ]);
    expect((await run('critical')).actions).toEqual([expect.objectContaining({ target: linked, outcome: 'done' })]);
    expect(existsSync(source)).toBe(true);

    disk.mockResolvedValue([{ volume: '/', device: statSync(projects).dev, freeMb: 1024 }]);
    expect((await run('critical')).actions).toEqual([
      expect.objectContaining({ rung: 10, target: source, outcome: 'done', restore: SOURCE_RESTORE }),
    ]);
    expect(existsSync(source)).toBe(false);
  }, 20_000);

  test.each([
    ['idle.sourceDormantDays is 0', () => setIdle({ dormantDays: 1, sourceDormantDays: 0 }), 2 * DAY_MS],
    [
      'a worktree warm copied from it a minute ago',
      () => recordWarmedFrom(main, new Date(Date.now() - MINUTE_MS)),
      2 * DAY_MS,
    ],
    ['idle under 1 day at critical', () => setIdle({ dormantDays: 1, sourceDormantDays: 7 }), 10 * MINUTE_MS],
  ])('keeps a main checkout tree at critical when %s', async (_, setup, idleAgeMs) => {
    const source = tree('main', 4 * GIB, 'ios/Pods', 4 * GIB, idleAgeMs);
    await ageMeasurement(source, 0);
    setup();

    expect((await run('critical')).actions).toEqual([]);
    expect(existsSync(source)).toBe(true);
  });

  test('keeps a main checkout tree at critical when a worktree was cloned from it after its measurement', async () => {
    setIdle({ dormantDays: 1, sourceDormantDays: 7 });
    const source = tree('main', 4 * GIB, 'ios/Pods', 4 * GIB, 2 * DAY_MS);
    await ageMeasurement(source, 1);
    tree('clone', 4 * GIB, 'ios/Pods', 0, 2 * DAY_MS);

    expect((await run('critical')).actions).toEqual([]);
    expect(existsSync(source)).toBe(true);
  });

  test('when the claim recheck keeps a dormant tree, it is not retried and an idle tree is still taken', async () => {
    const dormant = tree('dormant', 3 * GIB, 'node_modules', 3 * GIB, 2 * DAY_MS);
    const dormantRoot = join(projects, 'dormant');
    const idle = tree('idle', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    await mark();
    const device = statSync(projects).dev;
    const real = diskBudget.readVolumeSpaceAsync;
    const clear = vi.spyOn(artifactPasses, 'clearArtifact');
    let liveClaims = 0;
    vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async (paths, signal) => {
      if (paths[0] === dormant) {
        liveClaims = readClaimSet(workspaceNativeRunClaim(dormantRoot)).live.length;
        recordWorkspaceUse(dormantRoot, new Date(Date.now() - 5 * MINUTE_MS));
        return [{ volume: '/', device, freeMb: 1024 }];
      }
      return real(paths, signal);
    });

    const { actions } = await run('critical');

    expect(liveClaims).toBe(1);
    expect(actions).toEqual([
      expect.objectContaining({
        rung: 10,
        target: dormant,
        outcome: 'kept',
        detail: expect.stringMatching(/is no longer idle/),
      }),
      expect.objectContaining({ rung: 10, target: idle, outcome: 'done' }),
    ]);
    expect(clear.mock.calls.filter(([action]) => action.target === dormant)).toHaveLength(1);
    expect(existsSync(dormant)).toBe(true);
    expect(existsSync(idle)).toBe(false);
  });

  test('keeps idle worktrees that are in use or under the pressure idle threshold', async () => {
    const idleOk = tree('idle-ok', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const tooRecent = tree('too-recent', 2 * GIB, 'node_modules', 2 * GIB, MINUTE_MS);
    const claimed = tree('claimed', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const running = tree('running', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const mainModules = tree('main', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    setIdle({ dormantDays: 1, sourceDormantDays: 0 });
    await mark();
    const claim = tryAcquireClaim({
      root: workspaceNativeRunClaim(join(projects, 'claimed')),
      mode: 'exclusive',
      label: 'test native run',
    }).acquired;
    if (!claim) throw new Error('live claim not acquired');
    try {
      const { actions } = await run('critical', {
        devices: [
          {
            kind: 'ios',
            id: 'UDID-running',
            name: 'stim-running',
            project: join(projects, 'running'),
            slot: 'default',
            activity: { state: 'idle', basis: [] },
          },
        ],
      });

      expect(actions).toEqual([
        expect.objectContaining({ rung: 10, target: idleOk, outcome: 'done', restore: 'stim worktree warm' }),
      ]);
      expect(existsSync(idleOk)).toBe(false);
      expect([tooRecent, claimed, running, mainModules].every(existsSync)).toBe(true);
    } finally {
      releaseClaim(claim);
    }
  });

  test('takes nothing when idle.dormantDays is 0', async () => {
    const dormant = tree('old', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    const idle = tree('idle', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    await mark();
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    saveConfig({ ...config, idle: { dormantDays: 0 } });

    expect((await run('critical')).actions).toEqual([]);
    expect(existsSync(dormant)).toBe(true);
    expect(existsSync(idle)).toBe(true);
  });

  test('keeps trees at or below the private cutoff, clones, unknown sizes, and unmarked trees', async () => {
    const kept = [
      tree('old', 3 * GIB, 'node_modules', GIB),
      tree('old', 3 * GIB, 'ios/Pods', GIB / 2),
      tree('clone', 3 * GIB, 'node_modules', 0),
      tree('unknown', 3 * GIB, 'node_modules', null),
    ];
    await mark();
    kept.push(tree('unmarked', 2 * GIB));

    expect((await run('critical')).actions).toEqual([]);
    expect(kept.every(existsSync)).toBe(true);
  });

  test('refreshes a stale keep reason on a short volume and takes the tree when now idle', async () => {
    const modules = tree('was-busy', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const root = join(projects, 'was-busy');
    const claim = tryAcquireClaim({
      root: workspaceNativeRunClaim(root),
      mode: 'exclusive',
      label: 'stale run',
    }).acquired;
    if (!claim) throw new Error('live claim not acquired');
    try {
      await mark();
      expect(readGcMark(root)?.dependencies?.candidates[0]?.keep?.reason).toMatch(/in use/);
    } finally {
      releaseClaim(claim);
    }
    vi.setSystemTime(Date.now() + MINUTE_MS);

    const { actions } = await run('critical');

    expect(actions).toEqual([expect.objectContaining({ rung: 10, target: modules, outcome: 'done' })]);
    expect(existsSync(modules)).toBe(false);
    expect(readGcMark(root)?.dependencies?.candidates[0]?.keep).toBeUndefined();
  });

  test('yields its disk turn between the checkout reads of its inventory and before acting', async () => {
    const trees = ['yield-a', 'yield-b', 'yield-c'].map((name) => tree(name, 2 * GIB));
    await mark();
    const resolve = worktreeReads.resolveSourceCheckoutAsync;
    let reads = 0;
    let most = 0;
    vi.spyOn(worktreeReads, 'resolveSourceCheckoutAsync').mockImplementation((...args) => {
      most = Math.max(most, ++reads);
      return resolve(...args);
    });

    await run('critical', {
      between: async () => {
        reads = 0;
      },
    });

    expect(trees.some(existsSync)).toBe(false);
    expect(most).toBe(1);
  }, 20_000);

  test.each([
    { hours: 7, refreshed: true },
    { hours: 25, refreshed: false },
  ])(
    'refreshes a stale keep reason only while its tree size measured $hours hours ago can still qualify: $refreshed',
    async ({ hours, refreshed }) => {
      const modules = tree('was-busy', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
      const root = join(projects, 'was-busy');
      const claim = tryAcquireClaim({
        root: workspaceNativeRunClaim(root),
        mode: 'exclusive',
        label: 'stale run',
      }).acquired;
      if (!claim) throw new Error('live claim not acquired');
      try {
        await mark();
      } finally {
        releaseClaim(claim);
      }
      await ageMeasurement(modules, hours);
      const before = readGcMark(root)?.dependencies?.markedAt;
      vi.setSystemTime(Date.now() + MINUTE_MS);

      await run('critical');

      expect(readGcMark(root)?.dependencies?.markedAt !== before).toBe(refreshed);
      expect(existsSync(modules)).toBe(!refreshed);
    },
  );

  test('authorizes the saved mark of only the worktrees whose tree can qualify, and times both tiers', async () => {
    const large = tree('large-tree', 2 * GIB);
    const small = tree('small-tree', 0.5 * GIB);
    await mark();
    const authorize = vi.spyOn(marks, 'outputMark');

    const { actions } = await run('critical');

    expect(actions).toEqual([expect.objectContaining({ rung: 10, target: large, outcome: 'done' })]);
    expect(existsSync(small)).toBe(true);
    expect(new Set(authorize.mock.calls.map(([, root]) => root))).toEqual(new Set([join(projects, 'large-tree')]));
    expect(log).toHaveBeenCalledWith(
      'debug',
      'daemon_step',
      expect.any(String),
      expect.objectContaining({ rung: 10, planMs: expect.any(Number), sourceMs: expect.any(Number) }),
    );
  }, 20_000);

  test('keeps a still-busy worktree and rewrites its dependency mark with the fresh keep reason', async () => {
    const modules = tree('still-busy', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const root = join(projects, 'still-busy');
    const first = tryAcquireClaim({
      root: workspaceNativeRunClaim(root),
      mode: 'exclusive',
      label: 'first run',
    }).acquired;
    if (!first) throw new Error('first live claim not acquired');
    try {
      await mark();
    } finally {
      releaseClaim(first);
    }
    const before = readGcMark(root)?.dependencies;
    expect(before?.candidates[0]?.keep?.reason).toMatch(/in use/);
    vi.setSystemTime(Date.now() + MINUTE_MS);
    const second = tryAcquireClaim({
      root: workspaceNativeRunClaim(root),
      mode: 'exclusive',
      label: 'second run',
    }).acquired;
    if (!second) throw new Error('second live claim not acquired');
    try {
      expect((await run('critical')).actions).toEqual([]);
    } finally {
      releaseClaim(second);
    }
    const after = readGcMark(root)?.dependencies;
    expect(existsSync(modules)).toBe(true);
    expect(after?.markedAt).not.toBe(before?.markedAt);
    expect(after?.candidates[0]?.keep?.reason).toMatch(/in use/);
    expect(after?.candidates[0]?.keep?.at).toBe(after?.markedAt);
  });

  test('refreshes a due dependency mark and takes the tree when idle, and leaves an unmarked worktree alone', async () => {
    const due = tree('due-mark', 3 * GIB, 'node_modules', 3 * GIB, 5 * MINUTE_MS);
    const dueRoot = join(projects, 'due-mark');
    await mark();
    const dueBefore = readGcMark(dueRoot)?.dependencies?.markedAt;
    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    const missing = tree('missing-mark', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const missingRoot = join(projects, 'missing-mark');

    const { actions } = await run('critical');

    expect(actions).toEqual([expect.objectContaining({ rung: 10, target: due, outcome: 'done' })]);
    expect(existsSync(due)).toBe(false);
    expect(existsSync(missing)).toBe(true);
    expect(readGcMark(dueRoot)?.dependencies?.markedAt).not.toBe(dueBefore);
    expect(readGcMark(missingRoot)).toBeNull();
  });

  test('a dry run reads saved marks and writes none', async () => {
    const modules = tree('was-busy', 2 * GIB, 'node_modules', 2 * GIB, 5 * MINUTE_MS);
    const root = join(projects, 'was-busy');
    const claim = tryAcquireClaim({
      root: workspaceNativeRunClaim(root),
      mode: 'exclusive',
      label: 'stale run',
    }).acquired;
    if (!claim) throw new Error('live claim not acquired');
    try {
      await mark();
    } finally {
      releaseClaim(claim);
    }
    const before = readGcMark(root)?.dependencies;
    vi.setSystemTime(Date.now() + MINUTE_MS);

    const { actions } = await run('critical', { act: false, force: { level: 'critical', why: 'explicit gc' } });

    expect(actions).toEqual([]);
    expect(existsSync(modules)).toBe(true);
    expect(readGcMark(root)?.dependencies).toEqual(before);
  });

  test('does not rank a nested-app worktree dormant when its unregistered root is not dormant', async () => {
    const nested = tree('nested', 3 * GIB, 'node_modules', 3 * GIB, 2 * DAY_MS);
    const root = join(projects, 'nested');
    const app = join(root, 'apps', 'mobile');
    mkdirSync(app, { recursive: true });
    ensureWorkspaceStorage(root);
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    delete config.projects[root];
    config.projects[app] = { metroPort: null };
    saveConfig(config);
    recordWorkspaceUse(app, new Date(Date.now() - 2 * DAY_MS));
    const dormant = tree('dormant', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    await mark();
    const logs = workspaceLogsDir(root);
    mkdirSync(logs, { recursive: true });
    const recentLog = `${JSON.stringify({ ts: Date.now() - 60 * MINUTE_MS, event: 'info' })}\n`;
    writeFileSync(join(logs, 'metro.ndjson'), recentLog);
    writeFileSync(join(logs, 'metro.ndjson.1'), recentLog);

    const { actions } = await run('critical');

    expect(actions).toEqual([
      expect.objectContaining({ rung: 10, target: dormant, outcome: 'done' }),
      expect.objectContaining({ rung: 10, target: nested, outcome: 'done' }),
    ]);
    expect(existsSync(dormant)).toBe(false);
    expect(existsSync(nested)).toBe(false);
  }, 20_000);

  test('shares one reads scope and caches dormancy checks across two trees of one worktree', async () => {
    const modules = tree('old', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    const pods = tree('old', 3 * GIB, 'ios/Pods', 3 * GIB, 2 * DAY_MS);
    const other = tree('other', 2 * GIB, 'node_modules', 2 * GIB, 2 * DAY_MS);
    await mark();
    const idleCheck = vi.spyOn(stages, 'sourceCheckoutIdle');
    const reader = vi.spyOn(runningFrom, 'processReader');

    const { actions } = await run('critical', { act: false, force: { level: 'critical', why: 'explicit gc' } });

    expect(actions.map(({ target }) => target)).toEqual([pods, modules, other]);
    const dormantCalls = idleCheck.mock.calls.filter(([, , setting]) => setting === 'idle.dormantDays');
    expect(dormantCalls.map(([path]) => path)).toEqual([join(projects, 'old'), join(projects, 'other')]);
    expect(dormantCalls[0]?.[3]?.reads).toBeDefined();
    expect(dormantCalls[0]?.[3]?.reads).toBe(dormantCalls[1]?.[3]?.reads);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  test('keeps old private measurements only while the clone group is unchanged and the measurement is under a day old', async () => {
    setIdle({ dormantDays: 1, sourceDormantDays: 0 });
    const modules = tree('old', 2 * GIB);
    const sibling = tree('main', 2 * GIB);
    await mark();
    await ageMeasurement(modules, 7);
    expect((await run('critical', { act: false })).actions).toEqual([
      expect.objectContaining({ target: modules, outcome: 'would', bytes: 2 * GIB }),
    ]);

    writeFileSync(join(sibling, '.modules.yaml'), 'different install');
    expect((await run('critical')).actions).toEqual([]);
    await ageMeasurement(modules, 24);
    expect((await run('critical')).actions).toEqual([]);
    expect(existsSync(modules)).toBe(true);
  });

  test('an empty dependency selection skips pin reads, while an undefined selection inventories the holder', async () => {
    const modules = tree('old', 2 * GIB);
    const operation = testContext();
    const pinned = vi.fn<(root: string) => boolean>(() => true);
    const collect = (paths: readonly string[] | undefined) =>
      artifactPasses.collectArtifactsAsync(
        'dependencies',
        { now: Date.now(), windowMs: 0, protectedRoot: '', pinned, dependencyPaths: async () => paths },
        operation.signal,
        operation,
      );

    expect(await collect([])).toEqual({ candidates: [], skips: [] });
    expect(pinned).not.toHaveBeenCalled();
    expect((await collect(undefined)).skips).toEqual([{ target: modules, reason: 'pinned by maintenance.keep' }]);
    expect(pinned).toHaveBeenCalledWith(join(projects, 'old'));
  });

  test('both saved-path validation and the remover reject the main checkout', async () => {
    const modules = tree('main', 2 * GIB);
    await mark();
    const saved = readGcMark(main);
    if (!saved?.dependencies) throw new Error('missing main checkout dependency mark');
    saved.dependencies.role = 'linked';
    writeCacheFile(gcMarkFile(main), saved);
    const operation = testContext();
    const selection = normalDependencySelection(operation, async () => {}, DAY_MS, { safeOnly: true });
    expect(await selection.problem({ worktree: main, path: modules, locked: false, keys: [main] }, true)).toBe(
      'its current Git holder could not be verified',
    );
    expect(
      await artifactPasses.clearArtifact(
        { kind: 'would-delete-dependencies', target: modules, reason: 'stale candidate', bytes: 0 },
        'dependencies',
        {
          windowMs: 0,
          protectedRoot: '',
          pinned: () => false,
          worktrees: await artifactPasses.artifactWorktreesFor(operation),
          criticalDependency: true,
          operation,
        },
      ),
    ).toMatchObject({ status: 'kept', detail: 'it is in the source checkout' });
    expect(existsSync(modules)).toBe(true);
  });

  test.each([
    ['neither', true],
    ['holder', false],
    ['app', false],
  ] as const)(
    'checks a warm-recorded holder separately from its registered app when %s was used',
    async (recent, shouldDelete) => {
      const modules = tree('nested', 2 * GIB);
      const root = join(projects, 'nested');
      const app = join(root, 'apps', 'mobile');
      mkdirSync(app, { recursive: true });
      ensureWorkspaceStorage(root);
      const config = loadConfig();
      if (!config) throw new Error('missing fixture config');
      delete config.projects[root];
      config.projects[app] = { metroPort: null };
      saveConfig(config);
      recordWorkspaceUse(app, new Date(Date.now() - 2 * DAY_MS));
      await mark();
      if (recent !== 'neither') recordWorkspaceUse(recent === 'holder' ? root : app);

      expect(
        (await run('critical')).actions.map(({ target, workspace: owner, outcome }) => ({
          target,
          workspace: owner,
          outcome,
        })),
      ).toEqual(shouldDelete ? [{ target: modules, workspace: app, outcome: 'done' }] : []);
      expect(existsSync(modules)).toBe(!shouldDelete);
    },
  );

  test('rechecks recent use, source edits and live claims after marking', async () => {
    const kept = ['recent', 'edited', 'claimed'].map((name) => tree(name, 2 * GIB));
    await mark();
    recordWorkspaceUse(join(projects, 'recent'), new Date());
    writeFileSync(join(projects, 'edited', 'index.js'), 'source edit');
    utimesSync(join(projects, 'edited', 'index.js'), new Date(), new Date());
    const claim = tryAcquireClaim({
      root: workspaceNativeRunClaim(join(projects, 'claimed')),
      mode: 'exclusive',
      label: 'test native run',
    }).acquired;
    if (!claim) throw new Error('live claim not acquired');
    try {
      expect((await run('critical')).actions).toEqual([]);
      expect(kept.every(existsSync)).toBe(true);
    } finally {
      releaseClaim(claim);
    }
  });

  test('stops at high, even when the level reported to measured gc was critical', async () => {
    const smaller = tree('smaller', 2 * GIB);
    const larger = tree('larger', 3 * GIB);
    await mark();
    vi.mocked(daemonMeasure.measureDisk).mockImplementation(async () => [
      { volume: '/', device: statSync(projects).dev, freeMb: existsSync(larger) ? 1024 : 25 * 1024 },
    ]);
    const { actions } = await run('critical', { force: { level: 'critical', measured: true, why: 'measured gc' } });

    expect(actions).toEqual([expect.objectContaining({ target: larger, outcome: 'done' })]);
    expect(existsSync(smaller)).toBe(true);
  });

  test.each([
    ['activity', /is no longer idle/],
    ['space', /volume is not under the critical level/],
    ['clone group', /measured private size no longer qualifies/],
  ] as const)('keeps the planned tree if %s changes under the native-run claim', async (change, detail) => {
    const modules = tree('old', 2 * GIB);
    const root = join(projects, 'old');
    const sibling = change === 'clone group' ? tree('main', 2 * GIB) : null;
    await mark();
    if (sibling) await ageMeasurement(modules, 7);
    const device = statSync(projects).dev;
    let freeMb = 1024;
    vi.mocked(daemonMeasure.measureDisk).mockImplementation(async () => [{ volume: '/', device, freeMb }]);
    const real = diskBudget.readVolumeSpaceAsync;
    vi.spyOn(diskBudget, 'readVolumeSpaceAsync').mockImplementation(async (paths, signal) => {
      if (paths[0] !== modules) return real(paths, signal);
      expect(readClaimSet(workspaceNativeRunClaim(root)).live).toHaveLength(1);
      if (change === 'activity') recordWorkspaceUse(root);
      else if (sibling) writeFileSync(join(sibling, '.modules.yaml'), 'different install');
      else freeMb = 25 * 1024;
      return [{ volume: '/', device, freeMb }];
    });

    expect((await run('critical')).actions).toEqual([
      expect.objectContaining({ target: modules, outcome: 'kept', detail: expect.stringMatching(detail) }),
    ]);
    expect(existsSync(modules)).toBe(true);
  });

  test('dry run counts only private bytes and respects the minimum override', async () => {
    const modules = tree('old', 3 * GIB, 'node_modules', 2 * GIB);
    await mark();
    const force = { level: 'critical' as const, why: 'explicit gc' };
    const { actions } = await run('critical', { act: false, force });
    expect(actions).toEqual([expect.objectContaining({ target: modules, outcome: 'would', bytes: 2 * GIB })]);
    vi.stubEnv('STIM_DISK_CRITICAL_DEPENDENCY_MIN_GB', '2');
    expect((await run('critical', { act: false, force })).actions).toEqual([]);
    expect(existsSync(modules)).toBe(true);
  });

  test('an invalid minimum warns and uses the default', async () => {
    const modules = tree('old', 2 * GIB);
    await mark();
    vi.stubEnv('STIM_DISK_CRITICAL_DEPENDENCY_MIN_GB', 'invalid');

    expect((await run('critical')).actions).toEqual([expect.objectContaining({ target: modules, outcome: 'done' })]);
    expect(log).toHaveBeenCalledWith('warn', 'pressure_settings_invalid', expect.stringContaining('Using 1 GiB.'));
  });

  test('ordinary dormant cleanup preserves the Pods parent mtime and gc counts each tree once', async () => {
    const pods = tree('old', 2 * GIB, 'ios/Pods');
    const modules = tree('old', 3 * GIB, 'node_modules', 192 * 1024 ** 2);
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    saveConfig({ ...config, disk: { criticalDependencyMinGb: 0.125 } });
    const iosDir = join(projects, 'old', 'ios');
    const old = new Date(Math.floor((Date.now() - 2 * DAY_MS) / 1000) * 1000);
    utimesSync(iosDir, old, old);
    await mark();
    const gc = (act: boolean) => runMaintenanceAtLevel({ level: 'critical', act, operation: testContext() });
    const dependencies = ({ actions }: Awaited<ReturnType<typeof gc>>) =>
      actions.filter(({ target }) => target === pods || target === modules);

    expect(dependencies(await gc(false))).toEqual([
      expect.objectContaining({ rung: null, target: pods, outcome: 'would', bytes: 2 * GIB }),
      expect.objectContaining({ rung: 10, target: modules, outcome: 'would', bytes: 192 * 1024 ** 2 }),
    ]);
    expect(dependencies(await gc(true))).toEqual([
      expect.objectContaining({ rung: null, target: pods, outcome: 'done' }),
      expect.objectContaining({ rung: 10, target: modules, outcome: 'done' }),
    ]);
    expect(statSync(iosDir).mtimeMs).toBe(old.getTime());
  }, 20_000);
});

describe('rung timing records', () => {
  const steps = () =>
    log.mock.calls
      .filter(([, event]) => event === 'daemon_step')
      .map(([logLevel, , , fields]) => Object.assign({ logLevel }, fields));
  const run = (operation?: ReturnType<typeof testContext>) => {
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    return runLadder(
      {
        config,
        act: true,
        log,
        devices: [],
        simsFailed: false,
        remeasure: async () => pressure('high'),
        fromRung: 2,
        lastRung: 2,
        ...(operation ? { operation } : {}),
      },
      pressure('high'),
    );
  };

  beforeEach(() => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 100));
  });

  test.each([false, true])('rung 1 records queue and refresh time, including a rejected yield: %s', async (reject) => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const { root } = workspace('timed-output', 120 * MINUTE_MS, 'Shutdown');
    const output = join(workspaceDir(root), 'derived-data');
    mkdirSync(output, { recursive: true });
    const config = loadConfig();
    if (!config) throw new Error('missing fixture config');
    await marks.markWriter(config)({
      path: root,
      at: Date.now(),
      lastActivityAt: Date.now() - DAY_MS,
      kept: null,
    });
    vi.spyOn(checkoutDiscovery, 'discoverCheckouts').mockImplementation(async () => {
      clock += 23;
      rmSync(gcMarkFile(root), { force: true });
      return [];
    });
    const read = stages.readCheckout;
    vi.spyOn(stages, 'readCheckout').mockImplementation(async (...args) => {
      clock += 47;
      return read(...args);
    });
    await runLadder(
      {
        config,
        act: true,
        log,
        devices: [],
        simsFailed: false,
        remeasure: async () => pressure('high'),
        fromRung: 1,
        lastRung: 1,
        between: async () => {
          clock += 31;
          if (reject) throw new Error('yield failed');
        },
      },
      pressure('high'),
    );
    expect(steps()).toMatchObject([
      {
        rung: 1,
        queueMs: 31,
        outcome: reject ? 'threw' : 'finished',
        ...(reject ? {} : { refreshDiscoverMs: 23, refreshReadMs: 47, slowestRoot: root, slowestRootMs: 47 }),
      },
    ]);
  });

  test('a rung that finishes records its start, duration, actions and outcome', async () => {
    vi.spyOn(simPool, 'readParked').mockReturnValue([]);

    await run();

    expect(steps()).toEqual([
      {
        logLevel: 'debug',
        step: 'rung',
        rung: 2,
        pressureLevel: 'high',
        startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
        durationMs: 100,
        items: 0,
        outcome: 'finished',
      },
    ]);
  });

  test('a rung that throws records the failure, and the ladder goes on as before', async () => {
    vi.spyOn(simPool, 'readParked').mockImplementation(() => {
      throw new Error('boom');
    });

    const { actions } = await run();

    expect(steps()).toMatchObject([{ step: 'rung', rung: 2, outcome: 'threw', error: 'boom' }]);
    expect(actions).toMatchObject([{ rung: 2, kind: 'rung', outcome: 'failed', detail: 'boom' }]);
    expect(log).toHaveBeenCalledWith('warn', 'pressure_rung_failed', 'rung 2 failed: boom');
  });

  test('a rung stopped by an abort records it and the abort still reaches the caller', async () => {
    const controller = new AbortController();
    vi.spyOn(simPool, 'readParked').mockImplementation(() => {
      controller.abort();
      throw new Error('stopped');
    });

    await expect(run(testContext({ signal: controller.signal }))).rejects.toMatchObject({ name: 'AbortError' });

    expect(steps()).toMatchObject([{ step: 'rung', rung: 2, outcome: 'aborted' }]);
    expect(steps()[0]).not.toHaveProperty('error');
  });
});

describe("the daemon tick's ladder pacing", () => {
  const GB = 1024;
  const MINUTE = 60_000;
  let ladder: MockInstance<typeof ladderModule.runLadder>;

  const FULL = 512;
  const OTHER = 10 * GB;

  function measuredAt(free: [number, number] = [FULL, OTHER], memory: 'normal' | 'high' | 'critical' = 'normal') {
    vi.spyOn(daemonMeasure, 'measureTick').mockResolvedValue({
      measurement: {
        disk: free.map((freeMb, i) => ({ volume: `/volume${i + 1}`, freeMb, device: i + 1 })),
        memory: {
          level: memory === 'critical' ? memory : 'normal',
          availableBytes: memory === 'high' ? 0 : null,
          totalBytes: 1,
        },
        load1: 0,
        cores: 1,
        bootedSimulators: 0,
        runningEmulators: null,
        interaction: null,
      },
      sims: [],
      simsError: null,
      devices: [],
    });
  }

  function passTaking(outcomes: DaemonLadderAction['outcome'][], bytes = 1, disk?: 'high' | 'critical') {
    ladder.mockImplementation(async (_input, level) => {
      vi.setSystemTime(Date.now() + 90_000);
      return {
        actions: outcomes.map((outcome) => ({
          rung: 3,
          kind: 'empty-cache',
          target: '/cache',
          outcome,
          bytes,
          detail: '',
        })),
        pressure: disk ? { ...level, disk, level: disk } : level,
      };
    });
  }

  beforeEach(() => {
    vi.spyOn(bootedParked, 'runBootedParkedPass').mockResolvedValue([]);
    vi.spyOn(idlePass, 'runIdlePass').mockResolvedValue([]);
    vi.spyOn(stages, 'runDormantPass').mockResolvedValue([]);
    ladder = vi.spyOn(ladderModule, 'runLadder').mockImplementation(async (_input, level) => ({
      actions: [],
      pressure: level,
    }));
  });

  test('records the levels, each volume, duration and whether a pass took an action, and nothing at normal', async () => {
    measuredAt();
    passTaking(['kept', 'would']);
    const fruitless = await runHomePasses({ act: true, log });
    passTaking(['kept', 'done']);
    const freed = await runHomePasses({ act: true, log, requested: true });

    const pass = {
      disk: 'critical',
      memory: 'normal',
      volumes: { 1: { freeMb: FULL, level: 'critical' }, 2: { freeMb: OTHER, level: 'critical' } },
      durationMs: 90_000,
      endedAt: Date.now(),
    };
    expect(fruitless.ladder).toEqual({ ...pass, freed: false, endedAt: Date.now() - 90_000 });
    expect(freed.ladder).toEqual({ ...pass, freed: true });
    measuredAt([100 * GB, 100 * GB]);
    expect((await runHomePasses({ act: true, log, lastLadder: freed.ladder })).ladder).toBeNull();
  });

  const SHORT = 30 * GB;
  const ROOMY = 100 * GB;
  const fruitless: Omit<LadderPass, 'endedAt'> = {
    disk: 'high',
    memory: 'normal',
    volumes: { 1: { freeMb: SHORT, level: 'high' }, 2: { freeMb: ROOMY, level: 'normal' } },
    freed: false,
    durationMs: MINUTE,
  };
  const atCritical: Omit<LadderPass, 'endedAt'> = {
    ...fruitless,
    disk: 'critical',
    volumes: { 1: { freeMb: FULL, level: 'critical' }, 2: { freeMb: ROOMY, level: 'normal' } },
  };
  test.each<[string, Omit<LadderPass, 'endedAt'>, Parameters<typeof measuredAt>, number, boolean, boolean]>([
    ['runs after a pass that took an action', { ...fruitless, freed: true }, [], 0, false, true],
    ['waits under four times a fruitless pass', fruitless, [], 4 * MINUTE - 1, false, false],
    ['runs at four times a fruitless pass', fruitless, [], 4 * MINUTE, false, true],
    [
      'runs 15 minutes after a long fruitless pass',
      { ...fruitless, durationMs: 10 * MINUTE },
      [],
      15 * MINUTE,
      false,
      true,
    ],
    ['runs when disk rose to high', { ...fruitless, disk: 'normal' }, [], 0, false, true],
    ['runs when memory pressure rose', fruitless, [undefined, 'high'], 0, false, true],
    ['waits at critical under a minute after a fruitless pass', atCritical, [[FULL, ROOMY]], MINUTE - 1, false, false],
    [
      'runs at critical a minute after a long fruitless pass',
      { ...atCritical, durationMs: 10 * MINUTE },
      [[FULL, ROOMY]],
      MINUTE,
      false,
      true,
    ],
    [
      'runs at critical at four times a short fruitless pass',
      { ...atCritical, durationMs: 1000 },
      [[FULL, ROOMY]],
      4000,
      false,
      true,
    ],
    [
      'waits at high while each volume lost under 2 GB',
      fruitless,
      [[SHORT - 2 * GB + 1, ROOMY - 2 * GB + 1]],
      0,
      false,
      false,
    ],
    ['runs at high once the short volume lost 2 GB', fruitless, [[SHORT - 2 * GB, ROOMY]], 0, false, true],
    ['runs once a volume with room lost 2 GB', fruitless, [[SHORT, ROOMY - 2 * GB]], 0, false, true],
    [
      'runs at critical once the short volume lost 256 MB',
      { ...atCritical, volumes: { ...atCritical.volumes, 1: { freeMb: FULL + 256, level: 'critical' } } },
      [[FULL, ROOMY]],
      0,
      false,
      true,
    ],
    [
      'runs when a volume was not measured before',
      { ...fruitless, volumes: { 1: { freeMb: SHORT, level: 'high' } } },
      [],
      0,
      false,
      true,
    ],
    [
      'runs when a volume reached a higher level',
      { ...fruitless, volumes: { ...fruitless.volumes, 2: { freeMb: 40 * GB - 1, level: 'normal' } } },
      [[SHORT, 40 * GB - 1]],
      0,
      false,
      true,
    ],
    ['runs when a command asked for the tick', fruitless, [], 0, true, true],
    ['waits at high after a fruitless pass at critical', atCritical, [], MINUTE, false, false],
  ])('%s', async (_name, last, measurement, elapsedMs, requested, runs) => {
    measuredAt(measurement[0] ?? [SHORT, ROOMY], measurement[1]);
    const lastLadder = { ...last, endedAt: Date.now() - elapsedMs };

    const passes = await runHomePasses({ act: true, log, lastLadder, requested });

    expect(ladder.mock.calls.length > 0).toBe(runs);
    expect(passes.ladder === lastLadder).toBe(!runs);
  });

  test.each([
    { bytes: 0, end: 'high' as const, freed: false },
    { bytes: 99 * 1024 ** 2, end: 'high' as const, freed: false },
    { bytes: 99 * 1024 ** 2, end: 'critical' as const, freed: true },
  ])('a pass from high to $end that freed $bytes bytes counts as freed: $freed', async ({ bytes, end, freed }) => {
    measuredAt([SHORT, ROOMY]);
    passTaking(['done'], bytes, end);

    const first = await runHomePasses({ act: true, log });
    await runHomePasses({ act: true, log, lastLadder: first.ladder });

    expect(first.ladder).toMatchObject({ freed });
    expect(ladder).toHaveBeenCalledTimes(freed ? 2 : 1);
  });
});

test('deleteOutputs stops before the next removal once its operation is aborted', async () => {
  const base = mkdtempSync(join(tmpdir(), 'stim-delete-outputs-'));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const paths = ['one', 'two'].map((name) => join(base, name));
  for (const path of paths) mkdirSync(path);
  const controller = new AbortController();
  vi.spyOn(fsUtil, 'measureDirectoryAsync').mockImplementation(async () => {
    controller.abort();
    return { bytes: 1 };
  });

  await expect(idlePass.deleteOutputs(paths, controller.signal)).rejects.toThrow('aborted');

  for (const path of paths) expect(existsSync(path)).toBe(true);
});

test('deleteOutputs reports the bytes a timed-out walk finished as a lower bound and still deletes', async () => {
  const output = join(home, 'build');
  for (const name of ['intermediates', 'outputs']) mkdirSync(join(output, name), { recursive: true });
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file, args) => {
      if (args.at(-1) === join(output, 'intermediates')) return `${6 * 1024}\t${args.at(-1)}`;
      throw Object.assign(new Error('Command timed out after 120000ms: du'), { code: 'ETIMEDOUT', stdout: '' });
    },
  });

  expect(await idlePass.deleteOutputs([output])).toEqual({ bytes: 6 * 1024 * 1024, partial: true });
  expect(existsSync(output)).toBe(false);
});
