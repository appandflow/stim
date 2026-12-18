import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDailyFile, buildLedgerFile, readBuildDaily, readBuildLedger } from '@stim-cli/core/state';
import { errorRemedy, buildLedgerRecord, writeBuildLedger, type BuildLedgerRun } from '../engine/build-ledger.ts';
import { runCli } from '../cli/define-op.ts';
import statsOp from '../commands/stats.ts';

import { recordFinishedBuild, startBuildProgress } from '../engine/build-progress.ts';
import { setBuildBytes } from '../engine/build-bytes.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-build-ledger-'));
  vi.stubEnv('STIM_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function run(overrides: Partial<BuildLedgerRun> & { record?: Record<string, unknown> } = {}): BuildLedgerRun {
  const { record, ...rest } = overrides;
  return {
    id: 'run-1',
    now: T0 + 90_000,
    root: '/work/app',
    workspace: 'app--0123456789abcdef',
    branch: 'feat/x',
    version: '9.9.9',
    outcome: 'succeeded',
    extras: {},
    phases: { prepare: 1_000, compile: 80_000 },
    phase: 'launch',
    ...rest,
    record: {
      platform: 'ios',
      status: 'ok',
      configuration: 'Debug',
      fingerprint: 'fp',
      cacheKey: 'key',
      cacheHit: false,
      cacheSkipped: false,
      durationMs: 90_000,
      startedAt: new Date(T0).toISOString(),
      buildMachine: 'auto',
      ...record,
    },
  };
}

describe('buildLedgerRecord', () => {
  test('a cancelled run is a warning', () => {
    const record = buildLedgerRecord(
      run({ outcome: 'cancelled', record: { status: 'failed', errorCode: 'STIM_CANCELLED' } }),
    );
    expect(record.level).toBe('warn');
    expect(record.outcome).toBe('cancelled');
  });
});

describe('errorRemedy', () => {
  test('reads the remedy a thrown error carries', () => {
    expect(errorRemedy(Object.assign(new Error('x'), { remedy: 'Run stim doctor' }))).toBe('Run stim doctor');
    expect(errorRemedy(new Error('x'))).toBeUndefined();
    expect(errorRemedy('x')).toBeUndefined();
  });
});

describe('recordFinishedBuild', () => {
  test('writes the bytes measured for the same platform and root, once, only for a succeeded run', () => {
    const root = join(home, 'app');
    mkdirSync(root, { recursive: true });
    const finished = (status: 'ok' | 'failed', platform: 'ios' | 'android') =>
      recordFinishedBuild(root, {
        platform,
        status,
        startedAt: new Date(T0).toISOString(),
        durationMs: 1_000,
        configuration: 'Debug',
        cacheHit: false,
      });
    setBuildBytes(root, 'ios', 5_000);
    finished('ok', 'android');
    finished('ok', 'ios');
    finished('ok', 'ios');
    setBuildBytes(root, 'ios', 7_000);
    finished('failed', 'ios');
    const records = readBuildLedger();
    expect(records.map((record) => record.bytesWritten)).toEqual([undefined, 5_000, undefined, undefined]);
    expect(records.every((record) => typeof record.projectKey === 'string')).toBe(true);
  });

  test('writes one record with the run phases, the load at start and its first boot, and keeps ledger-only fields out of the workspace state', () => {
    const root = join(home, 'app');
    mkdirSync(root, { recursive: true });
    const attempt = tryAcquireClaim({ root: join(home, 'native-run.lock'), mode: 'exclusive', label: 'lock' });
    if (!attempt.acquired) throw new Error('claim not acquired');
    let now = T0;
    const loads = [3.2, 7.5, 9.9];
    const progress = startBuildProgress({
      root,
      platform: 'ios',
      slot: 'default',
      claim: attempt.acquired,
      now: () => now,
      load: () => loads.shift() ?? 0,
    });
    now += 2_000;
    progress.bootStarted();
    progress.step('compile');
    progress.place({ host: 'mini', phase: 'sync' });
    now += 3_000;
    progress.place({ host: 'mini', phase: 'build' });
    now += 40_000;
    progress.place(null);
    progress.bootStarted();
    progress.step('install');
    now += 1_000;
    recordFinishedBuild(
      root,
      {
        platform: 'ios',
        status: 'ok',
        startedAt: new Date(T0).toISOString(),
        durationMs: 46_000,
        configuration: 'Debug',
        cacheHit: false,
        offloadedTo: 'mini',
        ledger: { scheme: 'App' },
      },
      { now: () => now },
    );
    progress.clear();
    releaseClaim(attempt.acquired);

    expect(JSON.stringify(readWorkspaceState(root))).not.toContain('"scheme"');
    const [record] = readBuildLedger();
    expect(record).toMatchObject({
      platform: 'ios',
      scheme: 'App',
      placement: { where: 'offloaded', machine: 'mini' },
      offloadPhases: { sync: 3_000, build: 40_000 },
      phases: { prepare: 2_000, compile: 43_000, install: 1_000 },
      outcome: 'succeeded',
      loadPerCore: 3.2,
      boot: { startedAt: T0 + 2_000, loadPerCore: 7.5 },
    });
    expect(readFileSync(buildLedgerFile(), 'utf-8').split('\n').filter(Boolean)).toHaveLength(1);
  });
});

describe('the daily rollup', () => {
  const lateDayA = new Date(2026, 9, 21, 23, 30).getTime();
  const earlyDayB = new Date(2026, 9, 22, 0, 30).getTime();

  function line(id: string, now: number, record: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    return JSON.stringify({ ...buildLedgerRecord(run({ id, now, record })), ...extra });
  }

  function seedFullLedger(first: string): void {
    mkdirSync(join(home, 'builds'), { recursive: true });
    const rest = Array.from({ length: 499 }, (_, i) =>
      line(`run-${i + 1}`, earlyDayB, { cacheHit: 'local', durationMs: 10_000 }),
    );
    writeFileSync(buildLedgerFile(), `${[first, ...rest].join('\n')}\n`);
  }

  function recordBuild(id: string, now: number): void {
    const { id: _, root: __, workspace: ___, branch: ____, version: _____, ...rest } = run({ id, now });
    writeBuildLedger(join(home, 'app'), { ...rest, id });
  }

  test('a ledger at its cap folds exactly the evicted build into its local day, and a re-recorded id folds nothing', async () => {
    seedFullLedger(
      line('run-0', lateDayA, { durationMs: 100_000 }, { compilerCache: { kind: 'xcode', hits: 10, total: 12 } }),
    );

    recordBuild('run-new', earlyDayB);
    const once = readFileSync(buildDailyFile(), 'utf-8');
    recordBuild('run-new', earlyDayB);

    expect(readFileSync(buildDailyFile(), 'utf-8')).toBe(once);
    expect(readBuildLedger()).toHaveLength(500);
    expect(readBuildDaily()?.days).toEqual({
      '2026-10-21': {
        ios: expect.objectContaining({
          builds: 1,
          misses: 1,
          coldRuns: 1,
          coldRunMs: 100_000,
          local: 1,
          compilerCache: { xcode: { hits: 10, total: 12 } },
        }),
      },
    });

    const since = async (day: string) => {
      const out: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((text) => void out.push(String(text)));
      try {
        await runCli(statsOp, ['--since', day, '--json'], { version: '9.9.9' });
      } finally {
        log.mockRestore();
      }
      return JSON.parse(out.join(''));
    };
    const window = await since('2026-10-21');
    expect(window.days['2026-10-21'].ios.builds).toBe(1);
    expect(window.days['2026-10-22'].ios.builds).toBe(500);
    expect(window.platforms.ios).toMatchObject({
      builds: 501,
      hits: 499,
      misses: 2,
      timeSavedMs: 499 * (95_000 - 10_000),
    });
    const dayB = await since('2026-10-22');
    expect(Object.keys(dayB.days)).toEqual(['2026-10-22']);
    expect(dayB.platforms.ios).toMatchObject({ builds: 500, misses: 1 });
  });

  test('days past the retention year are dropped when the ledger next evicts', () => {
    const now = new Date(2026, 9, 22, 12).getTime();
    seedFullLedger(line('run-0', now));
    const old = { ios: { builds: 1 } };
    writeFileSync(buildDailyFile(), JSON.stringify({ version: 1, days: { '2025-10-21': old, '2025-10-22': old } }));

    recordBuild('run-new', now);

    expect(Object.keys(readBuildDaily()?.days ?? {})).toEqual(['2025-10-22', '2026-10-22']);
  });
});
