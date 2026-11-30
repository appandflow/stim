import { formatGcSummary, gcDetailLines } from '../commands/gc/summary.ts';
import type { LevelRun } from '../stimd/passes/level-run.ts';

test.each([0, 1024 * 1024])('plain GC reports keep a partial %i-byte measurement visible', (bytes) => {
  const action = {
    rung: null,
    kind: 'clear-outputs',
    target: '/project',
    outcome: 'done' as const,
    bytes,
    partial: true as const,
    reason: 'idle',
    detail: '',
  };
  const run: LevelRun = {
    pressure: { level: 'normal', disk: 'normal', memory: 'normal', reasons: [], memoryWarningSince: null },
    level: 'normal',
    actions: [action],
    blocked: [],
    discovered: [],
    outside: [],
    usage: [],
    cachePaths: [],
    sweptCachePaths: [],
  };
  const size = bytes ? '1M' : '0K';
  const lines = formatGcSummary(run, { act: true, chosen: false, detail: '/report' });
  expect(lines).toContain(`Removed at least ${size} in 1 action; kept 0; 0 failed.`);
  expect(lines).toContain(`  Workspace build outputs (1, at least ${size})`);
  expect(lines).toContain(`    at least ${size}  /project`);
  expect(gcDetailLines(run)[1]).toContain(`\tat least ${size}\t`);
});

test('a dry run lists the idle stage of the next daemon tick apart from what stim gc would take', () => {
  const run: LevelRun = {
    pressure: { level: 'normal', disk: 'normal', memory: 'normal', reasons: [], memoryWarningSince: null },
    level: 'normal',
    actions: [
      {
        rung: null,
        kind: 'idle-stage',
        target: '/project',
        outcome: 'kept',
        bytes: 1024 * 1024,
        reason: 'no activity for idle.minutes',
        detail: 'the next daemon tick stops it, not stim gc: no activity for 20 minutes (idle.minutes is 15)',
      },
    ],
    blocked: [],
    discovered: [],
    outside: [],
    usage: [],
    cachePaths: [],
    sweptCachePaths: [],
  };
  const lines = formatGcSummary(run, { act: false, chosen: false, detail: '/report' });
  expect(lines).toContainEqual(expect.stringMatching(/^Dry run: would take 0 actions, .* 1 kept\./));
  expect(lines).toContain('The next daemon tick, not stim gc, stops 1 idle workspace:');
  expect(lines).toContain('  1M  /project');
});
