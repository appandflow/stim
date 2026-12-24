import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as volumeBudget from '../stimd/passes/budget.ts';
import * as daemonClient from '../daemon/client.ts';
import * as worktree from '../workspace/worktree.ts';
import { createBuildHeadroom } from '../engine/build-headroom-run.ts';
import { takeBuildBytes } from '../engine/build-bytes.ts';
import { saveConfig } from '../workspace/config.ts';
import { testContext } from './_context.ts';
import { buildLedgerDir, buildLedgerFile, type BuildLedgerRecord } from '@stim-cli/core/state';
import { DEFAULT_BUILD_GB, estimateBuildBytes } from '../engine/build-headroom.ts';
import { FIXTURE_MARKER, installPlugin, useFixturePlugin } from './_plugin-fixture.ts';

const fixtureSource = { dir: '' };
vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(await actual()),
);
useFixturePlugin(fixtureSource);

const GB = 1024 ** 3;
const NOW = Date.parse('2026-11-11T12:00:00.000Z');
const DAY = 24 * 60 * 60_000;

function record(overrides: Partial<BuildLedgerRecord> & { gb?: number }): BuildLedgerRecord {
  const { gb, ...rest } = overrides;
  return {
    ts: NOW - DAY,
    src: 'builds',
    level: 'info',
    msg: '',
    event: 'build',
    id: `id-${Math.random()}`,
    startedAt: NOW - DAY,
    project: '/work/app',
    projectKey: '/repo/app',
    workspace: 'app',
    branch: null,
    platform: 'ios',
    configuration: 'Debug',
    placement: { where: 'local' },
    cache: { result: 'miss', key: null, fingerprint: null },
    durationMs: 1,
    phases: {},
    outcome: 'succeeded',
    stimVersion: '1',
    ...(gb === undefined ? {} : { bytesWritten: gb * GB }),
    ...rest,
  };
}

const ask = (records: BuildLedgerRecord[]) =>
  estimateBuildBytes({ records, projectKey: '/repo/app', platform: 'ios', type: 'expo', now: NOW });

describe('estimateBuildBytes', () => {
  it('takes the median of the project and platform builds, ignoring hits, failures, other platforms, other projects, old builds and non-positive records', () => {
    const estimate = ask([
      record({ gb: 3 }),
      record({ gb: 9 }),
      record({ gb: 4 }),
      record({ gb: 0 }),
      record({ gb: 40, cache: { result: 'hit', key: null, fingerprint: null } }),
      record({ gb: 40, outcome: 'failed' }),
      record({ gb: 40, platform: 'android' }),
      record({ gb: 40, projectKey: '/repo/other' }),
      record({ gb: 40, ts: NOW - 31 * DAY }),
    ]);
    expect(estimate).toEqual({ bytes: 4 * GB, source: 'history' });
  });

  it('uses only the ten newest records, so an old large one cannot pin the estimate', () => {
    const newest = Array.from({ length: 10 }, (_, index) => record({ gb: 2, ts: NOW - index * 1000 }));
    const estimate = ask([record({ gb: 50, ts: NOW - DAY }), ...newest]);
    expect(estimate).toEqual({ bytes: 2 * GB, source: 'history' });
  });

  it('uses the default of the project type when the project has no positive measured build', () => {
    expect(ask([record({}), record({ gb: 0 })])).toEqual({
      bytes: (DEFAULT_BUILD_GB.expo.ios ?? 0) * GB,
      source: 'default',
    });
  });
});

describe('the queued headroom budget of a local compile', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-headroom-'));
    vi.stubEnv('STIM_HOME', home);
    saveConfig({ version: 2, projects: {}, repos: {}, daemon: { mode: 'on' } });
    vi.spyOn(worktree, 'gitCommonDir').mockReturnValue(home);
    vi.spyOn(worktree, 'repoRoot').mockReturnValue(home);
  });
  afterEach(() => {
    takeBuildBytes(home, 'macos');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const space = (freeMb: number) => [{ volume: '/', freeMb, device: 7 }];
  const context = (root: string, signal = new AbortController().signal) =>
    testContext({ projectRoot: root, cwd: root, signal, env: { ...process.env, CI: undefined, STIM_DAEMON: 'on' } });

  test('initial reads and queued cleanup share 60 seconds, then a timed-out turn still warns once and records no baseline', async () => {
    const output = vi.fn<(stream: string, text: string) => void>();
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync')
      .mockImplementationOnce(async () => {
        vi.advanceTimersByTime(20_000);
        return space(100);
      })
      .mockResolvedValue(space(1300));
    let entered!: () => void;
    const requested = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const request = vi.spyOn(daemonClient, 'runGcThroughStimd').mockImplementation(async () => {
      entered();
      await held;
      return { headroom: true };
    });
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: { ...context(home), output } });
    let settled = false;
    const begin = build.begin().then(() => (settled = true));
    await requested;
    await vi.advanceTimersByTimeAsync(39_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await begin;
    expect(request.mock.calls[0]?.[2].aborted).toBe(true);
    expect(output).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith('stderr', expect.stringContaining('building anyway'));
    finish();
    await vi.runAllTimersAsync();
    await build.finish();
    expect(output).toHaveBeenCalledTimes(1);
    expect(takeBuildBytes(home, 'macos')).toBeUndefined();
    expect(volumeBudget.readVolumeSpaceAsync).toHaveBeenCalledTimes(2);
  });

  test('a timed-out turn refuses if the re-measure confirms a clear shortfall', async () => {
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValue(space(100));
    vi.spyOn(daemonClient, 'runGcThroughStimd').mockImplementation(() => new Promise(() => {}));
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: context(home) });
    const begin = build.begin().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await begin).toMatchObject({ code: 'STIM_BUILD_HEADROOM' });
  });

  test('a re-measure that never answers after a timed-out turn gives up without a warning', async () => {
    const output = vi.fn<(stream: string, text: string) => void>();
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync')
      .mockResolvedValueOnce(space(100))
      .mockImplementation(() => new Promise(() => {}));
    vi.spyOn(daemonClient, 'runGcThroughStimd').mockImplementation(() => new Promise(() => {}));
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: { ...context(home), output } });
    let settled = false;
    const begin = build.begin().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await begin;
    expect(output).not.toHaveBeenCalled();
  });

  test('an uninterruptible volume read cannot hold the build past the total budget', async () => {
    let finish!: (value: Awaited<ReturnType<typeof volumeBudget.readVolumeSpaceAsync>>) => void;
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const request = vi.spyOn(daemonClient, 'runGcThroughStimd');
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: context(home) });
    const begin = build.begin();
    await vi.advanceTimersByTimeAsync(60_000);
    await begin;
    finish(space(100));
    await vi.runAllTimersAsync();
    await build.finish();
    expect(request).not.toHaveBeenCalled();
    expect(takeBuildBytes(home, 'macos')).toBeUndefined();
  });

  test('a cleanup failure does not refuse the compile, while true user cancellation propagates', async () => {
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValueOnce(space(100)).mockResolvedValue(space(1300));
    const request = vi.spyOn(daemonClient, 'runGcThroughStimd').mockRejectedValue(new Error('daemon unavailable'));
    const output = vi.fn<(stream: string, text: string) => void>();
    await expect(
      createBuildHeadroom({ root: home, platform: 'macos', context: { ...context(home), output } }).begin(),
    ).resolves.toBeUndefined();
    expect(output).toHaveBeenCalledWith('stderr', expect.stringContaining('building anyway'));
    const user = new AbortController();
    const reason = new Error('user cancelled build');
    request.mockImplementation(async () => {
      user.abort(reason);
      return { headroom: true };
    });
    await expect(
      createBuildHeadroom({ root: home, platform: 'macos', context: context(home, user.signal) }).begin(),
    ).rejects.toBe(reason);
  });

  test('refuses with a remedy when the Stim home is short even if the checkout has room', async () => {
    const root = join(home, 'checkout');
    mkdirSync(root);
    mkdirSync(buildLedgerDir());
    writeFileSync(
      buildLedgerFile(),
      `${JSON.stringify(record({ gb: 10, projectKey: realpathSync(root), platform: 'macos', ts: Date.now() }))}\n`,
    );
    const output = vi.fn<(stream: string, text: string) => void>();
    const reclaim = vi.spyOn(daemonClient, 'runGcThroughStimd').mockResolvedValue({ headroom: true });
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockImplementation(async ([path]) =>
      path === home ? [{ volume: '/home', freeMb: 4096, device: 8 }] : space(60 * 1024),
    );
    await expect(
      createBuildHeadroom({
        root,
        outputPath: () => home,
        platform: 'macos',
        context: { ...context(root), output },
      }).begin(),
    ).rejects.toMatchObject({
      code: 'STIM_BUILD_HEADROOM',
      message: expect.stringContaining(
        '10 GB (the median of recent builds of this project) and only 4 GB is free on /home',
      ),
      remedy: expect.stringContaining('`stim gc --dry-run`'),
    });
    expect(reclaim.mock.calls[0]?.[0].headroom).toMatchObject({ device: 8, protectedRoot: root });
    expect(output).not.toHaveBeenCalled();
  });

  test.each([
    { freeMb: 1228.8, warns: true, usesHome: true },
    { freeMb: 30 * 1024, warns: false, usesHome: false },
  ])('the build starts at $freeMb MB after reclaim, with warning: $warns', async ({ freeMb, warns, usesHome }) => {
    const root = join(home, 'checkout');
    const measuredPath = usesHome ? home : root;
    const output = vi.fn<(stream: string, text: string) => void>();
    vi.spyOn(daemonClient, 'runGcThroughStimd').mockResolvedValue({ headroom: true });
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync')
      .mockResolvedValueOnce(space(100))
      .mockResolvedValueOnce(space(freeMb))
      .mockResolvedValueOnce(space(freeMb - 50));
    const build = createBuildHeadroom({
      root,
      outputPath: usesHome ? () => home : undefined,
      platform: 'macos',
      context: { ...context(root), output },
    });
    await build.begin();
    await build.finish();
    expect(vi.mocked(volumeBudget.readVolumeSpaceAsync).mock.calls.map(([paths]) => paths)).toEqual([
      [measuredPath],
      [measuredPath],
      [measuredPath],
    ]);
    expect(takeBuildBytes(root, 'macos')).toBe(50 * 1024 ** 2);
    const warning = expect.stringContaining('building anyway');
    expect(output.mock.calls).toEqual(warns ? [['stderr', warning]] : []);
  });

  test('a slow re-measure after a quick cleanup keeps the rest of the 60 seconds and still warns', async () => {
    const output = vi.fn<(stream: string, text: string) => void>();
    vi.spyOn(daemonClient, 'runGcThroughStimd').mockResolvedValue({ headroom: true });
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync')
      .mockResolvedValueOnce(space(100))
      .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(space(1300)), 6_000)));
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: { ...context(home), output } });
    const begin = build.begin();
    await vi.advanceTimersByTimeAsync(6_000);
    await begin;
    expect(output).toHaveBeenCalledWith('stderr', expect.stringContaining('building anyway'));
  });

  test('a cancellation while the warning prints stops the build', async () => {
    const user = new AbortController();
    const reason = new Error('user cancelled build');
    vi.spyOn(daemonClient, 'runGcThroughStimd').mockResolvedValue({ headroom: true });
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValue(space(1300));
    const output = () => user.abort(reason);
    await expect(
      createBuildHeadroom({
        root: home,
        platform: 'macos',
        context: { ...context(home, user.signal), output },
      }).begin(),
    ).rejects.toBe(reason);
  });

  test('a warning that fails to print does not stop the build', async () => {
    vi.spyOn(daemonClient, 'runGcThroughStimd').mockResolvedValue({ headroom: true });
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValue(space(1300));
    const output = () => {
      throw new Error('stderr closed');
    };
    await expect(
      createBuildHeadroom({ root: home, platform: 'macos', context: { ...context(home), output } }).begin(),
    ).resolves.toBeUndefined();
  });

  test('a baseline read after a first read that used the 60 seconds gets no extra time', async () => {
    let calls = 0;
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        vi.advanceTimersByTime(59_999);
        return space(10_000_000);
      }
      return new Promise(() => {});
    });
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: context(home) });
    let settled = false;
    const begin = build.begin().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1);
    await begin;
    expect(settled).toBe(true);
  });

  test('enough free space sends no headroom request and prints nothing', async () => {
    const output = vi.fn<(stream: string, text: string) => void>();
    const request = vi.spyOn(daemonClient, 'runGcThroughStimd');
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync')
      .mockResolvedValueOnce(space(10_000_000))
      .mockResolvedValueOnce(space(10_000_000))
      .mockResolvedValueOnce(space(9_999_000));
    const build = createBuildHeadroom({ root: home, platform: 'macos', context: { ...context(home), output } });
    await build.begin();
    await build.finish();
    expect(request).not.toHaveBeenCalled();
    expect(output).not.toHaveBeenCalled();
    expect(takeBuildBytes(home, 'macos')).toBe(1000 * 1024 ** 2);
  });

  test.each([
    { plugins: ['fixture'], gb: 17 },
    { plugins: [], gb: DEFAULT_BUILD_GB.native.ios },
  ])(
    'a project of a known plugin with no recorded build expects $gb GB with plugins $plugins',
    async ({ plugins, gb }) => {
      installPlugin(home, fixtureSource.dir, '@stim-cli/plugin-fixture');
      writeFileSync(join(home, 'config.json'), JSON.stringify({ version: 2, daemon: { mode: 'on' }, plugins }));
      const app = join(home, 'game');
      mkdirSync(app);
      writeFileSync(join(app, FIXTURE_MARKER), '');
      const output = vi.fn<(stream: string, text: string) => void>();
      vi.spyOn(daemonClient, 'runGcThroughStimd').mockResolvedValue({ headroom: true });
      vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValue(space((gb ?? 0) * 1024));
      await createBuildHeadroom({ root: app, platform: 'ios', context: { ...context(app), output } }).begin();
      expect(output).toHaveBeenCalledWith(
        'stderr',
        expect.stringContaining(`expected to write about ${gb} GB (a default for this project type)`),
      );
    },
  );
});
