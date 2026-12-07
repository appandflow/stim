import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getConfigDir, loadConfig, upsertProject, withConfigLockAsync } from './workspace/config.ts';
import { mainCheckoutCounterpart, repoRoot } from './workspace/worktree.ts';
import { readCommittedSettings } from './workspace/settings.ts';
import { repositoryDoctorRuns } from './workspace/repository-doctor-runs.ts';
import { pinnedToCheckout } from '../bin/route.mjs';
import { PUBLIC_NPM_REGISTRY } from './engine-store/npm.ts';
import { engineRoot, readRecords, type Current } from './engine-store/store.ts';
import { loadServerCli } from './server-cli.ts';
import { projectRegistry } from './integrations/projects.ts';
import type { DoctorPlatform } from './diagnostics/doctor.ts';
import { compareStimVersions } from './diagnostics/stim-installations.ts';
import { observedUpdate } from './stimd/auto-update.ts';
import { legacyDaemonHolder } from './daemon/legacy-daemon.ts';
import {
  readSettingsContext,
  settingEntry,
  unknownEntries,
  type SettingsContext,
} from './workspace/settings-payload.ts';
import {
  isJsonObject,
  parseUnit,
  RETIRED_SETTING_KEYS,
  settingDefinition,
  settingValueAt,
  UPGRADE_GUIDE_URL,
  type DoctorRunRecord,
  type ProjectRecord,
} from '@stim-cli/core/state';

const DAY_MS = 24 * 60 * 60 * 1000;
const DOCTOR_STALE_MS = 7 * DAY_MS;
const UPDATE_CHECK_INTERVAL_MS = DAY_MS;
const UPDATE_CHECK_TIMEOUT_MS = 2000;

/** Records CLI history best-effort; storage failures do not fail the CLI report. */
export function recordDoctorRun(
  projectRoot: string,
  platform: DoctorPlatform | undefined,
  version: string,
  now: Date = new Date(),
  platforms?: readonly DoctorPlatform[],
): void {
  const run: DoctorRunRecord = { at: now.toISOString(), version };
  try {
    const targets = platforms ?? projectRegistry.selectDoctor(projectRoot, platform).platforms;
    if (targets.length === 0) return;
    writeDoctorRun(projectRoot, targets, run);
  } catch {}
}

/** Records a completed check, rejecting unavailable state and honoring cancellation while waiting for its lock. */
export async function recordDoctorCheck(
  projectRoot: string,
  platform: DoctorPlatform | undefined,
  version: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const targets = projectRegistry.selectDoctor(projectRoot, platform).platforms;
  if (targets.length === 0) return;
  await withConfigLockAsync(() => {
    writeDoctorRun(projectRoot, targets, { at: new Date().toISOString(), version });
  }, signal);
}

function writeDoctorRun(projectRoot: string, targets: readonly DoctorPlatform[], run: DoctorRunRecord): void {
  upsertProject(projectRoot, (existing) => {
    const doctorRuns = { ...existing.doctorRuns };
    for (const target of targets) doctorRuns[target] = run;
    return { doctorRuns };
  });
}

export function doctorDueReason(record: DoctorRunRecord | undefined, running: string, now: Date): string | null {
  const at = record ? Date.parse(record.at) : NaN;
  if (!record || Number.isNaN(at)) return 'never run';
  if (record.version !== running) return `last run with stim ${record.version}`;
  const age = now.getTime() - at;
  if (age > DOCTOR_STALE_MS) return `last run ${Math.floor(age / DAY_MS)} days ago`;
  return null;
}

type UpdateChannel = Current['channel'];

export function updateCacheFile(channel: UpdateChannel = 'latest'): string {
  return join(getConfigDir(), channel === 'latest' ? 'update-check.json' : 'update-check-next.json');
}

type UpdateObservation = { version: string; observedAt: string };

function readUpdateCache(channel: UpdateChannel): { checkedAt: string; observation: UpdateObservation | null } | null {
  try {
    const parsed = JSON.parse(readFileSync(updateCacheFile(channel), 'utf-8'));
    if (typeof parsed?.checkedAt !== 'string') return null;
    const version = parsed[channel];
    const observedAt = parsed.observedAt ?? parsed.checkedAt;
    const observation = typeof version === 'string' && typeof observedAt === 'string' ? { version, observedAt } : null;
    return { checkedAt: parsed.checkedAt, observation };
  } catch {
    return null;
  }
}

function writeUpdateCache(channel: UpdateChannel, checkedAt: string, observation: UpdateObservation | null): void {
  const target = updateCacheFile(channel);
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(getConfigDir(), { recursive: true });
    writeFileSync(
      tmp,
      `${JSON.stringify({ checkedAt, [channel]: observation?.version ?? null, observedAt: observation?.observedAt })}\n`,
    );
    renameSync(tmp, target);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

async function fetchRelease(channel: UpdateChannel, fetchImpl: typeof fetch): Promise<string | null> {
  const res = await fetchImpl(`${PUBLIC_NPM_REGISTRY}stim/${channel}`, {
    signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body: unknown = await res.json();
  return isJsonObject(body) && typeof body.version === 'string' ? body.version : null;
}

export async function checkForUpdate(
  running: string,
  {
    now = new Date(),
    fetch: fetchImpl = fetch,
    channel = 'latest',
  }: { now?: Date; fetch?: typeof fetch; channel?: UpdateChannel } = {},
): Promise<string | null> {
  const cached = readUpdateCache(channel);
  const checkedAt = cached ? Date.parse(cached.checkedAt) : NaN;
  let version = cached && cached.observation?.observedAt === cached.checkedAt ? cached.observation.version : null;
  if (Number.isNaN(checkedAt) || now.getTime() - checkedAt > UPDATE_CHECK_INTERVAL_MS) {
    try {
      version = await fetchRelease(channel, fetchImpl);
    } catch {
      version = null;
    }
    if (version && compareStimVersions(version, running) === null) version = null;
    const at = now.toISOString();
    try {
      await withConfigLockAsync(() => {
        const current = readUpdateCache(channel);
        const observation = current?.observation ?? null;
        const observedAt = Date.parse(observation?.observedAt ?? '');
        writeUpdateCache(
          channel,
          current && Date.parse(current.checkedAt) > now.getTime() ? current.checkedAt : at,
          version && !(observedAt > now.getTime()) ? { version, observedAt: at } : observation,
        );
      });
    } catch {}
  }
  if (!version) return null;
  const comparison = compareStimVersions(version, running);
  return comparison !== null && comparison > 0 ? version : null;
}

interface DoctorDue {
  platform: DoctorPlatform;
  reason: string;
}

interface GuideStatusFacts {
  running: string;
  leftovers: string[];
  doctor: DoctorDue[];
  updates: string[];
}

type UpdateRelease = { version: string; channel: UpdateChannel; source?: 'public npm' | 'stimd' };

export function observedEngineRelease(root: string, engine: Current): UpdateRelease | null {
  const channel = engine.channel ?? 'latest';
  const newer = (version: string | undefined): version is string =>
    !!version && (compareStimVersions(version, engine.version) ?? 0) > 0;
  const guide = readUpdateCache(channel)?.observation;
  const daemon = observedUpdate(root, channel);
  const publicTip =
    daemon?.publicRegistry && Date.parse(daemon.observedAt) > (guide ? Date.parse(guide.observedAt) : 0)
      ? daemon.version
      : guide?.version;
  if (newer(publicTip)) return { version: publicTip, channel, source: 'public npm' };
  if (!publicTip && newer(daemon?.version)) return { version: daemon.version, channel, source: 'stimd' };
  if (channel === 'next') {
    const latest = readUpdateCache('latest')?.observation?.version;
    if (newer(latest)) return { version: latest, channel: 'latest', source: 'public npm' };
  }
  return null;
}

const AUTO_UPDATE_ON = 'stim settings set engine.autoUpdate on --scope machine';

/**
 * Reports newer releases and, with `host` on macOS, checks the installed Stim Host against the running build's pin.
 */
// @ref LLP 0012#engine-updates-are-opt-in -- Stim suggests the update and the setting instead of applying it
export async function updateSuggestions(
  running: string,
  release: UpdateRelease | null,
  { engine, host = false, pin = null }: { engine: Current | null; host?: boolean; pin?: 'state' | 'remedy' | null },
): Promise<string[]> {
  let setting: unknown;
  try {
    setting = loadConfig()?.engine?.autoUpdate;
  } catch {}
  const lines: string[] = [];
  if (pin && engine && pinnedToCheckout(engine))
    lines.push(
      `The engine is pinned at ${engine.version} (${engine.pinReason})${pin === 'remedy' ? `; stim engine update returns it to the ${engine.channel ?? 'latest'} channel` : ''}.`,
    );
  else if (release) {
    const { version: latest, channel } = release;
    if (!engine) lines.push(`stim ${latest} is available (running ${running}):  npm install -g stim@${channel}`);
    else {
      const configuredChannel = engine.channel ?? 'latest';
      if (channel !== configuredChannel)
        lines.push(
          `stim ${latest} is available on ${channel} (running ${running}); the engine follows ${configuredChannel}.`,
        );
      else {
        const source = release.source === 'stimd' ? 'according to stimd' : 'on public npm';
        const policy =
          majorOf(latest) !== majorOf(running)
            ? ' A new major requires a manual update.'
            : setting === 'on'
              ? ''
              : ' Set engine.autoUpdate to on to opt into same-major updates.';
        lines.push(
          `stim ${latest} is available ${source} (running ${running}). Manual updates follow the engine's configured channel.${policy}`,
        );
      }
    }
  }
  if (host && process.platform === 'darwin' && existsSync(join(homedir(), 'Applications', 'Stim Host.app'))) {
    try {
      const older = (await loadServerCli()).olderHostApp();
      if (older)
        lines.push(
          `Stim Host ${older.installed} is older than the ${older.pinned} this stim pins; stimd installs it at its next start${setting === 'on' || setting === 'auto' ? '' : ` after  ${AUTO_UPDATE_ON}`}`,
        );
    } catch {}
  }
  return lines;
}

const majorOf = (version: string | undefined): number | null => {
  const found = /^(\d+)\./.exec(version ?? '');
  return found ? Number(found[1]) : null;
};

const listed = (names: string[]): string =>
  names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');

/** The environment variables a 1.x Stim read that 2.0 refuses or ignores; the migration guide names each one's remedy. */
const RETIRED_EXPORTS = [
  'STIM_MAINTENANCE',
  'STIM_MAINTENANCE_DEVICE_IDLE_DAYS',
  'STIM_BUDGET_MIN_FREE_DISK_GB',
  'STIM_BUDGET_HARD_FLOOR_DISK_GB',
  'STIM_MAINTENANCE_CRITICAL_FREE_DISK_GB',
  'STIM_REMOTE_BUILD_MODE',
  'STIM_WEBRTC_STUN',
  'STIM_BUDGET_MAX_COMMITTED_MEMORY_GB',
  'STIM_BUDGET_MAX_LIVE_WORKSPACES',
  'STIM_MAINTENANCE_CAP_TARGET_PERCENT',
  'STIM_MAINTENANCE_IDLE_CHECK_MINUTES',
  'STIM_MAINTENANCE_MAX_LOAD_PER_CORE',
  'STIM_MAINTENANCE_MEMORY_PRESSURE_LEVEL',
  'STIM_MAINTENANCE_MEMORY_WARNING_MINUTES',
  'STIM_MAINTENANCE_MIN_AVAILABLE_MEMORY_GB',
  'STIM_MAINTENANCE_PRESSURE_CHECK_MINUTES',
  'STIM_MAINTENANCE_PRESSURE_PROTECT_MINUTES',
  'STIM_MAINTENANCE_SIZE_CHECK_MINUTES',
  'STIM_MAINTENANCE_URGENT_FREE_DISK_GB',
];

const PARTIAL = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:\+[\w.-]*)?$/;
const at = (major: number, minor = 0, patch = 0): number => major * 1e6 + minor * 1e3 + patch;

/**
 * The versions an npm comparator admits, as [from, to): `^1.40.0` is [1.40.0, 2.0.0); null for one it cannot read,
 * including a prerelease bound, whose npm matching rules this does not model.
 */
function comparatorSpan(comparator: string): [number, number] | null {
  const [, op = '', text = ''] = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(comparator) ?? [];
  const found = PARTIAL.exec(text);
  if (!found) return null;
  const [major, minor, patch] = found.slice(1, 4).map((part) => (part && /^\d+$/.test(part) ? Number(part) : null));
  if (major === null || major === undefined) return [0, Infinity];
  const from = at(major, minor ?? 0, patch ?? 0);
  const to =
    minor === null || minor === undefined
      ? at(major + 1)
      : patch === null || patch === undefined
        ? at(major, minor + 1)
        : from + 1;
  if (op === '>=') return [from, Infinity];
  if (op === '>') return [to, Infinity];
  if (op === '<') return [0, from];
  if (op === '<=') return [0, to];
  if (op === '^') return [from, major > 0 ? at(major + 1) : at(0, (minor ?? 0) + 1)];
  if (op === '~') return [from, minor === null || minor === undefined ? at(major + 1) : at(major, minor + 1)];
  return [from, to];
}

/** Whether npm range `range` admits a version of major `major`; null when Stim cannot read one of its alternatives. */
function admitsMajor(range: string, major: number): boolean | null {
  let unreadable = false;
  for (const set of range.split('||')) {
    const hyphen = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(set);
    const spans = hyphen
      ? [comparatorSpan(`>=${hyphen[1]}`), comparatorSpan(`<=${hyphen[2]}`)]
      : set
          .replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(comparatorSpan);
    const read = spans.filter((span): span is [number, number] => span !== null);
    if (read.length < spans.length) {
      unreadable = true;
      continue;
    }
    const from = Math.max(at(major), ...read.map(([low]) => low));
    const to = Math.min(at(major + 1), ...read.map(([, high]) => high));
    if (from < to) return true;
  }
  return unreadable ? null : false;
}

function projectPins(projectRoot: string, running: number): string[] {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf-8'));
  } catch {
    return [];
  }
  if (!isJsonObject(manifest)) return [];
  const names = new Set<string>();
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = manifest[field];
    if (!isJsonObject(deps)) continue;
    for (const [name, range] of Object.entries(deps)) {
      if (typeof range !== 'string' || /^(workspace|link|file):/.test(range)) continue;
      if (name === 'stim' && admitsMajor(range, running) === false && admitsMajor(range, running - 1))
        names.add(`stim ${range}`);
      else if (name.startsWith('@stim-cli/') && name !== '@stim-cli/cache-s3') names.add(name);
    }
  }
  return [...names];
}

const SERVER_SCRIPT = /(?:^|\/)stim-server(?:\.mjs)?$/;
const PLIST_SERVER_SCRIPT = /<string>[^<]*\/stim-server(?:\.mjs)?<\/string>/;

function earlierServices(): string[] {
  const launchd = process.platform === 'darwin';
  if (!launchd && process.platform !== 'linux') return [];
  const dir = launchd ? join(homedir(), 'Library', 'LaunchAgents') : join(homedir(), '.config', 'systemd', 'user');
  const extension = launchd ? '.plist' : '.service';
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(extension));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const text = readFileSync(join(dir, name), 'utf-8');
      if (launchd) return PLIST_SERVER_SCRIPT.test(text) ? [name.slice(0, -extension.length)] : [];
      const unit = parseUnit(text);
      return unit && SERVER_SCRIPT.test(unit.script ?? '') ? [unit.label] : [];
    } catch {
      return [];
    }
  });
}

/** What an earlier Stim left that this one does not read or replaced, each as one short phrase. */
async function upgradeLeftovers(
  projectRoot: string | null,
  settings: SettingsContext | null,
  env: NodeJS.ProcessEnv,
  runs: DoctorRunRecord[],
  running: string,
): Promise<string[]> {
  const found: string[] = [];
  if (settings) {
    const keys = [
      ...new Set(
        unknownEntries(settings)
          .map((entry) => entry.key)
          .filter((key) => RETIRED_SETTING_KEYS.has(key)),
      ),
    ];
    if (keys.length) found.push(`retired settings (${listed(keys)})`);
  }
  const variables = RETIRED_EXPORTS.filter((name) => env[name]?.trim());
  if (variables.length) found.push(`retired environment variables (${listed(variables)})`);
  // compat C32 until 2.1.0
  const older = legacyDaemonHolder();
  if (older && !older.stimDaemon) found.push(`a daemon from an older Stim (pid ${older.owner.pid})`);
  // compat end
  const services = earlierServices();
  if (services.length) found.push(`a service installed by an earlier Stim (${listed(services)})`);
  const current = majorOf(running);
  if (projectRoot && current !== null) {
    const pins = projectPins(projectRoot, current);
    if (pins.length) found.push(`package.json names ${listed(pins)}`);
  }
  const checked = runs.find((run) => {
    const ran = majorOf(run.version);
    return ran !== null && current !== null && ran < current;
  });
  if (checked) found.push(`doctor last ran with stim ${checked.version}`);
  return found;
}

function updateCheckDisabled(
  settings: SettingsContext | null,
  projectRoot: string | null,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!settings) {
    if (env.STIM_NO_UPDATE_CHECK) return true;
    const committed = readCommittedSettings(projectRoot && (repoRoot(projectRoot) ?? projectRoot));
    return settingValueAt(committed, 'updateCheck.disabled') === true;
  }
  const setting = settingDefinition('updateCheck.disabled');
  return setting !== null && settingEntry(settings, setting).value === true;
}

function renderGuideStatus({ leftovers, doctor, updates }: GuideStatusFacts): string | null {
  const lines: string[] = [];
  if (leftovers.length)
    lines.push(
      `  Not migrated from an earlier Stim: ${leftovers.join('; ')}.`,
      `  Before other work, follow:  ${UPGRADE_GUIDE_URL}`,
    );
  if (doctor.length) {
    const named = doctor.map((due) => `${due.platform} (${due.reason})`).join(' and ');
    const commands = doctor.map((due) => `stim doctor --platform ${due.platform}`);
    lines.push(
      `  Doctor is due for ${named}.`,
      ...(commands.length === 1
        ? [`  Run before native work:  ${commands[0]}`]
        : ['  Run before native work, for the platform you build:', ...commands.map((command) => `    ${command}`)]),
    );
  }
  for (const update of updates) lines.push(`  ${update}`);
  if (!lines.length) return null;
  return ['STATUS', ...lines].join('\n');
}

export async function guideStatus({
  projectRoot,
  running,
  cwd = projectRoot ?? process.cwd(),
  env = process.env,
  now = new Date(),
  fetch: fetchImpl = fetch,
}: {
  projectRoot: string | null;
  running: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  fetch?: typeof fetch;
}): Promise<string | null> {
  const doctor: DoctorDue[] = [];
  const recorded: DoctorRunRecord[] = [];
  if (projectRoot) {
    const platforms = projectRegistry.selectDoctor(projectRoot).platforms;
    let runs: NonNullable<ProjectRecord['doctorRuns']> | null = null;
    let own: ProjectRecord['doctorRuns'];
    try {
      const projects = loadConfig()?.projects ?? {};
      own = projects[projectRoot]?.doctorRuns;
      runs = repositoryDoctorRuns(
        projects,
        projectRoot,
        mainCheckoutCounterpart(projectRoot),
        (run) => doctorDueReason(run, running, now) === null,
      );
    } catch {
      // A corrupt config refuses every stateful command with its remedy; the guide still prints.
    }
    if (runs) {
      for (const platform of platforms) {
        const run = runs[platform];
        const ownRun = own?.[platform];
        if (ownRun) recorded.push(ownRun);
        const reason = doctorDueReason(run, running, now);
        if (reason) doctor.push({ platform, reason });
      }
    }
  }
  let settings: SettingsContext | null = null;
  try {
    settings = await readSettingsContext(cwd, env);
  } catch {}
  const leftovers = await upgradeLeftovers(projectRoot, settings, env, recorded, running);
  const checkOff = updateCheckDisabled(settings, projectRoot, env);
  const root = engineRoot(env);
  let engine: Current | null = null;
  try {
    engine = readRecords(root).current;
  } catch {}
  const [latest] = checkOff
    ? [null]
    : await Promise.all([
        checkForUpdate(running, { now, fetch: fetchImpl }),
        engine?.channel === 'next' ? checkForUpdate(running, { now, fetch: fetchImpl, channel: 'next' }) : null,
      ]);
  const release = checkOff
    ? null
    : engine
      ? observedEngineRelease(root, engine)
      : latest
        ? { version: latest, channel: 'latest' as const }
        : null;
  return renderGuideStatus({
    running,
    leftovers,
    doctor,
    updates: await updateSuggestions(engine?.version ?? running, release, {
      engine,
      pin: checkOff ? 'state' : 'remedy',
    }),
  });
}
