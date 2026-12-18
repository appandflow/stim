import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  gcMarkFile,
  readGcMark,
  readGcReportCache,
  GC_MARK_VERSION,
  GC_REPORT_CACHE_VERSION,
  type Config,
  type GcMark,
  type GcReportCache,
} from '@stim-cli/core/state';
import * as stages from '../daemon/stages.ts';
import * as activity from '../workspace/discovered-activity.ts';
import { acquireDisk, CRITICAL, requestMark } from '../daemon/disk-owner.ts';
import * as discovery from '../workspace/discovery.ts';
import * as paths from '../commands/gc/paths.ts';
import * as fsUtil from '../fs-util.ts';
import { refreshGcReport, refreshKnownMarks, refreshKnownOutputMark } from '../daemon/mark-refresh.ts';
import { saveGcReportCache, sweepGcReport, type GcRunPayload } from '../commands/gc.ts';
import { answered, hungRead, pendingRead } from '../workspace/bounded-read.ts';
import { trackReportResource } from '../report-runtime.ts';
import { saveConfig } from '../workspace/config.ts';
import { testContext } from './_context.ts';

vi.mock('../commands/gc.ts', async (original) => ({
  ...(await original<typeof import('../commands/gc.ts')>()),
  sweepGcReport: vi.fn<typeof sweepGcReport>(),
}));

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn<typeof fs.lstat>(fs.lstat), stat: vi.fn<typeof fs.stat>(fs.stat) };
});

const minute = 60_000;
const day = 24 * 60 * minute;
let base: string;
let root: string;
let output: string;
let config: Config;
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(stat).mockImplementation(actual.stat);
  vi.mocked(lstat).mockImplementation(actual.lstat);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-mark-refresh-')));
  root = join(base, 'app');
  output = join(root, 'target');
  mkdirSync(output, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
  writeFileSync(join(root, 'Cargo.toml'), '[package]\nname="fixture"\nversion="0.1.0"\n');
  writeFileSync(join(output, '.rustc_info.json'), '{}');
  writeFileSync(join(output, 'artifact'), 'keep');
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  config = { projects: { [root]: {} }, repos: {}, idle: { dormantDays: 7 } };
  vi.spyOn(discovery, 'discoverCheckouts').mockRejectedValue(new Error('refresh must not run discovery'));
  vi.spyOn(stages, 'readCheckout').mockImplementation(async (path) => ({
    path,
    at: Date.now(),
    lastActivityAt: Date.now(),
    kept: null,
  }));
});
afterEach(async () => {
  await pendingRead();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});
function save(elapsed: number, activityAge: number | null, dirty = false): string {
  const now = Date.now();
  const mark: GcMark = {
    v: GC_MARK_VERSION,
    root,
    device: 1,
    markedAt: new Date(now - elapsed).toISOString(),
    lastActivityAt: activityAge === null ? null : new Date(now - activityAge).toISOString(),
    ...(dirty ? { dirtyAt: new Date(now - 1).toISOString() } : {}),
    candidates: [],
  };
  mkdirSync(dirname(gcMarkFile(root)), { recursive: true });
  const text = JSON.stringify(mark);
  writeFileSync(gcMarkFile(root), text);
  return text;
}
const refresh = (signal = new AbortController().signal) =>
  refreshKnownOutputMark(config, root, {}, { devices: [], simsFailed: false, operation: testContext({ signal }) });

test.each([{ age: 0, interval: 10 * minute, dirty: false }])(
  'refreshes only at the generation boundary: $age dirty=$dirty',
  async ({ age, interval, dirty }) => {
    const before = save(interval - 1, age, dirty);
    await refresh();
    expect(stages.readCheckout).not.toHaveBeenCalled();
    expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    await refresh();
    expect(stages.readCheckout).toHaveBeenCalledTimes(1);
    expect(readGcMark(root)?.candidates).toContainEqual(
      expect.objectContaining({ kind: 'cargo-target', path: output }),
    );
    expect(readFileSync(join(output, 'artifact'), 'utf8')).toBe('keep');
    expect(discovery.discoverCheckouts).not.toHaveBeenCalled();
  },
);

test('the whole-root budget aborts activity reads and awaits their cleanup without replacing the previous mark', async () => {
  const before = save(day, 0);
  let release = () => {};
  let signal: AbortSignal | undefined;
  vi.mocked(stages.readCheckout).mockImplementationOnce(
    (_path, _project, reading) =>
      new Promise((_resolve, reject) => {
        signal = reading.operation?.signal;
        release = () => reject(signal?.reason);
      }),
  );
  let settled = false;
  const work = refresh().finally(() => {
    settled = true;
  });
  const result = work.catch((error: unknown) => error);
  await vi.waitFor(() => expect(signal).toBeDefined());
  await vi.advanceTimersByTimeAsync(3000);
  expect(signal?.aborted).toBe(true);
  expect(settled).toBe(false);
  expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
  release();
  expect(await result).toMatchObject({ message: 'mark read deadline' });
  expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
});

test('cancelling a pending layout read keeps the complete old generation after the native read settles', async () => {
  const before = save(day, 0);
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let release: () => void = () => {};
  let blocked = false;
  vi.mocked(stat).mockImplementation((path, ...options) => {
    if (String(path) !== output) return actual.stat(path, ...options);
    blocked = true;
    return new Promise((resolve, reject) => {
      release = () => {
        actual.stat(path, ...options).then(resolve, reject);
      };
    });
  });
  const stop = new AbortController();
  const work = refresh(stop.signal).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(blocked).toBe(true));
    stop.abort(new Error('higher pressure'));
    expect(await work).toMatchObject({ message: 'higher pressure' });
    expect(hungRead()).toBe(output);
    expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
  } finally {
    release();
    await pendingRead();
  }
  expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
});

test('a dirty event during the root reading survives the complete replacement generation', async () => {
  save(day, 0);
  let release = () => {};
  let started = false;
  vi.mocked(stages.readCheckout).mockImplementationOnce((path) => {
    const at = Date.now();
    started = true;
    return new Promise((resolve) => {
      release = () => resolve({ path, at, lastActivityAt: at, kept: null });
    });
  });
  const work = refresh();
  await vi.waitFor(() => expect(started).toBe(true));
  await vi.advanceTimersByTimeAsync(1);
  const dirtyAt = new Date().toISOString();
  writeFileSync(gcMarkFile(root), JSON.stringify({ ...readGcMark(root), dirtyAt }));
  release();
  await work;
  expect(readGcMark(root)).toMatchObject({ dirtyAt, candidates: [expect.objectContaining({ path: output })] });
  expect(readFileSync(join(output, 'artifact'), 'utf8')).toBe('keep');
});

test.each([false, true])(
  'an output refresh preserves independent dependency evidence and provenance: holder=%s',
  async (holder) => {
    save(day, 0);
    const dependencyAt = new Date(Date.now() - 2 * day).toISOString();
    const dirtyAt = new Date(Date.now() - minute).toISOString();
    const dependencies = { markedAt: dependencyAt, role: 'source' as const, keys: [root], candidates: [] };
    const cargoVia = [join(root, 'apps', 'mobile')];
    const previous = { ...readGcMark(root), device: statSync(root).dev, dependencies, dirtyAt, cargoVia };
    writeFileSync(gcMarkFile(root), JSON.stringify(previous));
    await refreshKnownOutputMark(
      config,
      root,
      {},
      { devices: [], simsFailed: false, operation: testContext() },
      holder
        ? {
            holder: {
              root,
              device: statSync(root).dev,
              markedAt: readGcMark(root)?.markedAt ?? '',
              roots: [root],
              via: cargoVia,
            },
          }
        : {},
    );
    expect(readGcMark(root)).toMatchObject({ dependencies, dirtyAt, cargoVia, markedAt: new Date().toISOString() });
    expect(readGcMark(root)?.candidates).toContainEqual(expect.objectContaining({ path: output }));
  },
);

test.each(['generation', 'device'] as const)('changed holder %s keeps its previous generation', async (change) => {
  const before = save(day, 0);
  await refreshKnownOutputMark(
    config,
    root,
    {},
    { devices: [], simsFailed: false, operation: testContext() },
    {
      holder: {
        root,
        markedAt: change === 'generation' ? new Date().toISOString() : (readGcMark(root)?.markedAt ?? ''),
        device: statSync(root).dev + (change === 'device' ? 1 : 0),
        roots: [root],
        via: [],
      },
    },
  );
  expect(stages.readCheckout).not.toHaveBeenCalled();
  expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
});

test('later due roots refresh across successive batches when the first root repeatedly exhausts its budget, and each batch lets the gc report refresh', async () => {
  save(day, 0);
  const later = join(base, 'later');
  mkdirSync(later);
  config.projects[later] = {};
  saveConfig(config);
  let attempts = 0;
  let completed = 0;
  vi.mocked(stages.readCheckout).mockImplementation((path, _project, reading) => {
    if (path === root) {
      attempts++;
      return new Promise((_resolve, reject) =>
        reading.operation?.signal.addEventListener('abort', () => reject(reading.operation?.signal.reason), {
          once: true,
        }),
      );
    }
    completed++;
    return Promise.resolve({ path, at: Date.now(), lastActivityAt: Date.now(), kept: null });
  });
  const batch = () =>
    refreshKnownMarks(
      { config, known: [], holders: [], at: Date.now(), intervalMs: minute, devices: [], simsFailed: false },
      testContext(),
    );
  const first = batch();
  await vi.waitFor(() => expect(attempts).toBe(1));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await first).toBe(true);
  expect(completed).toBe(0);
  for (const attempt of [2, 3]) {
    await vi.advanceTimersByTimeAsync(10 * minute);
    const next = batch();
    try {
      await vi.waitFor(() => expect(attempts).toBe(attempt));
      expect(completed).toBe(attempt - 1);
      expect(readGcMark(later)?.markedAt).toBeDefined();
    } finally {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await next).toBe(true);
    }
  }
  expect(hungRead()).toBeNull();
});

test('an absent checkout is retried at the normal mark cadence and is marked when it returns', async () => {
  const moved = join(base, 'moved');
  const other = join(base, 'other');
  renameSync(root, moved);
  mkdirSync(other);
  config.projects[other] = {};
  saveConfig(config);
  const realpath = vi.spyOn(paths, 'realpathAsync');
  const log = vi.fn<NonNullable<stages.DeviceReading['log']>>();
  const batch = () =>
    refreshKnownMarks(
      { config, known: [], holders: [], at: Date.now(), intervalMs: minute, devices: [], simsFailed: false },
      testContext(),
      log,
    );

  await batch();
  expect(readGcMark(root)).toBeNull();
  expect(readGcMark(other)?.markedAt).toBe(new Date().toISOString());
  expect(log).toHaveBeenCalledWith('debug', 'gc_mark_refresh_failed', expect.stringContaining('ENOENT'), { root });

  await vi.advanceTimersByTimeAsync(minute);
  await batch();
  expect(realpath.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
  expect(log).toHaveBeenCalledTimes(1);

  renameSync(moved, root);
  await vi.advanceTimersByTimeAsync(9 * minute);
  await batch();
  expect(readGcMark(root)?.candidates).toContainEqual(expect.objectContaining({ kind: 'cargo-target', path: output }));
  expect(log).toHaveBeenCalledTimes(1);
});

test.each([
  { mounted: true, dropped: true },
  { mounted: false, dropped: false },
])(
  'the mark of a checkout gone from its volume is dropped once and not retried; mounted=$mounted',
  async ({ mounted, dropped }) => {
    save(day, 0);
    saveConfig({ ...config, projects: {} });
    rmSync(root, { recursive: true });
    vi.spyOn(fsUtil, 'isOnMountedVolume').mockReturnValue(mounted);
    const log = vi.fn<NonNullable<stages.DeviceReading['log']>>();
    const batch = () =>
      refreshKnownMarks(
        { config, known: [root], holders: [], at: Date.now(), intervalMs: minute, devices: [], simsFailed: false },
        testContext(),
        log,
      );

    await batch();
    await vi.advanceTimersByTimeAsync(11 * minute);
    await batch();

    expect(existsSync(gcMarkFile(root))).toBe(!dropped);
    expect(log.mock.calls.map(([level, event]) => `${level} ${event}`)).toEqual(
      dropped ? ['info gc_mark_dropped'] : ['debug gc_mark_refresh_failed', 'debug gc_mark_refresh_failed'],
    );
  },
);

test('a pending discovered .git probe releases the mark turn to critical pressure without publishing', async () => {
  const before = save(day, 0);
  vi.mocked(stages.readCheckout).mockImplementation(async (path, _project, reading) => {
    await activity.discoveredEvidence(path, {
      now: Date.now(),
      idleMs: 2 * minute,
      operation: reading.operation,
      reads: { processes: async () => null, sessions: async () => [] },
    });
    return { path, at: Date.now(), lastActivityAt: Date.now(), kept: null };
  });
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let pending = false;
  let finish = () => {};
  const gitPath = join(root, '.git');
  vi.mocked(lstat).mockImplementation((...args) => {
    if (String(args[0]) !== gitPath) return actual.lstat(...args);
    pending = true;
    return new Promise((_resolve, reject) => {
      finish = () => reject(new Error('released pending metadata'));
    });
  });
  const asked = requestMark((signal) =>
    refreshKnownOutputMark(
      config,
      root,
      {},
      {
        devices: [],
        simsFailed: false,
        operation: testContext(),
      },
      { signal },
    ),
  );
  const result = asked.result.catch((error: unknown) => error);
  let pressure: ReturnType<typeof acquireDisk> | undefined;
  try {
    await vi.waitFor(() => expect(pending).toBe(true));
    let granted = false;
    pressure = acquireDisk(CRITICAL).then((turn) => {
      granted = true;
      return turn;
    });
    await vi.waitFor(() => expect(granted).toBe(true));
    expect(await result).toMatchObject({ message: 'mark refresh interrupted by pressure' });
    expect(hungRead()).toBe(gitPath);
    expect(readFileSync(gcMarkFile(root), 'utf8')).toBe(before);
  } finally {
    asked.leave();
    finish();
    await pendingRead();
    await result;
    (await pressure)?.release();
  }
});

const PAYLOAD: GcRunPayload = {
  mode: 'dry-run',
  level: 'normal',
  pressure: { level: 'normal', disk: 'normal', memory: 'normal', reasons: [], memoryWarningSince: null },
  actionable: false,
  failures: null,
  actions: [],
  blocked: [],
  discovered: [],
  outside: [],
  results: [],
};

function report(measuredAt: string): GcReportCache {
  const parts = { plan: measuredAt, sections: measuredAt, inventory: measuredAt };
  return {
    version: GC_REPORT_CACHE_VERSION,
    measuredAt,
    parts,
    report: { level: 'normal' },
    run: {},
  };
}

test('stimd sweeps no gc report while a timed-out read of its isolate is still pending', async () => {
  let settle = () => {};
  const read = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const stuck = answered('/stalled-mount', () => read, 3_000, new AbortController().signal).then(
    () => 'answered',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await stuck).toBe('timed out');
  expect(hungRead()).not.toBeNull();
  await refreshGcReport(testContext());
  expect(sweepGcReport).not.toHaveBeenCalled();
  settle();
  await pendingRead();
});

test.each([
  ['no cached report', null, null, 1],
  ['a report under 15 minutes old', 5 * minute, 1, 0],
  ['a 20 minute old report with a mark written after it', 20 * minute, 1, 1],
  ['a 20 minute old report and no newer mark', 20 * minute, 30 * minute, 0],
  ['a report over an hour old', 61 * minute, 2 * 60 * minute, 1],
  ['a recent report a dry run read at high pressure', 5 * minute, 30 * minute, 1, 'high'],
])(
  'after a mark refresh, stimd sweeps the gc report with %s',
  async (_case, age, markAge, sweeps, level = 'normal') => {
    if (age !== null) saveGcReportCache({ ...report(new Date(Date.now() - age).toISOString()), report: { level } });
    if (markAge !== null) save(markAge, null);
    const fresh = report(new Date().toISOString());
    vi.mocked(sweepGcReport).mockResolvedValue({ cache: fresh, payload: PAYLOAD });
    await refreshGcReport(testContext());
    expect(vi.mocked(sweepGcReport).mock.calls).toHaveLength(sweeps);
    expect(readGcReportCache()?.measuredAt === fresh.measuredAt).toBe(sweeps === 1);
  },
);

test('a gc report sweep that is aborted writes nothing, one that fails waits before stimd sweeps again, and one past its budget fails', async () => {
  const controller = new AbortController();
  vi.mocked(sweepGcReport).mockImplementation(async () => {
    controller.abort(new Error('stimd is stopping'));
    return { cache: report(new Date().toISOString()), payload: PAYLOAD };
  });
  await expect(refreshGcReport(testContext({ signal: controller.signal }))).rejects.toThrow('stimd is stopping');
  expect(readGcReportCache()).toBeNull();

  vi.mocked(sweepGcReport).mockRejectedValue(new Error('simctl did not answer'));
  const log = vi.fn<(level: string, event: string, message: string) => void>();
  await refreshGcReport(testContext(), log);
  expect(log).toHaveBeenCalledWith('warn', 'gc_report_refresh_failed', 'simctl did not answer');
  vi.mocked(sweepGcReport).mockClear();
  await refreshGcReport(testContext());
  expect(sweepGcReport).not.toHaveBeenCalled();
  vi.advanceTimersByTime(16 * minute);
  vi.mocked(sweepGcReport).mockImplementation(() => new Promise(() => {}));
  log.mockClear();
  const hung = refreshGcReport(testContext(), log);
  await vi.advanceTimersByTimeAsync(15 * minute);
  await hung;
  expect(sweepGcReport).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith('warn', 'gc_report_refresh_failed', 'The report exceeded its 900 second budget.');
  expect(readGcReportCache()).toBeNull();
});

test('a child cleanup failure of an aborted gc report sweep reaches stimd instead of being dropped', async () => {
  vi.advanceTimersByTime(day);
  const controller = new AbortController();
  let started = () => {};
  const sweeping = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.mocked(sweepGcReport).mockImplementation(({ operation }) => {
    trackReportResource(operation, new Promise<void>(() => {}), () =>
      Promise.reject(Object.assign(new Error('a child of the sweep is still running'), { reportCleanup: true })),
    );
    started();
    return new Promise(() => {});
  });
  const swept = refreshGcReport(testContext({ signal: controller.signal })).then(
    () => null,
    (error: unknown) => error,
  );
  await sweeping;
  controller.abort(new Error('stimd is stopping'));
  await vi.advanceTimersByTimeAsync(35_000);
  expect(await swept).toMatchObject({ message: 'a child of the sweep is still running', reportCleanup: true });
});
