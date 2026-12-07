import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { machineSettingValue, settingDefinition } from '@stim-cli/core/state';
import { compareVersions } from '../../bin/route.mjs';
import { npmEnv, PUBLIC_NPM_REGISTRY } from '../engine-store/npm.ts';
import { badInMajor, majorOf, newestBad } from '../engine-store/select.ts';
import { FORMAT, readRecords, writeRecord } from '../engine-store/store.ts';
import type { StoreEngine } from '../daemon/engine-switch.ts';
import { getExecutor } from '../exec.ts';
import { parsePackument, type Packument } from '../offload/update-version.ts';

/** How often stimd checks for a newer engine on its own: `engine.updateCheckMinutes`, or its default while it is invalid. */
export function updateCheckMs(config: unknown): number {
  const { value, error } = machineSettingValue('engine.updateCheckMinutes', { config, env: {} });
  return Number(error ? settingDefinition('engine.updateCheckMinutes')?.default : value) * 60_000;
}
/** The shortest gap between checks that something asked for: Stim Desktop's launch, a newer phone, a crash hold. */
export const ASKED_MS: number = 60 * 60_000;
const NPM_TIMEOUT_MS = 60_000;
const SELECT_TIMEOUT_MS = 10 * 60_000;

/**
 * Whether stimd updates the engine by itself. `engine.autoUpdate` `on` always does; `auto` does for an engine Stim
 * Desktop installed (`install:desktop`) or one a service runs; `off` and an unset setting never do.
 */
export function autoUpdateOn(setting: unknown, installedBy: string | undefined, service: boolean): boolean {
  if (setting === 'on') return true;
  if (setting === 'auto') return installedBy === 'install:desktop' || service;
  return false;
}

/**
 * The version an automatic update moves `current` to: the channel's tip when it is in `current`'s major, otherwise the
 * newest release of that major on the channel (stable only on `latest`). `newerMajor` names a tip of a later major,
 * which only a person's `stim engine update` moves to.
 */
// @ref LLP 0012#engine-updates-are-opt-in -- automatic updates stay within the engine's major
export function autoUpdateTarget(
  packument: Packument,
  channel: 'latest' | 'next',
  current: string,
): { target: string | null; newerMajor: string | null } {
  const tip = packument['dist-tags'][channel];
  if (!tip) return { target: null, newerMajor: null };
  const newer = (version: string) => (compareVersions(version, current) ?? 0) > 0;
  if (majorOf(tip) === majorOf(current)) return { target: newer(tip) ? tip : null, newerMajor: null };
  const target =
    Object.keys(packument.versions)
      .filter(
        (version) =>
          majorOf(version) === majorOf(current) &&
          newer(version) &&
          (compareVersions(version, tip) ?? 1) < 0 &&
          (channel === 'next' || !version.includes('-')),
      )
      .toSorted((a, b) => compareVersions(b, a) ?? 0)[0] ?? null;
  return { target, newerMajor: newer(tip) ? tip : null };
}

/** Whether a check is due, `everyMs` after the last one recorded at `lastAt` (0 when none was). */
export const updateDue = (lastAt: number, now: number, everyMs: number): boolean => now - lastAt >= everyMs;

const checkFile = (root: string) => join(root, 'update-check.json');

/** The last successful automatic observation of this channel's tip. */
export function observedUpdate(
  root: string,
  channel: string | undefined,
): { version: string; observedAt: string; publicRegistry: boolean } | null {
  try {
    const value = JSON.parse(readFileSync(checkFile(root), 'utf8'));
    if (value?.format !== FORMAT || value.channel !== channel) return null;
    const version = value.version ?? value.newerMajor;
    const observedAt = value.observedAt ?? value.at;
    return typeof version === 'string' && typeof observedAt === 'string'
      ? { version, observedAt, publicRegistry: value.publicRegistry === true }
      : null;
  } catch {
    return null;
  }
}

/** When any stimd under the engine root last checked for an update, or 0. */
export function lastUpdateCheck(root: string): number {
  try {
    const value = JSON.parse(readFileSync(checkFile(root), 'utf8'));
    return value?.format === FORMAT && typeof value.at === 'string' ? Date.parse(value.at) || 0 : 0;
  } catch {
    return 0;
  }
}

/**
 * Looks up the newest version on the engine's channel within its major (`autoUpdateTarget`) and, when it is newer than
 * the engine and above every build marked bad in that major, has this build's `engine-select` install it as an unattended promotion,
 * which a person's pin refuses and which is staged while work runs. Records a later major it leaves for a person.
 * Returns one line for the log.
 */
export async function checkForUpdate(engine: StoreEngine, why: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { root, build } = engine;
  const { current, state } = readRecords(root);
  const channel = current?.channel;
  const previous = observedUpdate(root, channel);
  writeRecord(checkFile(root), {
    format: FORMAT,
    at: new Date().toISOString(),
    why,
    channel,
    ...previous,
  });
  if (!current || current.dir !== build) return 'the engine points at another build';
  if (current.pinned) return `the engine is pinned (${current.pinReason})`;
  const executor = getExecutor();
  const options = { timeoutMs: NPM_TIMEOUT_MS, env: npmEnv(env) };
  const registry = await executor.runFileAsync('npm', ['config', 'get', 'registry'], options).catch(() => undefined);
  const publicRegistry = registry?.trim().replace(/\/?$/, '/') === PUBLIC_NPM_REGISTRY;
  let packument: Packument;
  try {
    packument = parsePackument(
      await executor.runFileAsync(
        'npm',
        ['view', `stim@${current.channel}`, 'dist-tags', 'versions', '--json'],
        options,
      ),
    );
  } catch {
    throw new Error('Could not check for engine updates through npm');
  }
  const { target: view, newerMajor } = autoUpdateTarget(packument, current.channel, current.version);
  const version = packument['dist-tags'][current.channel];
  if (version && compareVersions(version, current.version) !== null) {
    const at = new Date().toISOString();
    writeRecord(checkFile(root), {
      format: FORMAT,
      at,
      why,
      channel,
      version,
      observedAt: at,
      publicRegistry,
    });
  }
  const held = newerMajor ? `; ${newerMajor} is a new major, which stim engine update moves to` : '';
  if (!view) return `${current.channel} has nothing newer than ${current.version} in its major${held}`;
  const bad = newestBad(badInMajor(state.bad, view));
  if (bad && (compareVersions(view, bad) ?? 1) <= 0) return `${view} is at or below ${bad}, which crash-looped`;
  const have = state.installed.find((each) => each.version === view);
  const source = have ? ['--source', join(root, have.dir)] : ['--release', view];
  const selected = await getExecutor().runFileAsync(
    process.execPath,
    [join(root, build, 'dist', 'engine-select.mjs'), ...source, '--set-by', 'auto-update'],
    { timeoutMs: SELECT_TIMEOUT_MS, env: { STIM_ENGINE_ROOT: root } },
  );
  return `${view}: ${selected.trim().split('\n').at(-1)}${held}`;
}
