import { spawn, type ChildProcess } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readClaimSet } from '@stim-cli/core/ownership-claim';
import type { RealSizeResult } from 'real-size';
import {
  ENDED_AGENT_RETENTION_MS,
  diskUsageCacheFile,
  diskUsageWalkClaims,
  readAgentSessionsCache,
  readDiskUsage,
  readEndedAgentSessions,
  readPullRequestCache,
  readStatusWalkRest,
  type EnvironmentState,
} from '@stim-cli/core/state';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { applyStatusMeasures, createStatusMeasurer } from '../status-measures.ts';
import { checkCounts } from '../workspace/pull-request.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';

const GRAPHQL = readFileSync(new URL('./fixtures/gh-pull-requests-graphql.json', import.meta.url), 'utf-8');
const HEAD = 'dcce0407269e492928e083695fd7b134e64e7af4';
const BRANCH = 'feat/1688-physical-device-tiles';

let home: string;
let app: string;
let avd: string;
let calls: { file: string; args: string[]; targets?: string[] }[];
let head: string;
let clock: number;
let gate: Promise<void> | null;
let duFails: boolean;
let failing: string[];
let duPid: number;
let kilobytes: Record<string, number>;
let walkMs: (targets: string[]) => number;
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-status-measures-'));
  process.env.STIM_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ANDROID_AVD_HOME = join(home, 'avd');
  app = join(home, 'app');
  avd = join(home, 'avd', 'stim-t.avd');
  mkdirSync(join(app, 'node_modules'), { recursive: true });
  mkdirSync(join(app, 'src'));
  mkdirSync(avd, { recursive: true });
  avd = realpathSync(avd);
  writeFileSync(join(home, 'avd', 'stim-t.ini'), `path=${avd}\n`);
  mkdirSync(workspaceDir(app), { recursive: true });
  calls = [];
  head = HEAD;
  clock = Date.parse('2026-09-27T10:00:00.000Z');
  gate = null;
  duFails = false;
  failing = [];
  duPid = process.pid;
  walkMs = () => 0;
  kilobytes = {
    [join(realpathSync(app), 'src')]: 600,
    [join(app, 'node_modules')]: 400,
    [workspaceDir(app)]: 200,
    [avd]: 3000,
  };
  const real = getExecutor();
  setExecutor({
    ...real,
    findExecutable: (name) => (name === 'gh' ? '/usr/bin/gh' : real.findExecutable(name)),
    runFileAsync: async (file, args = [], opts) => {
      const call: (typeof calls)[number] = { file, args };
      calls.push(call);
      if (file === 'nice' && args[2] === 'find') throw new Error('find: unknown predicate');
      if (file === 'nice') {
        const realSize = args.includes('--json');
        const targets: string[] = args.slice(realSize ? args.indexOf('--') + 1 : 4);
        call.targets = targets;
        opts?.onSpawn?.({ pid: duPid } as ChildProcess);
        await gate;
        clock += walkMs(targets);
        if (duFails || targets.some((path) => failing.includes(path)))
          throw Object.assign(new Error(`Command timed out after 120000ms: ${args[2]}`), {
            status: null,
            signal: 'SIGKILL',
            code: 'ETIMEDOUT',
            stdout: '',
            stderr: '',
          });
        if (realSize) {
          const [path = ''] = targets;
          const allocated = (kilobytes[path] ?? 1) * 1024;
          const total = { allocated, private: allocated, files: 1, exact: true, skipped: 0 };
          const result: RealSizeResult = { paths: [{ path, ...total }], total };
          return JSON.stringify(result);
        }
        return targets.map((path: string) => `${kilobytes[path] ?? 1}\t${path}\n`).join('');
      }
      if (file === 'git') return `${head}\n`;
      if (file === 'gh') return GRAPHQL;
      if (file === process.execPath) return real.runFileAsync(file, args, opts);
      throw new Error(`unexpected ${file}`);
    },
  });
});

afterEach(() => {
  resetExecutor();
  delete process.env.STIM_HOME;
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = realUserProfile;
  delete process.env.ANDROID_AVD_HOME;
  rmSync(home, { recursive: true, force: true });
});

function duWalks(): string[][] {
  return calls.flatMap((call) => (call.targets ? [call.targets] : []));
}

function environment(): EnvironmentState {
  return {
    path: app,
    live: true,
    memoryMb: 0,
    warnings: [],
    issues: [],
    worktree: {
      path: app,
      branch: BRANCH,
      repository: join(home, 'repo'),
      git: { changed: 0, untracked: 0, upstream: null, ahead: null, behind: null, mergedInto: null },
    },
    android: { name: 'stim-t', owned: true, physical: false },
  };
}

test('measures stale folders and pull requests in the background, then status reads only the caches', async () => {
  const updated = vi.fn<() => void>();
  const measurer = createStatusMeasurer({ updated, now: () => clock });
  const state = environment();
  measurer.schedule([state], [state.worktree!]);
  await vi.waitFor(() => {
    expect(readDiskUsage(avd)).not.toBeNull();
    expect(readPullRequestCache(app)).not.toBeNull();
  });

  const read = environment();
  applyStatusMeasures([read], [read.worktree!]);
  const measuredAt = '2026-09-27T10:00:00.000Z';
  expect(read.disk).toEqual({
    worktreeBytes: 1000 * 1024,
    nodeModulesBytes: 400 * 1024,
    nodeModulesPrivateBytes: process.platform === 'win32' ? null : 400 * 1024,
    buildBytes: 200 * 1024,
    measuredAt,
  });
  expect(read.android?.disk).toEqual({ bytes: 3000 * 1024, measuredAt });
  expect(read.worktree?.pullRequest).toEqual({
    number: 1692,
    url: 'https://github.com/appandflow/stim/pull/1692',
    title: 'feat(status): show leased physical devices as device tiles',
    state: 'open',
    checks: { passing: 10, failing: 0, pending: 0 },
    reviewDecision: null,
    checkedAt: measuredAt,
  });
  expect(readPullRequestCache(app)).toMatchObject({ containsHead: true, endedAt: null });
  expect(duWalks()).toHaveLength(4);
  expect(calls.filter((call) => call.file === 'gh')).toHaveLength(1);
  expect(updated).toHaveBeenCalled();

  calls = [];
  clock += 60_000;
  measurer.schedule([state], [state.worktree!]);
  await vi.waitFor(() => expect(calls.some((call) => call.file === 'git')).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls.map((call) => call.file)).toEqual(['git']);

  calls = [];
  clock += 60_000;
  head = 'f'.repeat(40);
  measurer.schedule([state], [state.worktree!]);
  await vi.waitFor(() => expect(readPullRequestCache(app)?.head).toBe(head));
  expect(calls.filter((call) => call.file === 'gh')).toHaveLength(1);
});

test('status reports node_modules only while its install is the one that was measured, as gc and the daemon do', async () => {
  const state = environment();
  createStatusMeasurer({ updated: () => {}, now: () => clock }).schedule([state], []);
  await vi.waitFor(() => expect(readDiskUsage(join(app, 'node_modules'))?.signature).toBeDefined());
  await vi.waitFor(() => expect(readDiskUsage(app + sep + sep + '.')).not.toBeNull());

  const measured = environment();
  applyStatusMeasures([measured], []);
  expect(measured.disk).toMatchObject({ worktreeBytes: 1000 * 1024, nodeModulesBytes: 400 * 1024 });

  writeFileSync(join(app, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
  const reinstalled = environment();
  applyStatusMeasures([reinstalled], []);
  expect(reinstalled.disk).toMatchObject({
    worktreeBytes: null,
    nodeModulesBytes: null,
    nodeModulesPrivateBytes: null,
  });
});

test('a checkout is measured without the linked worktrees nested under it', async () => {
  kilobytes = {};
  const common = join(app, '.git');
  const nested = join(app, '.worktrees', 'feature');
  mkdirSync(join(common, 'worktrees', 'feature'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(app, '.worktrees', 'plain'));
  writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(common, 'worktrees', 'feature', 'HEAD'), 'ref: refs/heads/feature\n');
  writeFileSync(join(common, 'worktrees', 'feature', 'gitdir'), `${join(nested, '.git')}\n`);
  const root = realpathSync(app);
  const state = environment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(readDiskUsage(app + sep + sep + '.')).not.toBeNull());

  const checkoutWalk = duWalks().find((targets) => targets.some((path) => path.startsWith(root)))!;
  expect(checkoutWalk.toSorted()).toEqual(
    [join(root, '.git'), join(root, '.worktrees', 'plain'), join(root, 'src')].toSorted(),
  );
  expect(readDiskUsage(app + sep + sep + '.')?.bytes).toBe(3 * 1024);

  const checkout = join(home, 'separate-checkout');
  const metadata = join(home, 'separate-metadata');
  mkdirSync(metadata);
  mkdirSync(checkout);
  writeFileSync(join(checkout, '.git'), `gitdir: ${metadata}\n`);
  const apps = join(realpathSync(checkout), 'apps');
  kilobytes[apps] = 2999;
  const siblings = ['one', 'two'].map((name, index) => {
    const path = join(checkout, 'apps', name);
    mkdirSync(join(path, 'src'), { recursive: true });
    kilobytes[join(realpathSync(path), 'src')] = (index + 1) * 1000;
    const sibling = environment();
    sibling.path = path;
    sibling.checkout = checkout;
    sibling.worktree = null;
    sibling.android = null;
    return sibling;
  });
  const siblingMeasurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  await vi.waitFor(() => {
    siblingMeasurer.schedule(siblings, []);
    applyStatusMeasures(siblings, []);
    expect(siblings.map((sibling) => sibling.disk?.worktreeBytes)).toEqual([3001 * 1024, 3001 * 1024]);
  });
  expect(duWalks().filter((targets) => targets.includes(join(apps, 'one', 'src')))).toHaveLength(1);
});

function mobileEnvironment(): EnvironmentState {
  const state = environment();
  state.path = join(app, 'apps', 'mobile');
  state.checkout = app;
  state.android = null;
  state.worktree = null;
  for (const path of [join(app, 'ios', 'Pods'), join(state.path, 'node_modules'), join(state.path, 'ios', 'Pods')]) {
    mkdirSync(path, { recursive: true });
    kilobytes[path] = 100;
  }
  mkdirSync(join(state.path, 'src'), { recursive: true });
  kilobytes[join(realpathSync(state.path), 'src')] = 50;
  return state;
}

test('a nested app excludes its dependency trees from the checkout and adds their trusted sizes', async () => {
  const state = mobileEnvironment();
  const key = app + sep + sep + join('apps', 'mobile');
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  measurer.schedule([state], []);
  await vi.waitFor(() => {
    applyStatusMeasures([state], []);
    expect(state.disk?.worktreeBytes).toBe(1350 * 1024);
  });
  expect(readDiskUsage(key)?.bytes).toBe(650 * 1024);
  expect(duWalks()[0]?.toSorted()).toEqual(
    [join(realpathSync(app), 'src'), join(realpathSync(state.path), 'src')].toSorted(),
  );
  expect(state.disk?.nodeModulesBytes).toBe(500 * 1024);
});

test('checkout refreshes reuse installs and a Pods reinstall invalidates the composed size until measured', async () => {
  const state = mobileEnvironment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  measurer.schedule([state], []);
  await vi.waitFor(() => {
    applyStatusMeasures([state], []);
    expect(state.disk?.worktreeBytes).toBe(1350 * 1024);
  });
  calls = [];
  clock += 6 * 60_000;
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(duWalks()).toHaveLength(1);
  expect(duWalks()[0]).toContain(join(realpathSync(app), 'src'));
  const pods = join(state.path, 'ios', 'Pods');
  writeFileSync(join(pods, 'Manifest.lock'), 'new install');
  const reinstalled: EnvironmentState = { ...state, disk: undefined };
  applyStatusMeasures([reinstalled], []);
  expect(reinstalled.disk?.worktreeBytes).toBeNull();
  kilobytes[pods] = 200;
  calls = [];
  clock += 6 * 60_000;
  measurer.schedule([state], []);
  await vi.waitFor(() => {
    applyStatusMeasures([state], []);
    expect(state.disk?.worktreeBytes).toBe(1450 * 1024);
  });
  expect(duWalks().filter((targets) => targets.includes(pods))).toEqual([[pods]]);
});

test('an update with nothing due reads each size file once', async () => {
  const state = environment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  measurer.schedule([state], []);
  await vi.waitFor(() => {
    applyStatusMeasures([state], []);
    expect(state.disk?.worktreeBytes).toBe(1000 * 1024);
    expect(state.android?.disk).toBeDefined();
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const reads = new Map<string, number>();
  const spy = vi.spyOn(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    measurer.schedule([state], []);
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const [file] of spy.mock.calls)
      if (dirname(String(file)) === dirname(diskUsageCacheFile(app)))
        reads.set(String(file), (reads.get(String(file)) ?? 0) + 1);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
  expect(reads.get(diskUsageCacheFile(avd))).toBe(1);
  expect(Math.max(...reads.values())).toBe(1);
});

test('a dependency tree over six hours old is checked for new clones as often as other folders are walked', async () => {
  const modules = join(app, 'node_modules');
  const clone = join(home, 'linked');
  mkdirSync(join(app, '.git', 'worktrees', 'linked'), { recursive: true });
  mkdirSync(clone);
  writeFileSync(join(app, '.git', 'worktrees', 'linked', 'gitdir'), `${join(clone, '.git')}\n`);
  const state = environment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const settle = async () => {
    calls = [];
    measurer.schedule([state], []);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return duWalks().filter((targets) => targets.includes(modules));
  };
  expect(await settle()).toHaveLength(1);

  clock += 7 * 60 * 60_000;
  expect(await settle()).toEqual([]);
  mkdirSync(join(clone, 'node_modules'));
  clock += 4 * 60_000;
  expect(await settle()).toEqual([]);
  clock += 60_000;
  expect(await settle()).toEqual([[modules]]);
});

test('root and nested environments share one checkout walk and both sets of dependency sizes', async () => {
  const mobile = mobileEnvironment();
  const root = environment();
  const states = [mobile, root];
  createStatusMeasurer({ updated: () => {}, now: () => clock }).schedule(states, []);
  await vi.waitFor(() => {
    applyStatusMeasures(states, []);
    expect(states.map((state) => state.disk?.worktreeBytes)).toEqual([1350 * 1024, 1350 * 1024]);
  });
  expect(duWalks().filter((targets) => targets.includes(join(realpathSync(app), 'src')))).toEqual([
    [join(realpathSync(app), 'apps', 'mobile', 'src'), join(realpathSync(app), 'src')],
  ]);
  expect(readDiskUsage(app + sep + sep + '.,' + join('apps', 'mobile'))).not.toBeNull();
});

test('the walk claim records the du process while it runs and drops it afterwards', async () => {
  const sleeper = spawn('sleep', ['30']);
  try {
    duPid = sleeper.pid!;
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
    measurer.schedule([environment()], []);
    await vi.waitFor(() => expect(readClaimSet(diskUsageWalkClaims()).live[0]?.child?.pid).toBe(sleeper.pid));
    release();
    await vi.waitFor(() => expect(readDiskUsage(avd)).not.toBeNull());
    expect(readClaimSet(diskUsageWalkClaims()).live).toEqual([]);
  } finally {
    sleeper.kill();
  }
});

test('watchers in separate processes share one walk and one failure', async () => {
  let release!: () => void;
  gate = new Promise((resolve) => (release = resolve));
  const state = environment();
  const first = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const second = createStatusMeasurer({ updated: () => {}, now: () => clock });
  first.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toHaveLength(1));
  second.schedule([state], []);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(duWalks()).toHaveLength(1);
  release();
  await vi.waitFor(() => expect(readDiskUsage(avd)).not.toBeNull());
  expect(duWalks()).toHaveLength(4);

  duFails = true;
  calls = [];
  clock += 5 * 60_000;
  first.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toHaveLength(3));
  await new Promise((resolve) => setTimeout(resolve, 20));
  second.schedule([state], []);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(duWalks()).toHaveLength(3);
  expect(duWalks().flat()).not.toContain(join(app, 'node_modules'));

  clock += 5 * 60_000;
  duFails = false;
  second.schedule([state], []);
  await vi.waitFor(() => expect(readDiskUsage(app + sep + sep + '.')?.measuredAt).toBe(new Date(clock).toISOString()));
});

test('a slow walk holds every watcher for 4 times its duration and its own folder for 20 times', async () => {
  const src = join(realpathSync(app), 'src');
  const walk = 120_000;
  walkMs = (targets) => (targets.includes(src) ? walk : 0);
  const start = clock;
  const state = environment();
  const first = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const idle = async () => {
    measurer.schedule([state], []);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const checkoutWalks = () => duWalks().filter((targets) => targets.includes(src));
  first.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toEqual([[src]]));
  await idle();
  expect(duWalks()).toEqual([[src]]);

  clock = start + walk + 4 * walk - 1;
  await idle();
  expect(duWalks()).toHaveLength(1);
  clock += 1;
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toHaveLength(4));

  calls = [];
  clock = start + 21 * walk - 1;
  await idle();
  expect(checkoutWalks()).toEqual([]);
  clock += 1;
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(checkoutWalks()).toEqual([[src]]));
});

test('a folder whose walk keeps failing is retried once its usual max age passes, while due folders still get walked', async () => {
  failing = [avd];
  walkMs = () => 1000;
  const state = environment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const failedAt: number[] = [];
  for (let step = 0; step < 40 && failedAt.length < 3; step++) {
    const before = duWalks().length;
    clock += 6 * 60_000;
    measurer.schedule([state], []);
    await vi.waitFor(() => expect(duWalks()).toHaveLength(before + 1));
    await vi.waitFor(() => expect(readStatusWalkRest()?.writtenAt).toBe(clock));
    if (duWalks().at(-1)?.includes(avd)) failedAt.push(clock);
  }
  expect(failedAt).toHaveLength(3);
  const [first = 0, second = 0, third = 0] = failedAt;
  expect(second - first).toBeLessThan(20 * 60_000);
  expect(third - second).toBe(second - first);
});

test('a checkout without node_modules is walked by its entries, so one installed before du runs is not counted', async () => {
  rmSync(join(app, 'node_modules'), { recursive: true });
  const src = join(realpathSync(app), 'src');
  createStatusMeasurer({ updated: () => {}, now: () => clock }).schedule([environment()], []);
  await vi.waitFor(() => expect(readDiskUsage(app + sep + sep + '.')).not.toBeNull());
  expect(duWalks().filter((targets) => targets.includes(src))).toEqual([[src]]);
});

test('a walk the machine slept through counts as 125 seconds for the rest and the spacing', async () => {
  const src = join(realpathSync(app), 'src');
  const asleep = 8 * 60 * 60_000;
  walkMs = (targets) => (targets.includes(src) ? asleep : 0);
  const state = environment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(readDiskUsage(app + sep + sep + '.')).not.toBeNull());
  await vi.waitFor(() => expect(readStatusWalkRest()?.writtenAt).toBe(clock));
  const walkedAt = clock;
  expect(readStatusWalkRest()?.until).toBe(walkedAt + 4 * 125_000);

  walkMs = () => 0;
  calls = [];
  clock = walkedAt - asleep + 21 * 125_000 - 1;
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toHaveLength(3));
  expect(duWalks().filter((targets) => targets.includes(src))).toEqual([]);
  clock += 1;
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(duWalks().filter((targets) => targets.includes(src))).toEqual([[src]]));
});

test('a whole-checkout entry an older Stim wrote is read as is, and the newer of the two entries wins', async () => {
  const at = (minutes: number) => new Date(clock + minutes * 60_000).toISOString();
  const legacy = (bytes: number, measuredAt: string) =>
    writeFileSync(diskUsageCacheFile(app), JSON.stringify({ path: app, bytes, measuredAt }));
  const read = () => {
    const state = environment();
    applyStatusMeasures([state], []);
    return state.disk?.worktreeBytes;
  };
  mkdirSync(join(home, 'disk-usage'), { recursive: true });
  legacy(1400 * 1024, at(0));
  writeFileSync(
    diskUsageCacheFile(join(app, 'node_modules')),
    JSON.stringify({ path: join(app, 'node_modules'), bytes: 400 * 1024, measuredAt: at(0) }),
  );
  expect(read()).toBe(1400 * 1024);

  clock += 60_000;
  createStatusMeasurer({ updated: () => {}, now: () => clock }).schedule([environment()], []);
  await vi.waitFor(() => expect(read()).toBe(1000 * 1024));

  legacy(1500 * 1024, at(1));
  expect(read()).toBe(1500 * 1024);
});

test('a reinstalled node_modules is walked before a checkout that is due again', async () => {
  const state = environment();
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(readDiskUsage(avd)).not.toBeNull());

  writeFileSync(join(app, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
  walkMs = () => 1000;
  calls = [];
  clock += 6 * 60_000;
  measurer.schedule([state], []);
  await vi.waitFor(() => expect(duWalks()).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(duWalks()).toEqual([[join(app, 'node_modules')]]);
});

test('a session that stops running stays listed as ended with its links for 3 days, and running again wins', async () => {
  clock = Date.now();
  const firstAt = new Date(clock).toISOString();
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const claude = join(sessions, `${process.pid}.json`);
  const run = () =>
    writeFileSync(
      claude,
      JSON.stringify({
        pid: process.pid,
        sessionId: 'live',
        cwd: app,
        name: 'Fix tiles',
        startedAt: clock,
        bridgeSessionId: 'session_01abc',
      }),
    );
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const discover = async (count: number) => {
    const before = readAgentSessionsCache()?.discoveredAt;
    const state = environment();
    measurer.schedule([state], []);
    await vi.waitFor(() => {
      const cache = readAgentSessionsCache();
      expect(cache?.discoveredAt).not.toBe(before);
      expect(cache?.sessions).toHaveLength(count);
    });
  };
  const read = () => {
    const state = environment();
    applyStatusMeasures([state], []);
    return state;
  };

  run();
  recordWorkspaceUse(app, new Date(clock), { CLAUDE_CODE_SESSION_ID: 'live' });
  await discover(1);
  expect(read().agents?.map((agent) => agent.sessionId)).toEqual(['live']);
  expect(read().endedAgents).toBeUndefined();

  rmSync(claude);
  clock += 20_000;
  await discover(0);
  const ended = read();
  expect(ended.agents).toBeUndefined();
  expect(ended.endedAgents).toEqual([
    {
      tool: 'claude-code',
      sessionId: 'live',
      title: 'Fix tiles',
      cwd: realpathSync(app),
      startedAt: firstAt,
      lastActiveAt: firstAt,
      webUrl: 'https://claude.ai/code/session_01abc',
      endedAt: firstAt,
    },
  ]);
  expect(readEndedAgentSessions(app, Date.parse(firstAt) + ENDED_AGENT_RETENTION_MS + 1)).toEqual([]);

  run();
  clock += 20_000;
  await discover(1);
  const resumed = read();
  expect(resumed.agents?.map((agent) => agent.sessionId)).toEqual(['live']);
  expect(resumed.endedAgents).toBeUndefined();
});

test('a multi-workspace Antigravity session dropping one workspace records it ended there even with a recorded command', async () => {
  clock = Date.now();
  const appB = join(home, 'app-b');
  mkdirSync(appB, { recursive: true });
  mkdirSync(workspaceDir(appB), { recursive: true });
  const envB = (): EnvironmentState => ({ path: appB, live: false, memoryMb: 0, warnings: [], issues: [] });

  const agHome = join(home, '.gemini', 'antigravity');
  mkdirSync(agHome, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(agHome, 'conversation_summaries.db');
  const writeUris = (dirs: string[]) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        killed INTEGER
      );
    `);
    db.prepare('DELETE FROM conversation_summaries').run();
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ag-shared',
      'Shared work',
      new Date(clock).toISOString().replace('T', ' ').replace('Z', '+00:00'),
      JSON.stringify(dirs.map((dir) => pathToFileURL(dir).href)),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      0,
      0,
    );
    db.close();
  };

  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const discover = async (count: number) => {
    const before = readAgentSessionsCache()?.discoveredAt;
    const states = [environment(), envB()];
    measurer.schedule(states, []);
    await vi.waitFor(() => {
      const cache = readAgentSessionsCache();
      expect(cache?.discoveredAt).not.toBe(before);
      expect(cache?.sessions).toHaveLength(count);
    });
  };
  const readBoth = () => {
    const states = [environment(), envB()];
    applyStatusMeasures(states, []);
    return states;
  };

  writeUris([app, appB]);
  recordWorkspaceUse(app, new Date(clock), {});
  await discover(2);
  const firstAt = new Date(clock).toISOString();
  recordWorkspaceUse(appB, new Date(clock + 5_000), { ANTIGRAVITY_CONVERSATION_ID: 'ag-shared' });
  const [firstA, firstB] = readBoth();
  expect(firstA?.agents?.map((a) => a.sessionId)).toEqual(['ag-shared']);
  expect(firstB?.agents?.map((a) => a.sessionId)).toEqual(['ag-shared']);

  writeUris([app]);
  clock += 20_000;
  await discover(1);
  const [afterA, afterB] = readBoth();
  expect(afterA?.agents?.map((a) => a.sessionId)).toEqual(['ag-shared']);
  expect(afterA?.endedAgents).toBeUndefined();
  expect(afterB?.agents).toBeUndefined();
  expect(afterB?.endedAgents).toEqual([
    expect.objectContaining({
      tool: 'antigravity',
      sessionId: 'ag-shared',
      cwd: realpathSync(appB),
      endedAt: firstAt,
    }),
  ]);
  expect(afterB?.endedAgents?.[0]).not.toHaveProperty('observedAt');

  writeUris([]);
  clock += 20_000;
  await discover(0);
  const [finalA, finalB] = readBoth();
  expect(finalA?.agents).toBeUndefined();
  expect(finalA?.endedAgents?.map((a) => a.sessionId)).toEqual(['ag-shared']);
  expect(finalB?.agents).toBeUndefined();
  expect(finalB?.endedAgents).toEqual([
    expect.objectContaining({
      tool: 'antigravity',
      sessionId: 'ag-shared',
      cwd: realpathSync(appB),
      endedAt: firstAt,
    }),
  ]);
});

test('a command recorded between discovery ticks does not mask a session exiting', async () => {
  clock = Date.now();
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const claude = join(sessions, `${process.pid}.json`);
  writeFileSync(claude, JSON.stringify({ pid: process.pid, sessionId: 'between-ticks', cwd: app, startedAt: clock }));
  const measurer = createStatusMeasurer({ updated: () => {}, now: () => clock });
  const discover = async (count: number) => {
    const before = readAgentSessionsCache()?.discoveredAt;
    const state = environment();
    measurer.schedule([state], []);
    await vi.waitFor(() => {
      const cache = readAgentSessionsCache();
      expect(cache?.discoveredAt).not.toBe(before);
      expect(cache?.sessions).toHaveLength(count);
    });
  };
  await discover(1);
  recordWorkspaceUse(app, new Date(clock + 5_000), { CLAUDE_CODE_SESSION_ID: 'between-ticks' });
  rmSync(claude);
  clock += 20_000;
  await discover(0);
  const state = environment();
  applyStatusMeasures([state], []);
  expect(state.agents).toBeUndefined();
  expect(state.endedAgents?.map((a) => a.sessionId)).toEqual(['between-ticks']);
});

test('a legacy ended-agents record without observedAt suppresses an unrunning command but yields when discovered elsewhere', () => {
  const now = Date.now();
  const endedAt = new Date(now - 20_000).toISOString();
  recordWorkspaceUse(app, new Date(now - 15_000), { CLAUDE_CODE_SESSION_ID: 'legacy-ended' });
  writeFileSync(
    join(workspaceDir(app), 'ended-agents.json'),
    JSON.stringify({
      sessions: [{ tool: 'claude-code', sessionId: 'legacy-ended', cwd: realpathSync(app), endedAt }],
    }),
  );
  const stopped = environment();
  applyStatusMeasures([stopped], []);
  expect(stopped.agents).toBeUndefined();
  expect(stopped.endedAgents?.map((a) => a.sessionId)).toEqual(['legacy-ended']);

  const otherDir = join(home, 'tools');
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(
    join(home, 'agent-sessions.json'),
    JSON.stringify({
      discoveredAt: new Date(now).toISOString(),
      sessions: [
        {
          tool: 'claude-code',
          sessionId: 'legacy-ended',
          cwd: realpathSync(otherDir),
          lastActiveAt: new Date(now - 2_000).toISOString(),
        },
      ],
    }),
  );
  const resumed = environment();
  applyStatusMeasures([resumed], []);
  expect(resumed.agents?.map((a) => a.sessionId)).toEqual(['legacy-ended']);
  expect(resumed.endedAgents).toBeUndefined();
});

test('a T3-owned recorded Codex command stays reconciled or suppressed past the 2-minute session cache TTL', () => {
  const now = Date.now();
  recordWorkspaceUse(app, new Date(now), { CODEX_THREAD_ID: 'codex-hosted' });
  writeFileSync(
    join(home, 'agent-sessions.json'),
    JSON.stringify({
      discoveredAt: new Date(now).toISOString(),
      sessions: [
        {
          tool: 't3-code',
          sessionId: 't3-main',
          cwd: realpathSync(app),
          title: 'Main T3',
          lastActiveAt: new Date(now - 5_000).toISOString(),
        },
      ],
      aliases: { 'codex:codex-hosted': 't3-code:t3-main' },
    }),
  );
  const fresh = environment();
  applyStatusMeasures([fresh], []);
  expect(fresh.agents).toEqual([
    {
      tool: 't3-code',
      sessionId: 't3-main',
      cwd: realpathSync(app),
      title: 'Main T3',
      lastActiveAt: new Date(now).toISOString(),
    },
  ]);

  recordWorkspaceUse(app, new Date(now - 121_000), { CODEX_THREAD_ID: 'codex-suppressed' });
  writeFileSync(
    join(home, 'agent-sessions.json'),
    JSON.stringify({
      discoveredAt: new Date(now - 121_000).toISOString(),
      sessions: [],
      aliases: { 'codex:codex-suppressed': '' },
    }),
  );
  const oneShot = environment();
  applyStatusMeasures([oneShot], []);
  expect(oneShot.agents).toBeUndefined();
});

test('check counts sort every check run and commit status state into passing, failing or pending', () => {
  const counts = (states: [string, number][], statuses: [string, number][] = []) =>
    checkCounts({
      contexts: {
        checkRunCountsByState: states.map(([state, count]) => ({ state, count })),
        statusContextCountsByState: statuses.map(([state, count]) => ({ state, count })),
      },
    });
  expect(
    counts(
      [
        ['SUCCESS', 7],
        ['SKIPPED', 3],
        ['FAILURE', 1],
        ['TIMED_OUT', 1],
        ['IN_PROGRESS', 2],
        ['QUEUED', 1],
      ],
      [
        ['ERROR', 1],
        ['PENDING', 1],
        ['EXPECTED', 1],
      ],
    ),
  ).toEqual({ passing: 10, failing: 3, pending: 5 });
  expect(checkCounts(null)).toBeNull();
});
