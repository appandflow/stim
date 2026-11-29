import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  gcReportCacheFile,
  GC_REPORT_CACHE_VERSION,
  readGcReportCache,
  type DaemonPressure,
  type GcReportCache,
} from '@stim-cli/core/state';
import { writeCacheFile } from '../cache-file.ts';
import { runGc } from '../commands/gc.ts';
import { measureLevel, runMaintenanceAtLevel, type LevelRun } from '../stimd/passes/level-run.ts';

vi.mock('../stimd/passes/level-run.ts', () => ({
  measureLevel: vi.fn<typeof measureLevel>(),
  runMaintenanceAtLevel: vi.fn<typeof runMaintenanceAtLevel>(),
}));

const PRESSURE: DaemonPressure = {
  level: 'normal',
  disk: 'normal',
  memory: 'normal',
  reasons: [],
  memoryWarningSince: null,
};
const action = {
  rung: null,
  kind: 'clear-outputs',
  target: '/cached/project',
  outcome: 'would',
  bytes: 4096,
  reason: 'idle',
  detail: '',
} as const;

let home: string;
let out: string[];
let err: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-gc-dry-run-cache-'));
  vi.stubEnv('STIM_HOME', home);
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
  vi.spyOn(console, 'error').mockImplementation((line: string) => void err.push(line));
  vi.clearAllMocks();
  vi.mocked(measureLevel).mockResolvedValue(PRESSURE);
  vi.mocked(runMaintenanceAtLevel).mockResolvedValue({
    pressure: PRESSURE,
    level: 'normal',
    actions: [{ ...action, target: '/scanned/project' }],
    blocked: [],
    discovered: [],
    outside: [],
    usage: [],
    cachePaths: [],
    sweptCachePaths: [],
  } satisfies LevelRun);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

function cache(measuredAt: string): GcReportCache {
  const cached: GcReportCache = {
    version: GC_REPORT_CACHE_VERSION,
    measuredAt,
    parts: { plan: measuredAt, sections: measuredAt, inventory: measuredAt },
    report: {
      mode: 'dry-run',
      level: 'normal',
      pressure: PRESSURE,
      actionable: true,
      failures: null,
      actions: [action],
      blocked: [],
      discovered: [],
      outside: [],
      results: [],
      sections: {},
      inventory: null,
    },
    run: { usage: [], cachePaths: [], sweptCachePaths: [] },
  };
  writeCacheFile(gcReportCacheFile(), cached);
  return cached;
}

test('a dry run answers from the cached report with its times and scans nothing', async () => {
  const cached = cache(new Date().toISOString());

  await runGc({ dryRun: true, json: true });
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0] ?? '')).toMatchObject({
    actions: [{ target: '/cached/project' }],
    measured: { from: 'cache', at: cached.measuredAt, parts: cached.parts },
  });

  out = [];
  await runGc({ dryRun: true });
  expect(out[0]).toMatch(/^Cached report measured .* ago, at .*; stim gc --dry-run --refresh measures again\.$/);
  expect(out.some((line) => line.includes('/cached/project'))).toBe(true);
  expect(runMaintenanceAtLevel).not.toHaveBeenCalled();
});

test('a stale cached report still answers, names --refresh and scans nothing', async () => {
  cache(new Date(Date.now() - 2 * 60 * 60_000).toISOString());
  await runGc({ dryRun: true, json: true });
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ measured: { from: 'cache' } });
  expect(err.join('\n')).toMatch(/cached gc report is 2h old; .* stim gc --dry-run --refresh/);
  expect(runMaintenanceAtLevel).not.toHaveBeenCalled();
});

test.each([
  ['--refresh', { refresh: true }],
  ['no cached report', {}],
])('with %s, the dry run scans in this process and caches what it read', async (_case, options) => {
  if ('refresh' in options) cache(new Date(Date.now() - 60_000).toISOString());
  await runGc({ dryRun: true, json: true, ...options });
  expect(runMaintenanceAtLevel).toHaveBeenCalledWith(expect.objectContaining({ act: false, walkUnknown: false }));
  const printed = JSON.parse(out[0] ?? '');
  expect(printed).toMatchObject({ actions: [{ target: '/scanned/project' }], measured: { from: 'scan' } });
  expect(readGcReportCache()).toMatchObject({
    measuredAt: printed.measured.at,
    report: { actions: [{ target: '/scanned/project' }] },
  });
  out = [];
  await runGc({ dryRun: true, json: true });
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ measured: { from: 'cache', at: printed.measured.at } });
  expect(runMaintenanceAtLevel).toHaveBeenCalledOnce();
});

test('a cached report read at another pressure level is measured again at the level the machine measures now', async () => {
  cache(new Date().toISOString());
  vi.mocked(measureLevel).mockResolvedValue({ ...PRESSURE, level: 'high', disk: 'high' });
  await runGc({ dryRun: true, json: true });
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ measured: { from: 'scan' } });
  expect(err.join('\n')).toMatch(/measured at normal pressure and the machine measures high now/);
  expect(runMaintenanceAtLevel).toHaveBeenCalledOnce();
});

test.each([
  ['inside the project it runs from', (root: string) => join(root, 'build'), 'kept'],
  ['on the worktree holding it', (root: string) => dirname(dirname(root)), 'kept'],
  ['elsewhere', () => '/elsewhere/app/build', 'would'],
])('a cached row %s prints as a pass started there would show it', async (_case, target, outcome) => {
  const repo = join(home, 'repo');
  const root = join(repo, 'apps', 'mobile');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{}');
  writeFileSync(join(root, 'package.json'), '{}');
  const written = cache(new Date().toISOString());
  const row = { ...action, target: target(realpathSync(root)) };
  writeCacheFile(gcReportCacheFile(), { ...written, report: { ...written.report, actions: [row] } });
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  try {
    await runGc({ dryRun: true, json: true });
  } finally {
    cwd.mockRestore();
  }
  expect(JSON.parse(out[0] ?? '')).toMatchObject({
    actions: [{ target: row.target, outcome }],
    actionable: outcome === 'would',
    measured: { from: 'cache' },
  });
  expect(runMaintenanceAtLevel).not.toHaveBeenCalled();
});

test('a --refresh scan leaves a report another writer measured later', async () => {
  const later = cache(new Date(Date.now() + 60_000).toISOString());
  await runGc({ dryRun: true, json: true, refresh: true });
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ measured: { from: 'scan' } });
  expect(readGcReportCache()?.measuredAt).toBe(later.measuredAt);
});

test('--pressure scans in this process and leaves the cache as it is', async () => {
  const cached = cache(new Date().toISOString());
  await runGc({ dryRun: true, pressure: 'high' });
  expect(runMaintenanceAtLevel).toHaveBeenCalledOnce();
  expect(out.some((line) => line.includes('/scanned/project'))).toBe(true);
  expect(readGcReportCache()).toEqual(cached);
});

test('--refresh without --dry-run is refused, since an acting gc reads every candidate fresh', async () => {
  await runGc({ refresh: true, json: true });
  expect(JSON.parse(out[0] ?? '')).toMatchObject({ code: 'STIM_BAD_ARG' });
  expect(process.exitCode).toBe(1);
  expect(runMaintenanceAtLevel).not.toHaveBeenCalled();
});
