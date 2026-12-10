import { i18n } from '@lingui/core';

import {
  testRunAge,
  testRunDuration,
  testRunErrorTail,
  testRunExitCodeLabel,
  testRunPlacement,
  testRunStatusLabel,
  testRunSubtitle,
  testRunTitle,
  testRunTone,
  workspaceTestSummary,
} from '@/lib/test-runs';
import type { TestRunEntry } from '@/protocol/types';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

const now = Date.parse('2026-12-10T12:00:30.000Z');

function makeRun(overrides: Partial<TestRunEntry> = {}): TestRunEntry {
  return {
    id: 'run-1',
    kind: 'rust',
    runner: 'nextest',
    command: 'cargo nextest run --workspace',
    status: 'running',
    placement: 'local',
    machine: null,
    startedAt: '2026-12-10T12:00:05.000Z',
    finishedAt: null,
    durationMs: null,
    exitCode: null,
    errorTail: null,
    ...overrides,
  };
}

describe('test run formatting helpers', () => {
  it('formats Rust, JS, fallback and deduplicated titles', () => {
    expect(testRunTitle(makeRun({ kind: 'rust', runner: 'nextest' }))).toBe('Rust \u00B7 nextest');
    expect(testRunTitle(makeRun({ kind: 'rust', runner: 'cargo' }))).toBe('Rust \u00B7 cargo');
    expect(testRunTitle(makeRun({ kind: 'js', runner: 'vitest' }))).toBe('JS \u00B7 vitest');
    expect(testRunTitle(makeRun({ kind: 'js', runner: 'jest' }))).toBe('JS \u00B7 jest');
    expect(testRunTitle(makeRun({ kind: 'swift', runner: null }))).toBe('Swift');
    expect(testRunTitle(makeRun({ kind: null, runner: 'node' }))).toBe('node');
    expect(testRunTitle(makeRun({ kind: null, runner: null }))).toBe('Tests');
  });

  it('formats local, remote machine (stripping port), and unknown placement subtitles', () => {
    expect(testRunPlacement(makeRun({ placement: 'local', machine: null }))).toBe('Local');
    expect(testRunPlacement(makeRun({ placement: 'remote', machine: 'build-mac:7869' }))).toBe('on build-mac');
    expect(testRunPlacement(makeRun({ placement: 'remote', machine: null }))).toBe('Remote');
    expect(testRunPlacement(makeRun({ placement: 'cloud', machine: null }))).toBe('Cloud');
    expect(
      testRunSubtitle(makeRun({ command: 'cargo test --lib', placement: 'remote', machine: 'mac-mini:7443' })),
    ).toBe('cargo test --lib \u00B7 on mac-mini');
  });

  it('handles known and unknown future statuses cleanly', () => {
    expect(testRunTone({ status: 'running' })).toBe('brand');
    expect(testRunTone({ status: 'passed' })).toBe('success');
    expect(testRunTone({ status: 'failed' })).toBe('error');
    expect(testRunTone({ status: 'cancelled' })).toBe('warning');
    expect(testRunTone({ status: 'queued' })).toBe('tertiary');

    expect(testRunStatusLabel({ status: 'running' })).toBe('Running');
    expect(testRunStatusLabel({ status: 'passed' })).toBe('Passed');
    expect(testRunStatusLabel({ status: 'failed' })).toBe('Failed');
    expect(testRunStatusLabel({ status: 'cancelled' })).toBe('Cancelled');
    expect(testRunStatusLabel({ status: 'queued' })).toBe('Queued');
    expect(testRunStatusLabel({ status: '' })).toBe('Unknown');
  });

  it('formats live elapsed, finished durations, ages, exit codes, and failure tails', () => {
    expect(testRunDuration(makeRun({ status: 'running', startedAt: '2026-12-10T12:00:05.000Z' }), now)).toBe('0:25');
    expect(testRunDuration(makeRun({ status: 'passed', durationMs: 420 }), now)).toBe('420ms');
    expect(testRunDuration(makeRun({ status: 'failed', durationMs: 4250 }), now)).toBe('4.3s');
    expect(testRunDuration(makeRun({ status: 'passed', durationMs: 18400 }), now)).toBe('18s');
    expect(testRunDuration(makeRun({ status: 'passed', durationMs: 125_000 }), now)).toBe('2m');

    expect(testRunAge(makeRun({ status: 'running' }), now)).toBeNull();
    expect(testRunAge(makeRun({ status: 'passed', finishedAt: '2026-12-10T12:00:10.000Z' }), now)).toBe('just now');
    expect(testRunAge(makeRun({ status: 'failed', finishedAt: '2026-12-10T11:55:30.000Z' }), now)).toBe('5m ago');

    expect(testRunExitCodeLabel({ exitCode: 0 })).toBeNull();
    expect(testRunExitCodeLabel({ exitCode: null })).toBeNull();
    expect(testRunExitCodeLabel({ exitCode: 101 })).toBe('exit 101');

    expect(testRunErrorTail({ status: 'failed', errorTail: '  panic at src/lib.rs:42\n' })).toBe(
      'panic at src/lib.rs:42',
    );
    expect(testRunErrorTail({ status: 'passed', errorTail: 'ignored' })).toBeNull();
    expect(testRunErrorTail({ status: 'failed', errorTail: '   ' })).toBeNull();
  });

  it('summarizes running tests first, then latest failed test, and clears on pass', () => {
    const runningRust = makeRun({
      id: 'r1',
      kind: 'rust',
      runner: 'nextest',
      status: 'running',
      placement: 'remote',
      machine: 'worker-mac:7869',
    });
    const runningJs = makeRun({ id: 'r2', kind: 'js', runner: 'vitest', status: 'running' });
    const failedCargo = makeRun({
      id: 'f1',
      kind: 'rust',
      runner: 'cargo',
      status: 'failed',
      exitCode: 101,
    });
    const passedCargo = makeRun({ id: 'p1', kind: 'rust', runner: 'cargo', status: 'passed', exitCode: 0 });

    expect(workspaceTestSummary({ tests: [failedCargo, runningRust, runningJs] })).toMatchObject({
      runningCount: 2,
      tone: 'brand',
      text: 'Rust \u00B7 nextest running +1',
      label: 'Rust \u00B7 nextest running on worker-mac +1',
    });
    expect(workspaceTestSummary({ tests: [failedCargo, passedCargo] })).toMatchObject({
      runningCount: 0,
      tone: 'error',
      text: 'Rust \u00B7 cargo failed',
      label: 'Rust \u00B7 cargo failed (exit 101)',
    });
    expect(workspaceTestSummary({ tests: [passedCargo, failedCargo] })).toBeNull();
    expect(workspaceTestSummary({ tests: undefined })).toBeNull();
  });
});
