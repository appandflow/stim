import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import {
  formerSettingDefinition,
  isJsonObject,
  redactArgv,
  SECRET_ENV_NAME,
  settingDefinition,
  settingsLogFile,
  type SettingScope,
} from '@stim-cli/core/state';
import { createNdjsonWriter } from '../ndjson.ts';

const source = new AsyncLocalStorage<string>();

/**
 * Runs `write` so the setting changes it makes record `by` as their source. A change outside one, such as `stim plugin
 * add` or a build worker's optimizations, records `stim command`.
 */
export function withSettingSource<T>(by: string, write: () => T): T {
  return source.run(by, write);
}

function scrubbed(value: unknown): unknown {
  if (typeof value === 'string') return redactArgv([value])[0];
  if (Array.isArray(value))
    return value.every((each) => typeof each === 'string') ? redactArgv(value) : value.map(scrubbed);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, each]) => [name, SECRET_ENV_NAME.test(name) ? '[redacted]' : scrubbed(each)]),
  );
}

function shown(key: string, value: unknown): unknown {
  const setting = settingDefinition(key) ?? formerSettingDefinition(key);
  return setting && !setting.sensitive ? scrubbed(value) : '[redacted]';
}

/**
 * Appends one record to `settings.ndjson` when a layer's value of `key` changed. A sensitive key, or one the registry
 * does not define, records `[redacted]` in place of each value; other values lose what looks like a secret, as trace
 * argv does, and object members whose names look secret, such as a credential in `cache.options.env`. Never throws.
 */
// @ref LLP 0021#the-logs-name-who-switched-the-engine-or-changed-a-setting -- every layer write records its change
export function recordSettingChange({
  key,
  scope,
  target,
  before,
  after,
}: {
  key: string;
  scope: SettingScope;
  target: string;
  before: unknown;
  after: unknown;
}): void {
  if (isDeepStrictEqual(before, after)) return;
  const by = source.getStore() ?? 'stim command';
  const change = before === undefined ? 'set' : after === undefined ? 'unset' : 'changed';
  try {
    const log = createNdjsonWriter(settingsLogFile(), { maxBytes: LOG_ROTATE_BYTES });
    log.write({
      src: 'settings',
      level: 'info',
      event: 'setting_changed',
      msg: `${key} ${change} in the ${scope} layer by ${by}`,
      key,
      scope,
      target,
      ...(before === undefined ? {} : { old: shown(key, before) }),
      ...(after === undefined ? {} : { new: shown(key, after) }),
      source: by,
      pid: process.pid,
    });
    log.close();
  } catch {}
}
