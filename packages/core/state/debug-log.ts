import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_ROTATE_BYTES, configDir, rotateLog } from '../index.ts';
import { loadConfig } from './config.ts';
import { coerceSettingText, settingDefinition, settingValueError } from './settings-registry.ts';
import { ambientEnv } from '../context.ts';
import { logTier, shortTermLogFile } from './log-tiers.ts';

export const DEBUG_ENV = 'STIM_DEBUG';

const ENABLED_RECHECK_MS = 5000;
const ROTATE_CHECK_BYTES = 256 * 1024;
const SECRET_KEY = /token|secret|ticket|password|passphrase|authorization|credential|cookie|apikey/i;
const MAX_DEPTH = 4;

export function debugLogDir(): string {
  return join(configDir(), 'logs', 'debug');
}

/** The `STIM_DEBUG` override (1/true on, 0/false off, anything else off), else the machine setting `debug.logs`. Never throws. */
export function debugLoggingEnabled(env: NodeJS.ProcessEnv = ambientEnv()): boolean {
  const definition = settingDefinition('debug.logs')!;
  const raw = env[DEBUG_ENV];
  if (raw !== undefined && raw !== '') {
    const value = coerceSettingText(definition, raw);
    return settingValueError(definition, value) === null && value === true;
  }
  try {
    return loadConfig()?.debug?.logs === true;
  } catch {
    return false;
  }
}

function scrub(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((each) => scrub(each, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, each] of Object.entries(value))
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : scrub(each, depth + 1);
    return out;
  }
  return typeof value === 'string' && value.length > 500 ? `${value.slice(0, 500)}...` : value;
}

export interface DebugLog {
  /** Whether debug logging is on right now; re-read every few seconds so a long-running process follows the setting. */
  enabled(): boolean;
  /**
   * Appends one record when enabled: to `$STIM_HOME/logs/debug/<component>.ndjson`, or to `<component>-recent.ndjson`
   * when its event is short-term ({@link logTier}). Never throws; keys that look like secrets are redacted.
   */
  log(event: string, fields?: Record<string, unknown>): void;
}

/**
 * Debug-level records for one component (`cli` or `server`). Off by default; `STIM_DEBUG=1` or `debug.logs` turns it
 * on. Callers pass names, durations and codes, never arguments, environment values, tokens or tickets; the free text
 * is a failed request's error message, an offloaded build's last output line and its worker's stderr lines.
 */
export function createDebugLog(
  component: 'cli' | 'server',
  {
    env,
    now = Date.now,
    base = () => ({}),
  }: { env?: NodeJS.ProcessEnv; now?: () => number; base?: () => Record<string, unknown> } = {},
): DebugLog {
  let checkedAt = Number.NEGATIVE_INFINITY;
  let on = false;
  const unchecked = new Map<string, number>();
  let checkedEnv: NodeJS.ProcessEnv | undefined;
  let checkedHome: string | undefined;
  const enabled = (): boolean => {
    const at = now();
    const activeEnv = env ?? ambientEnv();
    const home = configDir();
    if (activeEnv !== checkedEnv || home !== checkedHome || at - checkedAt >= ENABLED_RECHECK_MS) {
      checkedAt = at;
      checkedEnv = activeEnv;
      checkedHome = home;
      on = debugLoggingEnabled(activeEnv);
    }
    return on;
  };
  return {
    enabled,
    log(event, fields = {}) {
      if (!enabled()) return;
      try {
        const record = {
          ts: now(),
          level: 'debug',
          src: component,
          event,
          pid: process.pid,
          ...base(),
          ...(scrub(fields) as object),
        };
        const long = join(debugLogDir(), `${component}.ndjson`);
        const file = logTier(record) === 'short' ? shortTermLogFile(long) : long;
        const line = `${JSON.stringify(record)}\n`;
        mkdirSync(debugLogDir(), { recursive: true });
        const pending = unchecked.get(file) ?? ROTATE_CHECK_BYTES;
        if (pending >= ROTATE_CHECK_BYTES) rotateLog(file, LOG_ROTATE_BYTES);
        appendFileSync(file, line, { mode: 0o600 });
        unchecked.set(file, (pending >= ROTATE_CHECK_BYTES ? 0 : pending) + line.length);
      } catch {}
    },
  };
}
