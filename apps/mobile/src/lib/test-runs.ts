import { t } from '@lingui/core/macro';

import type { Tone } from '@/design/tone';
import { formatDuration } from '@/intl/format';
import { clockDuration, machineName } from '@/lib/format';
import type { EnvironmentState, TestRunEntry } from '@/protocol/types';

function trimmed(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim();
  return cleaned.length > 0 ? cleaned : null;
}

function capitalizeFirst(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatKind(kind: string | null | undefined): string | null {
  const cleaned = trimmed(kind);
  if (!cleaned) return null;
  switch (cleaned.toLowerCase()) {
    case 'rust':
      return t`Rust`;
    case 'js':
      return t`JS`;
    case 'ios':
      return 'iOS';
    case 'android':
      return t`Android`;
    case 'macos':
      return 'macOS';
    default:
      return capitalizeFirst(cleaned);
  }
}

export function testRunTitle(run: Pick<TestRunEntry, 'kind' | 'runner'>): string {
  const kind = formatKind(run.kind);
  const runner = trimmed(run.runner);
  if (kind && runner) {
    if (kind.toLowerCase() === runner.toLowerCase()) return kind;
    return `${kind} \u00B7 ${runner}`;
  }
  return kind ?? runner ?? t`Tests`;
}

export function testRunHost(run: Pick<TestRunEntry, 'machine'>): string | null {
  const raw = trimmed(run.machine);
  return raw ? machineName(raw) : null;
}

export function testRunPlacement(run: Pick<TestRunEntry, 'placement' | 'machine'>): string {
  if (run.placement === 'local') return t`Local`;
  const host = testRunHost(run);
  if (host) return t`on ${host}`;
  if (run.placement === 'remote') return t`Remote`;
  const raw = trimmed(run.placement);
  return raw ? capitalizeFirst(raw) : t`Remote`;
}

export function testRunSubtitle(run: Pick<TestRunEntry, 'command' | 'placement' | 'machine'>): string {
  return [trimmed(run.command), testRunPlacement(run)].filter(Boolean).join(' \u00B7 ');
}

export function testRunTone(
  run: Pick<TestRunEntry, 'status'>,
): Extract<Tone, 'brand' | 'success' | 'error' | 'warning' | 'tertiary'> {
  switch (run.status) {
    case 'running':
      return 'brand';
    case 'passed':
      return 'success';
    case 'failed':
      return 'error';
    case 'cancelled':
      return 'warning';
    default:
      return 'tertiary';
  }
}

export function testRunStatusLabel(run: Pick<TestRunEntry, 'status'>): string {
  switch (run.status) {
    case 'running':
      return t`Running`;
    case 'passed':
      return t`Passed`;
    case 'failed':
      return t`Failed`;
    case 'cancelled':
      return t`Cancelled`;
    default: {
      const raw = trimmed(run.status);
      return raw ? capitalizeFirst(raw) : t`Unknown`;
    }
  }
}

export function testRunExitCodeLabel(run: Pick<TestRunEntry, 'exitCode'>): string | null {
  if (run.exitCode === null || run.exitCode === 0) return null;
  const code = run.exitCode;
  return t`exit ${code}`;
}

export function testRunErrorTail(run: Pick<TestRunEntry, 'status' | 'errorTail'>): string | null {
  if (run.status !== 'failed') return null;
  return trimmed(run.errorTail);
}

export function testRunDuration(
  run: Pick<TestRunEntry, 'status' | 'startedAt' | 'finishedAt' | 'durationMs'>,
  now: number,
): string | null {
  if (run.status === 'running') {
    const started = Date.parse(run.startedAt);
    return Number.isFinite(started) ? clockDuration(Math.max(0, now - started)) : null;
  }
  let ms = run.durationMs;
  if (ms === null) {
    const started = Date.parse(run.startedAt);
    const finished = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
    if (Number.isFinite(started) && Number.isFinite(finished)) ms = finished - started;
  }
  if (ms === null) return null;
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return `${Math.round(clamped)}ms`;
  if (clamped < 10_000) return `${(clamped / 1000).toFixed(1)}s`;
  if (clamped < 60_000) return `${Math.round(clamped / 1000)}s`;
  return formatDuration(clamped, { seconds: true });
}

export function testRunAge(run: Pick<TestRunEntry, 'status' | 'startedAt' | 'finishedAt'>, now: number): string | null {
  if (run.status === 'running') return null;
  const at = Date.parse(run.finishedAt ?? run.startedAt);
  if (!Number.isFinite(at)) return null;
  const elapsed = Math.max(0, now - at);
  if (elapsed < 60_000) return t`just now`;
  const duration = formatDuration(elapsed);
  return t`${duration} ago`;
}

export interface WorkspaceTestSummary {
  run: TestRunEntry;
  runningCount: number;
  text: string;
  label: string;
  tone: Extract<Tone, 'brand' | 'error'>;
}

/** Compact test summary for workspace rows: latest active running test, else latest failed test. */
export function workspaceTestSummary(
  input: Pick<EnvironmentState, 'tests'> | readonly TestRunEntry[] | undefined,
): WorkspaceTestSummary | null {
  const runs = Array.isArray(input) ? input : input && 'tests' in input ? input.tests : undefined;
  if (!runs?.length) return null;
  const running = runs.filter((run) => run.status === 'running');
  const [first] = running;
  if (first) {
    const title = testRunTitle(first);
    const extra = running.length > 1 ? ` +${running.length - 1}` : '';
    const text = t`${title} running${extra}`;
    const host = first.placement === 'remote' ? testRunHost(first) : null;
    const label = host ? t`${title} running on ${host}${extra}` : text;
    return { run: first, runningCount: running.length, text, label, tone: 'brand' };
  }
  const [latest] = runs;
  if (latest?.status === 'failed') {
    const title = testRunTitle(latest);
    const text = t`${title} failed`;
    const exit = testRunExitCodeLabel(latest);
    const label = exit ? `${text} (${exit})` : text;
    return { run: latest, runningCount: 0, text, label, tone: 'error' };
  }
  return null;
}
