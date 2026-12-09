import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonClaimRoot, readDormantStage } from '@stim-cli/core/state';
import * as budget from '../stimd/passes/budget.ts';
import * as client from '../daemon/client.ts';
import { beforeCommand } from '../daemon/client.ts';
import { diskFloorGate } from '../daemon/floor.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import * as fsUtil from '../fs-util.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import { ensureWorkspaceStorage, workspaceLogsDir } from '../workspace/paths.ts';
import { readWorkspaceState, recordWorkspaceUse } from '../workspace/workspace-state.ts';
import { liveClaimOwner, plantClaim } from './_factories.ts';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn<typeof actual.statSync>(actual.statSync) };
});

const GB = 1024;
let home: string;
let free: number;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-floor-')));
  process.env.STIM_HOME = home;
  process.env.STIM_DISK_HARD_FLOOR_GB = '5';
  saveConfig({ version: 2, projects: {}, repos: {} });
  free = 100 * GB;
  const device = statSync(home).dev;
  vi.spyOn(budget, 'readVolumeSpaceAsync').mockImplementation(async () => [{ volume: '/', freeMb: free, device }]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(statSync).mockReset();
  vi.unstubAllEnvs();
  resetExecutor();
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  delete process.env.STIM_DISK_HARD_FLOOR_GB;
});

const gate = (env: NodeJS.ProcessEnv = process.env, root = home) =>
  diskFloorGate({ root, note: () => {}, env: { ...env, HOME: home, USERPROFILE: home } });

describe('with a daemon holding the home', () => {
  beforeEach(() => {
    plantClaim(daemonClaimRoot(), 'exclusive', liveClaimOwner());
  });

  test('above the hard floor it asks for no tick and refuses nothing', async () => {
    const tick = vi.spyOn(client, 'requestDaemonTick').mockResolvedValue(true);
    await expect(gate({ ...process.env, STIM_DAEMON: 'on' })).resolves.toEqual({ refusal: null });
    expect(tick).not.toHaveBeenCalled();
  });

  test('under the hard floor it runs the ladder first, and refuses STIM_LOW_DISK only when that did not free enough', async () => {
    free = 4 * GB;
    const tick = vi.spyOn(client, 'requestDaemonTick').mockImplementation(async () => {
      free = 4.5 * GB;
      return true;
    });
    await expect(gate({ ...process.env, STIM_DAEMON: 'on' })).resolves.toMatchObject({
      refusal: { code: 'STIM_LOW_DISK', message: expect.stringContaining("after the stim-daemon's pressure ladder") },
    });
    expect(tick).toHaveBeenCalledOnce();

    free = 4 * GB;
    tick.mockImplementation(async () => {
      free = 9 * GB;
      return true;
    });
    await expect(gate({ ...process.env, STIM_DAEMON: 'on' })).resolves.toEqual({ refusal: null });
  });
});

describe('largest uses on the short volume', () => {
  beforeEach(() => {
    free = 4 * GB;
    vi.spyOn(client, 'requestDaemonTick').mockResolvedValue(false);
  });

  test('reports registered projects and worktrees by size without measuring other volumes', async () => {
    vi.stubEnv('STIM_HOME', join(home, '.stim'));
    const project = join(home, 'app');
    const worktree = join(project, '.worktrees', 'feature');
    const avd = join(home, '.android', 'avd');
    mkdirSync(worktree, { recursive: true });
    mkdirSync(avd, { recursive: true });
    upsertProject(worktree, {});
    upsertProject(project, {});
    const { statSync: realStat } = await vi.importActual<typeof import('node:fs')>('node:fs');
    const avdStat = realStat(avd);
    avdStat.dev += 1;
    vi.mocked(statSync).mockImplementation((...args) => (args[0] === avd ? avdStat : realStat(...args)));
    const size = vi.spyOn(fsUtil, 'measuredDirectorySizeAsync').mockImplementation(async (path) => {
      if (path === avd) return 20 * GB ** 3;
      if (path === project) return 8 * GB ** 3;
      if (path === worktree) return 6 * GB ** 3;
      return 0;
    });

    const { refusal } = await gate(process.env, worktree);
    expect(refusal?.message).toContain(`Largest uses: project ${project}: 8.0G; project ${worktree}: 6.0G.`);
    expect(size).not.toHaveBeenCalledWith(avd, expect.anything());
  });

  test('measures and labels the directory behind a registered project symlink', async () => {
    const project = join(home, 'app');
    const link = join(home, 'linked-app');
    mkdirSync(project);
    symlinkSync(project, link, 'junction');
    upsertProject(link, {});
    vi.spyOn(fsUtil, 'measuredDirectorySizeAsync').mockImplementation(async (path) => (path === project ? GB ** 3 : 0));

    const { refusal } = await gate();
    expect(refusal?.message).toContain(`Largest uses: project ${project}: 1.0G.`);
  });

  test('omits the list when no candidate is on the short volume', async () => {
    const project = join(home, 'app');
    mkdirSync(project);
    upsertProject(project, {});
    vi.mocked(budget.readVolumeSpaceAsync).mockResolvedValue([
      { volume: '/short', freeMb: free, device: statSync(home).dev + 1 },
    ]);
    const size = vi.spyOn(fsUtil, 'measuredDirectorySizeAsync').mockResolvedValue(GB ** 3);

    const { refusal } = await gate(process.env, project);
    expect(refusal?.code).toBe('STIM_LOW_DISK');
    expect(refusal?.message).not.toContain('Largest uses');
    expect(size).not.toHaveBeenCalled();
  });

  test.each(['registered', 'unregistered'])('reserves a slot for the %s current checkout', async (registration) => {
    for (let index = 0; index < 12; index++) {
      const project = join(home, `app-${index}`);
      mkdirSync(project);
      upsertProject(project, {});
    }
    const root = join(home, 'app-current');
    mkdirSync(root);
    if (registration === 'registered') upsertProject(root, {});
    const size = vi.spyOn(fsUtil, 'measuredDirectorySizeAsync').mockResolvedValue(GB ** 3);

    const { refusal } = await gate(process.env, root);
    expect(refusal?.message).toContain(`project ${root}: 1.0G`);
    expect(size.mock.calls.filter(([path]) => path.startsWith(join(home, 'app-')))).toHaveLength(12);
  });
});

describe('with no daemon holding the home, as on Windows', () => {
  let root: string;

  beforeEach(() => {
    const real = getExecutor();
    setExecutor({ ...real, runFileQuiet: (file) => (file === 'ps' ? '' : null) });
    root = join(home, 'old');
    mkdirSync(root);
    ensureWorkspaceStorage(root);
    upsertProject(root, {});
    recordWorkspaceUse(root, new Date(Date.now() - 4 * 24 * 60 * 60_000));
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(join(workspaceLogsDir(root), 'metro.ndjson'), '');
    writeFileSync(join(workspaceLogsDir(root), 'device.ndjson'), '{}\n');
  });

  test.each(['on', 'report', 'off'])(
    'an unavailable daemon in %s mode never makes the gate run local cleanup',
    async (mode) => {
      free = 4 * GB;
      const tick = vi.spyOn(client, 'requestDaemonTick').mockResolvedValue(false);
      await expect(gate({ ...process.env, STIM_DAEMON: mode })).resolves.toMatchObject({
        refusal: { code: 'STIM_LOW_DISK' },
      });
      expect(tick).toHaveBeenCalledOnce();
      expect(readDormantStage(readWorkspaceState(root))).toBeNull();
      expect(readFileSync(join(workspaceLogsDir(root), 'device.ndjson'), 'utf8')).toBe('{}\n');
    },
  );

  test('a command that creates running state records its use before any pass runs', async () => {
    writeFileSync(join(root, 'package.json'), '{}');
    const cwd = process.cwd();
    process.chdir(root);
    try {
      await beforeCommand(
        'ios',
        { ...process.env, STIM_DAEMON: 'off', HOME: home, USERPROFILE: home },
        { cwd: root, recordUse: true, deviceLogs: false },
      );
    } finally {
      process.chdir(cwd);
    }
    expect(Date.now() - Date.parse(String(readWorkspaceState(root)?.lastUsedAt))).toBeLessThan(60_000);
  });
});
