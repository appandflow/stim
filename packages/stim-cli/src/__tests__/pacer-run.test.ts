import type { DaemonPressure } from '@stim-cli/core/state';
import type { DiskPassInput, DiskPassResult, HomePasses } from '../daemon/passes.ts';
import { createDiskPacer } from '../daemon/pacer.ts';
import { runDiskPacer } from '../daemon/pacer-run.ts';
import { testContext } from './_context.ts';

const minute = 60_000;
const normal: DaemonPressure = {
  level: 'normal',
  disk: 'normal',
  memory: 'normal',
  reasons: [],
  memoryWarningSince: null,
};

function tick(freeMb = 2 * 1024): HomePasses {
  return {
    config: { version: 2, projects: {}, repos: {} },
    now: Date.now(),
    measured: {
      measurement: {
        disk: [
          { device: 1, volume: '/builds', freeMb },
          { device: 2, volume: '/other', freeMb: 100 * 1024 },
        ],
        memory: { level: 'normal', availableBytes: null, totalBytes: 0 },
        load1: 0,
        cores: 1,
        bootedSimulators: 0,
        runningEmulators: 0,
        interaction: null,
      },
      sims: [],
      simsError: null,
      devices: [],
    },
    workspaces: [],
    pressure: normal,
    actions: [],
    phases: { measureMs: 0, idleMs: 0, dormantMs: 0, ladderMs: 0 },
    operation: testContext({
      env: {
        ...process.env,
        STIM_HOME: '/nonexistent-stim-pacer-home',
        STIM_DISK_MIN_FREE_GB: '1',
        STIM_DISK_CRITICAL_FREE_GB: '0',
        STIM_DISK_HARD_FLOOR_GB: '0',
      },
    }),
    ladder: null,
  };
}

async function reportedVolumes(env: NodeJS.ProcessEnv) {
  const passes = tick();
  passes.operation = testContext({ env });
  passes.measured.measurement.disk = [
    { device: 1, volume: '/small', freeMb: 50000, totalMb: 256 * 1024 },
    { device: 2, volume: '/large', freeMb: 100000, totalMb: 800 * 1024 },
  ];
  const { status } = await runDiskPacer({
    pacer: createDiskPacer(),
    passes,
    intervalMs: minute,
    act: false,
    log: () => {},
  });
  return status;
}

test('the first tick reports scaled limits per volume without waiting for prediction', async () => {
  expect(await reportedVolumes({})).toMatchObject([
    { volume: '/small', highMb: 40 * 1024, criticalMb: 15 * 1024 },
    { volume: '/large', highMb: 80 * 1024, criticalMb: 24 * 1024 },
  ]);
});

test.each([
  { critical: '20', effective: 20 },
  { critical: '4', effective: 8 },
  { critical: '0', effective: 8 },
])('status applies explicit limits with critical $critical GB and an 8 GB floor', async ({ critical, effective }) => {
  const [volume] = await reportedVolumes({
    STIM_DISK_MIN_FREE_GB: '80',
    STIM_DISK_CRITICAL_FREE_GB: critical,
    STIM_DISK_HARD_FLOOR_GB: '8',
  });
  expect(volume).toMatchObject({ highMb: 80 * 1024, criticalMb: effective * 1024 });
});

test('zero limits are absent when the hard floor is also zero', async () => {
  const [volume] = await reportedVolumes({
    STIM_DISK_MIN_FREE_GB: '0',
    STIM_DISK_CRITICAL_FREE_GB: '0',
    STIM_DISK_HARD_FLOOR_GB: '0',
  });
  expect(volume).not.toHaveProperty('highMb');
  expect(volume).not.toHaveProperty('criticalMb');
});

function filling() {
  const pacer = createDiskPacer();
  pacer.observe(
    [
      { device: 1, freeMb: 8 * 1024, level: 'normal' },
      { device: 2, freeMb: 100 * 1024, level: 'normal' },
    ],
    Date.now() - 2 * minute,
  );
  pacer.observe(
    [
      { device: 1, freeMb: 5 * 1024, level: 'normal' },
      { device: 2, freeMb: 100 * 1024, level: 'normal' },
    ],
    Date.now() - minute,
  );
  return pacer;
}

test.each([5 * minute])(
  'normal measured pressure targets only the filling device using actual cadence %d',
  async (intervalMs) => {
    const pacer = filling();
    const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => ({
      actions: [],
      pressure: normal,
    }));
    const result = await runDiskPacer({ pacer, passes: tick(), intervalMs, act: true, diskPass, log: () => {} });
    expect(diskPass).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pressure: normal,
        requested: false,
        act: true,
        target: { device: 1, freeMb: 1024 + (3 * 1024 * intervalMs) / minute, observedAt: Date.now() },
      }),
    );
    expect(result.pressure).toEqual(normal);
    expect(result.intervalMs).toBe(intervalMs);
    expect(result.status.find(({ device }) => device === 2)).toMatchObject({ fillMbPerSecond: 0 });
  },
);

test('genuine critical ends prediction and schedules normal ranked admission immediately', async () => {
  const pacer = filling();
  pacer.recordPredictive(1, 2 * 1024, 4 * 1024, Date.now() - minute);
  const critical: DaemonPressure = { ...normal, level: 'critical', disk: 'critical' };
  const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => ({
    actions: [],
    pressure: critical,
  }));
  const result = await runDiskPacer({
    pacer,
    passes: tick(),
    intervalMs: 5 * minute,
    act: true,
    diskPass,
    log: () => {},
  });
  expect(diskPass).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ pressure: critical, intervalMs: 0 });
  expect(result.status.every(({ predictive }) => predictive === undefined)).toBe(true);
});

test('only first-free measurements train lead; completed byte estimates do not', async () => {
  const pacer = filling();
  const passes = tick();
  const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => ({
    actions: [
      { rung: 3, kind: 'empty-cache', target: '/cache', outcome: 'done', bytes: 100 * 1024 ** 3, detail: 'estimated' },
    ],
    pressure: normal,
  }));
  await runDiskPacer({ pacer, passes, intervalMs: minute, act: true, diskPass, log: () => {} });
  expect(pacer.status().find(({ device }) => device === 1)?.firstFreeMs).toBeNull();
  passes.firstFree = [{ device: 1, startedAt: Date.now() - 30_000, observedAt: Date.now() }];
  await runDiskPacer({ pacer, passes, intervalMs: minute, act: true, log: () => {} });
  expect(pacer.status().find(({ device }) => device === 1)?.firstFreeMs).toBe(30_000);
});

test('admitted predictive evidence persists only until its actual target clears', async () => {
  const pacer = filling();
  const admittedAt = Date.now() - 1000;
  const result: DiskPassResult = {
    actions: [],
    pressure: normal,
    predictive: { device: 1, targetFreeMb: 4 * 1024, admittedAt, freeMb: 2 * 1024, checkedAt: Date.now() },
  };
  const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => result);
  const run = () => runDiskPacer({ pacer, passes: tick(), intervalMs: minute, act: true, diskPass, log: () => {} });
  expect((await run()).status.find(({ device }) => device === 1)?.predictive).toMatchObject({
    since: admittedAt,
    targetFreeMb: 4 * 1024,
  });
  result.predictive = {
    ...result.predictive,
    device: 1,
    targetFreeMb: 4 * 1024,
    admittedAt,
    freeMb: 5 * 1024,
    checkedAt: Date.now(),
  };
  expect((await run()).status.find(({ device }) => device === 1)?.predictive).toBeUndefined();
});

test('an unavailable owner provides rates without an inline cleanup or stale admitted episode', async () => {
  const pacer = filling();
  pacer.recordPredictive(1, 2 * 1024, 4 * 1024, Date.now() - minute);
  const passes = tick();
  const result = await runDiskPacer({ pacer, passes, intervalMs: minute, act: true, log: () => {} });
  expect(passes.actions).toEqual([]);
  expect(result.status.find(({ device }) => device === 1)).toMatchObject({ fillMbPerSecond: (3 * 1024) / 60 });
  expect(result.status.every(({ predictive }) => predictive === undefined)).toBe(true);
});

test('a sleep during a predictive pass prevents learning its skewed firstFree or recording stale prediction', async () => {
  const pacer = filling();
  const admittedAt = Date.now();
  const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => {
    vi.advanceTimersByTime(3 * minute);
    pacer.noteWake(Date.now());
    return {
      actions: [],
      pressure: normal,
      firstFree: [{ device: 1, startedAt: admittedAt, observedAt: Date.now() }],
      predictive: { device: 1, targetFreeMb: 4 * 1024, admittedAt, freeMb: 2 * 1024, checkedAt: Date.now() },
    };
  });
  const result = await runDiskPacer({ pacer, passes: tick(), intervalMs: minute, act: true, diskPass, log: () => {} });
  expect(result.status.find(({ device }) => device === 1)).toMatchObject({ firstFreeMs: null });
  expect(result.status.find(({ device }) => device === 1)?.predictive).toBeUndefined();
});

test('a wake during the first volume pass skips remaining queued targets and clears predictive state', async () => {
  const pacer = createDiskPacer();
  const admittedAt = Date.now();
  pacer.observe(
    [
      { device: 1, freeMb: 8 * 1024, level: 'normal' },
      { device: 2, freeMb: 8 * 1024, level: 'normal' },
    ],
    admittedAt - 2 * minute,
  );
  pacer.observe(
    [
      { device: 1, freeMb: 5 * 1024, level: 'normal' },
      { device: 2, freeMb: 5 * 1024, level: 'normal' },
    ],
    admittedAt - minute,
  );
  const passes = tick();
  passes.measured.measurement.disk = [
    { device: 1, volume: '/builds', freeMb: 2 * 1024 },
    { device: 2, volume: '/other', freeMb: 2 * 1024 },
  ];
  const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => {
    vi.advanceTimersByTime(2 * minute);
    pacer.noteWake(admittedAt - 30_000);
    return {
      actions: [],
      pressure: normal,
      firstFree: [{ device: 1, startedAt: admittedAt, observedAt: admittedAt + 15_000 }],
      predictive: { device: 1, targetFreeMb: 4 * 1024, admittedAt, freeMb: 2 * 1024, checkedAt: Date.now() },
    };
  });
  const result = await runDiskPacer({ pacer, passes, intervalMs: minute, act: true, diskPass, log: () => {} });
  expect(diskPass).toHaveBeenCalledOnce();
  expect(result.status.find(({ device }) => device === 1)).toMatchObject({ firstFreeMs: null });
  expect(result.status.every(({ predictive }) => predictive === undefined)).toBe(true);
});

test('a wake during runHomePasses skips its pre-step measurement and firstFree timing', async () => {
  const pacer = createDiskPacer();
  const now = Date.now();
  pacer.observe([{ device: 1, freeMb: 8 * 1024, level: 'normal' }], now - minute);
  pacer.recordFirstFree(1, now - minute, now - minute + 12_000);
  const tickEpoch = pacer.epoch();

  pacer.noteWake(now - 4 * minute);
  const stalePasses = tick(5 * 1024);
  stalePasses.now = now;
  stalePasses.firstFree = [{ device: 1, startedAt: now - minute, observedAt: now - minute + 90_000 }];
  const diskPass = vi.fn<(input: DiskPassInput) => Promise<DiskPassResult>>(async () => ({
    actions: [],
    pressure: normal,
  }));

  const duringWake = await runDiskPacer({
    pacer,
    passes: stalePasses,
    intervalMs: 5 * minute,
    epoch: tickEpoch,
    act: true,
    diskPass,
    log: () => {},
  });
  expect(diskPass).not.toHaveBeenCalled();
  expect(duringWake.status.find(({ device }) => device === 1)).toMatchObject({
    firstFreeMs: 12_000,
    fillMbPerSecond: null,
  });
  expect(duringWake.status.find(({ device }) => device === 1)?.predictive).toBeUndefined();

  const nextPasses = tick(2 * 1024);
  nextPasses.now = now + minute;
  const afterWake = await runDiskPacer({
    pacer,
    passes: nextPasses,
    intervalMs: 5 * minute,
    epoch: pacer.epoch(),
    act: true,
    diskPass,
    log: () => {},
  });
  expect(diskPass).not.toHaveBeenCalled();
  expect(afterWake.status.find(({ device }) => device === 1)).toMatchObject({
    firstFreeMs: 12_000,
    fillMbPerSecond: null,
  });
});
