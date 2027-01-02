import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import {
  formerSettingDefinition,
  isJsonObject,
  settingDefinition,
  settingsLogFile,
  settingValueError,
  type SettingDefinition,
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

const SHOWN_KINDS: ReadonlySet<string> = new Set(['boolean', 'number', 'choice', 'path', 'plugin-ref']);

const SHOWN_TEXT: ReadonlySet<string> = new Set([
  'remote.build',
  'ios.remote',
  'android.remote',
  'macos.remote',
  'linux.remote',
  'windows.remote',
  'linux.remoteBuild',
  'test.remote',
  'ios.lanHost',
  'remote.easBuildFallback',
  'android.module',
  'android.deviceProfile',
  'android.systemImage',
  'android.variant',
  'ios.configuration',
  'ios.deviceType',
  'ios.runtime',
  'ios.scheme',
  'ios.signingIdentitySha1',
  'linux.product',
  'macos.product',
  'windows.product',
  'worktree.defaultBranch',
  'remote.machines',
  'remote.buildPoolDisabled',
  'remote.devicePoolDisabled',
  'server.lanAddresses',
  'plugins',
  'maintenance.managedFolders',
  'cache.fingerprintInputs',
  'cache.fingerprintEnv',
  'cache.ignoreEnv',
  'worktree.exclude',
]);

interface MemberChanges {
  added: string[];
  removed: string[];
  changed: string[];
}

function memberChanges(
  before: unknown,
  after: unknown,
  prefix = '',
  into: MemberChanges = { added: [], removed: [], changed: [] },
): MemberChanges {
  const old = isJsonObject(before) ? before : {};
  const next = isJsonObject(after) ? after : {};
  for (const name of new Set([...Object.keys(old), ...Object.keys(next)])) {
    const path = `${prefix}${name}`;
    if (!Object.hasOwn(old, name)) into.added.push(path);
    else if (!Object.hasOwn(next, name)) into.removed.push(path);
    else if (isJsonObject(old[name]) && isJsonObject(next[name]))
      memberChanges(old[name], next[name], `${path}.`, into);
    else if (!isDeepStrictEqual(old[name], next[name])) into.changed.push(path);
  }
  return into;
}

function shown(setting: SettingDefinition, value: unknown): unknown {
  if (!SHOWN_KINDS.has(setting.type.kind) && !SHOWN_TEXT.has(setting.key)) return '[changed]';
  return settingValueError(setting, value) === null ? value : '[changed]';
}

function values(key: string, before: unknown, after: unknown): Record<string, unknown> {
  const setting = settingDefinition(key) ?? formerSettingDefinition(key);
  if (setting?.type.kind === 'object' && !setting.sensitive) return { members: memberChanges(before, after) };
  const show = (value: unknown) => (setting && !setting.sensitive ? shown(setting, value) : '[redacted]');
  return {
    ...(before === undefined ? {} : { old: show(before) }),
    ...(after === undefined ? {} : { new: show(after) }),
  };
}

/**
 * Appends one record to `settings.ndjson` when a layer's value of `key` changed. A sensitive key, or one the registry
 * does not define, records `[redacted]` in place of each value. An object setting records only the member paths
 * added, removed or changed, never a member's value. Other settings record their old and new values when the
 * registry types them as a boolean, number, choice, path or plugin reference, or the key names a host, a placement
 * or a build or device name, and `[changed]` otherwise, such as for a URL, a command line or an argument list.
 * Never throws.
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
      ...values(key, before, after),
      source: by,
      pid: process.pid,
    });
    log.close();
  } catch {}
}
