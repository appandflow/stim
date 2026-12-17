import {
  buildStats,
  machineReport,
  parseGcReport,
  rankedOwners,
  sizeLabel,
  type GcReport,
  type InventoryDevice,
} from '@/lib/machine-report';
import type { EnvironmentState, MachineOwner, StatusPayload } from '@/protocol/types';

const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const GB = 1e9;
const REPO = '/Users/dev/app';
const MAIN = `${REPO}/apps/mobile`;
const FEATURE_TREE = `${REPO}/.worktrees/feature`;
const FEATURE = `${FEATURE_TREE}/apps/mobile`;
const FEATURE_WEB = `${FEATURE_TREE}/apps/web`;

function env(path: string, fields: Partial<EnvironmentState> = {}): EnvironmentState {
  return { path, live: false, memoryMb: 0, warnings: [], issues: [], ...fields } as EnvironmentState;
}

function status(environments: EnvironmentState[], fields: Partial<StatusPayload> = {}): StatusPayload {
  return {
    environments,
    capacity: { liveCount: 0, committedMb: 0, totalMemoryMb: 0, overCapacity: false },
    deviceLeases: [],
    unprovisionedWorktrees: [],
    simctlAvailable: true,
    ...fields,
  };
}

function device(fields: Partial<InventoryDevice> & Pick<InventoryDevice, 'id' | 'owner'>): InventoryDevice {
  return {
    kind: 'ios',
    name: fields.id,
    model: 'iPhone 18 Pro',
    runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
    lastUsedAt: null,
    bytes: null,
    project: null,
    slot: null,
    ...fields,
  };
}

const disk = (nodeModulesBytes: number) => ({
  worktreeBytes: nodeModulesBytes * 2,
  nodeModulesBytes,
  buildBytes: 1 * GB,
  measuredAt: '2026-09-28T11:00:00.000Z',
});

const feature = { path: FEATURE_TREE, branch: 'feature', repository: REPO };

const payload = status([
  env(MAIN, { disk: disk(2 * GB) }),
  env(FEATURE, {
    worktree: feature,
    disk: disk(1 * GB),
    android: { name: 'stim-feature', owned: true, physical: false, disk: { bytes: 4 * GB, measuredAt: '' } },
  }),
  env(FEATURE_WEB, { worktree: feature, disk: disk(1 * GB) }),
]);

const gc: GcReport = {
  sections: {
    workspaceBuildOutputs: [
      { dir: '/s/a', projectRoot: MAIN, bytes: 3 * GB, idleDays: 0, willClear: false },
      { dir: '/s/b', projectRoot: FEATURE, bytes: 5 * GB, idleDays: 9, willClear: true },
    ],
    workspaceLogs: [
      { projectRoot: MAIN, bytes: 0.1 * GB, trimBytes: 0, willTrim: false },
      { projectRoot: FEATURE, bytes: 0.2 * GB, trimBytes: 0.15 * GB, willTrim: true },
    ],
    linkedWorktrees: [
      {
        path: FEATURE_TREE,
        idleDays: 9,
        mergedInto: 'origin/main',
        pullRequest: null,
        willRemove: true,
        detail: 'merged',
      },
    ],
    parkedSimulators: [{ udid: 'PARKED', name: 'stim-parked', bytes: 2 * GB }],
    caches: [
      { name: 'Metro transform cache', dir: '/c/metro/app', bytes: 1 * GB, note: null },
      { name: 'Metro transform cache', dir: '/c/metro/web', bytes: 0.5 * GB, note: null },
    ],
  },
  inventory: {
    devices: [
      device({ id: 'MAIN-SIM', owner: 'workspace', project: MAIN, bytes: 6 * GB }),
      device({ id: 'stim-feature', kind: 'android', owner: 'workspace', project: FEATURE, runtime: null }),
      device({ id: 'PARKED', owner: 'parked', bytes: 2 * GB }),
      device({ id: 'MINE', owner: 'user', bytes: 7 * GB, lastUsedAt: '2026-09-26T12:00:00.000Z' }),
    ],
    runtimes: [
      {
        identifier: 'RT1',
        runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
        version: '27.0',
        build: '24A434',
        bytes: 8 * GB,
        deviceCount: 3,
      },
      {
        identifier: 'RT2',
        runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-4',
        version: null,
        build: null,
        bytes: 7 * GB,
        deviceCount: 0,
      },
    ],
    systemImages: [{ package: 'system-images;android-36;google_apis;arm64-v8a', avdCount: 1 }],
    notices: [],
  },
};

describe('machineReport', () => {
  const report = machineReport(payload, gc, NOW);

  it('sizes each workspace from status and gc, and counts a worktree shared node_modules once', () => {
    const [repository] = report.repositories;
    expect(repository!.path).toBe(REPO);
    const byPath = new Map(repository!.worktrees.map((row) => [row.path, row]));
    expect(byPath.get(FEATURE)).toMatchObject({
      nodeModules: 1 * GB,
      devices: 4 * GB,
      outputs: 5 * GB,
      logs: 0.2 * GB,
      total: { bytes: 10.2 * GB, complete: true },
      lifecycle: { label: 'Merged into main', tone: 'success' },
    });
    expect(byPath.get(FEATURE_WEB)?.total).toEqual({ bytes: 1 * GB, complete: true });
    expect(byPath.get(MAIN)?.total).toEqual({ bytes: 11.1 * GB, complete: true });
    expect(repository!.total?.bytes).toBeCloseTo(21.3 * GB);
    const primary = machineReport(
      status([
        env(`${REPO}/apps/a`, { checkout: REPO, disk: { ...disk(GB), buildBytes: 0 } }),
        env(`${REPO}/apps/b`, { checkout: REPO, disk: { ...disk(2 * GB), buildBytes: 0 } }),
      ]),
      null,
      NOW,
    );
    expect(primary.repositories[0]?.total).toEqual({ bytes: 3 * GB, complete: true });
    expect(primary.categories.find((category) => category.key === 'nodeModules')?.total).toEqual({
      bytes: 3 * GB,
      complete: true,
    });
  });

  it('counts only the private part of a cloned node_modules and reports the rest as shared', () => {
    const cloned = machineReport(
      status([
        env(FEATURE, { worktree: feature, disk: { ...disk(1.5 * GB), nodeModulesPrivateBytes: 0.012 * GB } }),
        env(FEATURE_WEB, { worktree: feature, disk: { ...disk(1.5 * GB), nodeModulesPrivateBytes: null } }),
      ]),
      null,
      NOW,
    );
    const rows = new Map(
      cloned.repositories.flatMap((repository) => repository.worktrees).map((row) => [row.path, row]),
    );
    expect(rows.get(FEATURE)?.nodeModules).toBeCloseTo(0.012 * GB);
    expect(rows.get(FEATURE)?.nodeModulesShared).toBeCloseTo(1.488 * GB);
    expect(rows.get(FEATURE_WEB)).toMatchObject({ nodeModules: 1.5 * GB, nodeModulesShared: null });
  });

  it('counts a primary checkout at the full size of its node_modules, so shared bytes are counted once', () => {
    const source = machineReport(
      status([
        env(MAIN, { checkout: REPO, disk: { ...disk(1.5 * GB), nodeModulesPrivateBytes: 0.012 * GB } }),
        env(FEATURE, { worktree: feature, disk: { ...disk(1.5 * GB), nodeModulesPrivateBytes: 0 } }),
      ]),
      null,
      NOW,
    );
    const rows = new Map(
      source.repositories.flatMap((repository) => repository.worktrees).map((row) => [row.path, row]),
    );
    expect(rows.get(MAIN)).toMatchObject({ nodeModules: 1.5 * GB, nodeModulesShared: null });
    expect(rows.get(FEATURE)).toMatchObject({ nodeModules: 0, nodeModulesShared: 1.5 * GB });
    expect(source.categories.find((category) => category.key === 'nodeModules')?.total.bytes).toBe(1.5 * GB);
  });

  it('lists every device with its owner, taking an AVD size the gc inventory lacks from status', () => {
    expect(report.devices.map((row) => [row.name, row.owner.label, row.bytes])).toEqual([
      ['MINE', 'Yours', 7 * GB],
      ['MAIN-SIM', 'Stim \u00B7 app', 6 * GB],
      ['stim-feature', 'Stim \u00B7 feature', 4 * GB],
      ['PARKED', 'Stim \u00B7 parked', 2 * GB],
    ]);
    expect(report.devices[0]!.subtitle).toBe('iOS 27.0 \u00B7 used 2d ago');
  });

  it('lists what stim gc frees, largest first, leaving caches and kept outputs out', () => {
    expect(report.free.map((row) => [row.title, row.command])).toEqual([
      ['Build outputs of feature', 'stim gc --pressure high'],
      ['stim-parked', 'stim gc'],
      ['Worktree feature', 'stim worktree remove'],
      ['Logs of feature', 'stim gc'],
    ]);
  });

  it('folds rows under 1 MB and records into housekeeping, keeping unsized devices and worktrees listed', () => {
    const small = machineReport(
      status([]),
      {
        sections: {
          deadProjects: [{ path: '/Users/dev/deleted' }],
          orphanedWorkspaces: [
            { dir: '/s/tiny', bytes: 8192 },
            { dir: '/s/big', bytes: 1_000_000 },
          ],
          parkedSimulators: [{ udid: 'UNSIZED', name: 'stim-unsized', bytes: null }],
          linkedWorktrees: [
            {
              path: '/r/merged',
              idleDays: 9,
              mergedInto: 'origin/main',
              pullRequest: null,
              willRemove: true,
              detail: null,
            },
          ],
        },
      },
      NOW,
    );
    expect(small.free).toHaveLength(5);
    expect(small.housekeeping.rows.map((row) => row.id)).toEqual(['workspace:/s/tiny', 'project:/Users/dev/deleted']);
    expect(small.housekeeping.total).toEqual({ bytes: 8192, complete: true });
  });

  it('puts unused runtimes first and names caches that share a name by their folder', () => {
    expect(report.runtimes.map((row) => [row.title, row.unused])).toEqual([
      ['iOS 26.4', true],
      ['iOS 27.0', false],
      ['Android 36 \u00B7 google_apis', false],
    ]);
    expect(report.caches.map((row) => row.title)).toEqual(['Metro transform cache: app', 'Metro transform cache: web']);
  });

  it('keeps the sized devices in a workspace total whose other devices are unsized', () => {
    const partial = machineReport(
      status([env(MAIN, { disk: disk(2 * GB) })]),
      {
        sections: {},
        inventory: {
          devices: [
            device({ id: 'SIM', owner: 'workspace', project: MAIN, bytes: 6 * GB }),
            device({ id: 'AVD', kind: 'android', owner: 'workspace', project: MAIN }),
          ],
          runtimes: [],
          systemImages: [],
          notices: [],
        },
      },
      NOW,
    );
    expect(partial.repositories[0]!.worktrees[0]!.total).toEqual({ bytes: 8 * GB, complete: false });
  });

  it('counts the recordings of a removed workspace once, inside its workspace data', () => {
    const removed = machineReport(
      status([]),
      {
        sections: {
          orphanedWorkspaces: [{ dir: '/s/gone', bytes: 3 * GB }],
          recordings: [
            {
              dir: '/s/gone/recordings',
              projectRoot: null,
              bytes: 1 * GB,
              deleteBytes: 1 * GB,
              willDelete: true,
              withWorkspace: true,
            },
            {
              dir: '/s/dead/recordings',
              projectRoot: '/Users/dev/deleted',
              bytes: 0.25 * GB,
              deleteBytes: 0.25 * GB,
              willDelete: true,
              withWorkspace: true,
            },
            {
              dir: '/s/a/recordings',
              projectRoot: MAIN,
              bytes: 0.5 * GB,
              deleteBytes: 0,
              willDelete: false,
              withWorkspace: false,
            },
          ],
        },
      },
      NOW,
    );
    expect(removed.categories.find((category) => category.key === 'stimOutputs')?.total.bytes).toBe(3.75 * GB);
    expect(removed.free.map((row) => row.title)).toEqual(['Data of a removed workspace']);
  });

  it('frees a worktree for its pull request only when that pull request holds its head', () => {
    const worktree = (containsHead: boolean) =>
      machineReport(
        status([env(FEATURE, { worktree: feature })]),
        {
          sections: {
            linkedWorktrees: [
              {
                path: FEATURE_TREE,
                idleDays: 30,
                mergedInto: null,
                pullRequest: { number: 7, state: 'closed', url: '', containsHead },
                willRemove: true,
                detail: '',
              },
            ],
          },
        },
        NOW,
      ).free.map((row) => row.title);
    expect(worktree(true)).toEqual(['Worktree feature']);
    expect(worktree(false)).toEqual([]);
  });

  it('marks a category with an unsized part as a lower bound', () => {
    const runtimes = report.categories.find((category) => category.key === 'runtimes');
    expect(runtimes?.total).toEqual({ bytes: 15 * GB, complete: false });
    expect(sizeLabel(runtimes!.total)).toBe('\u2265 15.0 GB');
  });

  it('shows only the Stim devices status measured when the server has no gc report', () => {
    const bare = machineReport(payload, null, NOW);
    expect(bare.inventory).toBe(false);
    expect(bare.devices.map((row) => [row.name, row.bytes])).toEqual([['stim-feature', 4 * GB]]);
    expect(bare.free).toEqual([]);
    expect(bare.categories.find((category) => category.key === 'otherDevices')?.total.complete).toBe(false);
  });

  it('reads an open pull request and a worktree stim worktree warm has not set up', () => {
    const tree = { path: `${REPO}/.worktrees/cold`, branch: 'cold', repository: REPO };
    const withPull = machineReport(
      status([env(MAIN)], {
        unprovisionedWorktrees: [
          tree,
          {
            ...tree,
            path: `${REPO}/.worktrees/review`,
            pullRequest: {
              number: 42,
              url: '',
              title: '',
              state: 'draft',
              checks: null,
              reviewDecision: null,
              checkedAt: '',
            },
          },
        ],
      }),
      null,
      NOW,
    );
    const lifecycles = withPull.repositories[0]!.worktrees.map((row) => row.lifecycle?.label ?? null);
    expect(new Set(lifecycles)).toEqual(new Set([null, 'Not warmed', 'PR #42 open']));
  });
});

describe('parseGcReport', () => {
  it('takes a gc payload and drops an inventory an older stim does not send', () => {
    expect(parseGcReport({ command: 'stats' })).toBeNull();
    expect(parseGcReport({ sections: {}, inventory: null })).toEqual({ sections: {}, inventory: null });
    const agentDevice = { version: 1, bytes: 4600000000, stateDir: { dir: '/home/.agent-device' } };
    const swiftpmCache = {
      version: 1,
      dir: '/home/.cache/org.swift.swiftpm',
      present: true,
      bytes: 1500000000,
      complete: true,
    };
    expect(parseGcReport({ sections: { agentDevice, swiftpmCache }, inventory: null })?.sections).toEqual({
      agentDevice,
      swiftpmCache,
    });
  });
});

describe('rankedOwners', () => {
  it('ranks by memory, then CPU', () => {
    const owner = (name: string, memoryMb: number, cpuPercent: number) =>
      ({ name, memoryMb, cpuPercent }) as MachineOwner;
    expect(rankedOwners([owner('a', 100, 5), owner('b', 900, 1), owner('c', 100, 50)]).map((o) => o.name)).toEqual([
      'b',
      'c',
      'a',
    ]);
  });
});

describe('buildStats', () => {
  it('reads each platform of the stats machine section with its cache hit rate', () => {
    expect(
      buildStats({
        machine: { ios: { runs: 10, failed: 1, hits: 3, misses: 1, timeSavedMs: 60_000 }, android: {} },
        agentDevice: { version: 1, bytes: 4600000000 },
        swiftpmCache: {
          version: 1,
          dir: '/home/.cache/org.swift.swiftpm',
          present: true,
          bytes: 1500000000,
          complete: true,
        },
      }),
    ).toEqual([{ platform: 'ios', runs: 10, failed: 1, hitRate: 0.75, timeSavedMs: 60_000 }]);
    expect(buildStats(null)).toEqual([]);
  });
});

test('lists archived storage separately and never adds it to safe-to-free or caches', () => {
  const plain = machineReport(status([]), null, NOW);
  const report = machineReport(
    status([], {
      archivedUsage: { count: 2, bytes: 1440, byKind: { logs: 100, recordings: 1000, agentActions: 300, record: 40 } },
    }),
    null,
    NOW,
  );
  expect(report.archived).toEqual({
    count: 2,
    bytes: 1440,
    rows: [
      { id: 'logs', title: 'Logs', detail: null, bytes: 100 },
      { id: 'recordings', title: 'Recordings', detail: null, bytes: 1000 },
      { id: 'agentActions', title: 'Agent Actions', detail: null, bytes: 300 },
      { id: 'record', title: 'Records', detail: null, bytes: 40 },
    ],
  });
  expect(report.free).toEqual(plain.free);
  expect(report.freeTotal).toEqual(plain.freeTotal);
  expect(report.caches).toEqual(plain.caches);
  expect(plain.archived).toBeNull();
  expect(
    machineReport(
      status([], {
        archivedUsage: { count: 0, bytes: 0, byKind: { logs: 0, recordings: 0, agentActions: 0, record: 0 } },
      }),
      null,
      NOW,
    ).archived,
  ).toBeNull();
});
