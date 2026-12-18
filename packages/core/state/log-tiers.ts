/** `long`: the log of what happened, sized to keep weeks. `short`: per-event debugging that rotates within hours or days. */
export type LogTier = 'long' | 'short';

type TierRule = LogTier | ((record: Readonly<Record<string, unknown>>) => LogTier);

// @ref LLP 0021#logs-keep-two-tiers -- an event not listed here stays in the long-term log
const SHORT_TERM_EVENTS = new Map<string, TierRule>([
  ['exec', 'short'],
  ['exec.start', 'short'],
  ['daemon_step', (record) => (record.step === 'rung' ? 'long' : 'short')],
  ['daemon_tick', 'short'],
  ['daemon_maintenance', 'short'],
  ['engine_pinned', 'short'],
  ['engine_drained', 'short'],
  ['noindex_rename', (record) => (record.level === 'debug' ? 'short' : 'long')],
  [
    'pressure_action',
    (record) =>
      !(typeof record.bytes === 'number' && record.bytes > 0) &&
      (record.outcome === 'would' ||
        (record.outcome === 'done' && record.kind === 'delete-build-outputs' && record.partial !== true))
        ? 'short'
        : 'long',
  ],
]);

/** The tier of a daemon or debug log record, by its `event`. */
export function logTier(record: Readonly<Record<string, unknown>>): LogTier {
  const rule = (typeof record.event === 'string' && SHORT_TERM_EVENTS.get(record.event)) || 'long';
  return typeof rule === 'function' ? rule(record) : rule;
}

/** The short-term file beside a long-term log, such as `daemon-recent.ndjson` beside `daemon.ndjson`. */
export function shortTermLogFile(file: string): string {
  return `${file.replace(/\.ndjson$/, '')}-recent.ndjson`;
}
