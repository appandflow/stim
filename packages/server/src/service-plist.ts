import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { unitLines } from '@stim-cli/core';
import { isJsonObject, isServiceLabel, type InstalledService } from '@stim-cli/core/state';
import type { ServeRecord } from '@stim-cli/transport-tailscale';

export class ServiceError extends Error {}

export const DEFAULT_LABEL = 'dev.stim.server';
export const DEFAULT_PORT = 7787;
export const THROTTLE_SECONDS = 30;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const JOB_KEYS = ['STIM_HOME', 'SHELL'];

export type { ServeRecord } from '@stim-cli/transport-tailscale';
export {
  installedService,
  parseInstalledPlist,
  parseLaunchctlPrint,
  type InstalledService,
} from '@stim-cli/core/state';

export interface ServiceSpec {
  label: string;
  host: string | null;
  node: string;
  script: string;
  /** The engine store's `bin/stimd` shim, which a LaunchAgent or systemd unit names instead of `node` and `script` when it exists. */
  stimd?: string;
  /** The `launch` script a LaunchAgent starts `stimd` through (`launcherFor`). */
  launcher?: string;
  port: number;
  /** `KEY=VALUE` entries and directories the server applies after it reads the login shell's environment. The plist keeps the values in `EnvironmentVariables`, not in the server's arguments. */
  env: string[];
  pathPrepend: string[];
  /** Variables of the launchd job itself: `STIM_HOME` and `SHELL` of the installing process. */
  environment: Record<string, string>;
  logPath: string;
  workingDirectory: string;
  serve: ServeRecord | null;
}

export function validateLabel(label: string): string | null {
  return isServiceLabel(label) ? null : `--label must be letters, digits, ".", "_" or "-", got "${label}".`;
}

export function validatePort(value: string): number | string {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : `--port must be a port number, got ${value}.`;
}

export function parseEnvAssignment(entry: string): { key: string; value: string } | string {
  const equals = entry.indexOf('=');
  const key = equals === -1 ? entry : entry.slice(0, equals);
  if (equals === -1 || !ENV_KEY_PATTERN.test(key)) {
    return `--env takes KEY=VALUE with a name of letters, digits and "_", got "${entry}".`;
  }
  return { key, value: entry.slice(equals + 1) };
}

const illegal = (value: string) =>
  [...value].some((char) => {
    const code = char.codePointAt(0)!;
    return code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
  });

/**
 * Returns the first problem in the `--env` and `--path-prepend` values, or null when both are usable. `serving` also
 * accepts a bare `KEY`, which the serving command reads from its own environment, and tolerates `STIM_HOME` and
 * `SHELL`, which a plist written by an earlier release can carry and `applyServeEnvironment` ignores.
 */
export function validateServeEnvironment(env: string[], pathPrepend: string[], serving = false): string | null {
  if ([...env, ...pathPrepend].some(illegal)) {
    return '--env and --path-prepend values cannot contain control characters.';
  }
  for (const entry of env) {
    const parsed = serving && ENV_KEY_PATTERN.test(entry) ? { key: entry } : parseEnvAssignment(entry);
    if (typeof parsed === 'string') return parsed;
    if (!serving && JOB_KEYS.includes(parsed.key)) {
      return `--env cannot set ${parsed.key}; start stim serve with ${parsed.key} set instead.`;
    }
  }
  for (const dir of pathPrepend) {
    if (!isAbsolute(dir) || dir.includes(delimiter))
      return `--path-prepend takes one absolute directory, got "${dir}".`;
  }
  return null;
}

/**
 * The environment stim-server runs with: the login shell's, then each `--env` entry, then the `--path-prepend`
 * directories in front of `PATH`, first directory first. Both flags apply after the login shell's environment
 * replaces the process environment, so they survive it. A bare `KEY` entry takes its value from `source`, the
 * environment launchd gave the process; one that `source` lacks is skipped with a line on stderr. `STIM_HOME` and
 * `SHELL` entries are skipped the same way: the job takes them from the installing process.
 */
export function applyServeEnvironment(
  base: NodeJS.ProcessEnv,
  env: string[],
  pathPrepend: string[],
  source: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = console.error,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...base };
  for (const entry of env) {
    const parsed = parseEnvAssignment(entry);
    const name = typeof parsed === 'string' ? entry : parsed.key;
    if (JOB_KEYS.includes(name)) {
      warn(`stim-server: ignoring --env ${name}; the service takes it from the process that installed it.`);
    } else if (typeof parsed !== 'string') {
      result[name] = parsed.value;
    } else if (ENV_KEY_PATTERN.test(entry)) {
      const value = source[entry];
      if (value === undefined)
        warn(`stim-server: --env ${entry} has no value in the service environment; skipping it.`);
      else result[entry] = value;
    }
  }
  if (pathPrepend.length) {
    result.PATH = [...pathPrepend, ...(result.PATH ? [result.PATH] : [])].join(delimiter);
  }
  return result;
}

export function environmentValues(env: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of env) {
    const parsed = parseEnvAssignment(entry);
    if (typeof parsed !== 'string' && !JOB_KEYS.includes(parsed.key)) values.set(parsed.key, parsed.value);
  }
  return values;
}

/** `env` as the plist stores it: one `KEY=VALUE` per key, the last value winning, without the keys the job supplies. */
export function normalizeEnv(env: string[]): string[] {
  return [...environmentValues(env)].map(([name, value]) => `${name}=${value}`);
}

export function serverArguments(spec: Pick<ServiceSpec, 'port' | 'env' | 'pathPrepend'>): string[] {
  return [
    'serve',
    '--service',
    '--port',
    String(spec.port),
    ...[...environmentValues(spec.env).keys()].flatMap((name) => ['--env', name]),
    ...spec.pathPrepend.flatMap((dir) => ['--path-prepend', dir]),
  ];
}

/** The directory on the internal disk that holds what `label`'s LaunchAgent keeps outside the Stim home. */
export const launchdRoot = (label: string): string =>
  join(homedir(), 'Library', 'Application Support', 'Stim', 'services', label);

/**
 * The `launch` script the LaunchAgent `label` starts the engine's `shim` through, or null when it starts the shim
 * itself: on macOS, when the shim or the service's Stim home is on an external volume.
 */
// @ref LLP 0009#a-service-whose-home-is-on-an-external-volume -- the job's own program is never on the volume macOS can block
export function launcherFor(label: string, shim: string | null, stimHome: string | null | undefined): string | null {
  if (process.platform !== 'darwin' || !shim) return null;
  const external = [shim, stimHome || join(homedir(), '.stim')].some((path) => {
    try {
      return realpathSync(path).startsWith('/Volumes/');
    } catch {
      return false;
    }
  });
  return external ? join(launchdRoot(label), 'launch') : null;
}

/** How long the launcher waits for a read of the volume, between two checks, and before it restarts its job. */
export const LAUNCHER_TIMING = { probeMs: 10_000, retryMs: 30_000, restartMs: 300_000 };

/**
 * The `launch` script: runs `launcher` (`service-launcher.ts`), then execs the command it was given, so the job's
 * process tree is the one it has without a launcher. A launcher that cannot run, such as after its node was removed,
 * does not stop the engine from starting.
 */
export function renderLaunchScript(node: string, launcher: string, timing: typeof LAUNCHER_TIMING): string {
  return [
    '#!/bin/sh',
    `${shellWord(node)} ${shellWord(launcher)} ${timing.probeMs} ${timing.retryMs} ${timing.restartMs} "$@"`,
    '[ $? -lt 128 ] || exit 0',
    'exec "$@"',
    '',
  ].join('\n');
}

/** What a LaunchAgent or systemd unit runs: the `bin/stimd` shim with the server's options, else node and script. */
export function jobArguments(
  spec: Pick<ServiceSpec, 'node' | 'script' | 'stimd' | 'launcher' | 'port' | 'env' | 'pathPrepend'>,
): string[] {
  const args = serverArguments(spec);
  return spec.stimd
    ? [...(spec.launcher ? [spec.launcher] : []), spec.stimd, ...args.slice(1)]
    : [spec.node, spec.script, ...args];
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const string = (value: string, indent: string) => `${indent}<string>${escapeXml(value)}</string>`;
const key = (name: string, indent: string) => `${indent}<key>${name}</key>`;

/** The LaunchAgent plist for `spec`. `StimService` is inert to launchd: it marks the job as one `install` wrote, so `install` and `uninstall` never touch another agent, and records the serve route. */
export function renderPlist(spec: ServiceSpec): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    key('Label', '\t'),
    string(spec.label, '\t'),
    key('ProgramArguments', '\t'),
    '\t<array>',
    ...[...(spec.host ? [spec.host, 'run'] : []), ...jobArguments(spec)].map((argument) => string(argument, '\t\t')),
    '\t</array>',
  ];
  const environment = new Map(Object.entries(spec.environment));
  for (const [name, value] of environmentValues(spec.env)) environment.set(name, value);
  if (environment.size) {
    lines.push(key('EnvironmentVariables', '\t'), '\t<dict>');
    for (const [name, value] of environment) lines.push(key(name, '\t\t'), string(value, '\t\t'));
    lines.push('\t</dict>');
  }
  lines.push(
    key('WorkingDirectory', '\t'),
    string(spec.workingDirectory, '\t'),
    key('RunAtLoad', '\t'),
    '\t<true/>',
    key('KeepAlive', '\t'),
    '\t<true/>',
    key('ThrottleInterval', '\t'),
    `\t<integer>${THROTTLE_SECONDS}</integer>`,
    // @ref LLP 0021#stimd-runs-at-the-priority-of-an-app -- ProcessType Interactive, since stimd has no XPC for Adaptive
    key('ProcessType', '\t'),
    string('Interactive', '\t'),
    key('StandardOutPath', '\t'),
    string(spec.logPath, '\t'),
    key('StandardErrorPath', '\t'),
    string(spec.logPath, '\t'),
  );
  lines.push(key('StimService', '\t'), '\t<dict>', key('Managed', '\t\t'), '\t\t<true/>');
  if (spec.serve) {
    lines.push(
      key('ServePort', '\t\t'),
      `\t\t<integer>${spec.serve.port}</integer>`,
      key('ServeCreated', '\t\t'),
      spec.serve.created ? '\t\t<true/>' : '\t\t<false/>',
    );
  }
  lines.push('\t</dict>');
  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
}

const shellWord = (value: string): string =>
  /^[\w./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The `stim service install` command that writes `installed` again with its label, port, Stim home, `--path-prepend`
 * directories and `--env` names; each `--env` value stays a `<value>` placeholder, since the plist may hold a secret.
 */
export function serviceInstallCommand(installed: InstalledService): string {
  const home = installed.stimHome ? `STIM_HOME=${shellWord(installed.stimHome)} ` : 'env -u STIM_HOME ';
  const label = installed.label === DEFAULT_LABEL ? '' : ` --label ${shellWord(installed.label)}`;
  const paths = installed.pathPrepend.map((dir) => ` --path-prepend ${shellWord(dir)}`).join('');
  const env = [...environmentValues(installed.env).keys()].map((name) => ` --env ${name}=<value>`).join('');
  return `${home}stim service install${label} --port ${installed.port ?? DEFAULT_PORT}${paths}${env}`;
}

/**
 * Why the systemd unit `text`, which `installed` describes, does not set what `stim service install` writes now, or
 * null. With `shim`, the engine's `bin/stimd`, install names it, so a unit that names node does not follow the engine.
 * Install writes `KillMode=process`, so stopping or restarting the unit leaves the dev servers stimd hands to the next
 * stimd; a unit without it keeps systemd's `control-group`, and its stimd keeps the successor handover at an engine switch.
 */
export function staleSystemdUnit(installed: InstalledService, text: string, shim: string | null): string | null {
  if (shim && installed.node !== null) return "its unit does not start the engine's stimd shim";
  const mode = unitLines(text).findLast((line) => line.section === 'Service' && line.key === 'KillMode')?.value;
  if (mode === 'process') return null;
  return `its unit sets ${mode === undefined ? 'no KillMode=' : `KillMode=${mode}`} where \`stim service install\` writes KillMode=process, so systemd stops the dev servers stimd leaves running whenever the unit stops or restarts`;
}

/**
 * Why the LaunchAgent `installed` describes does not run what `stim service install` writes now, or null. launchd
 * reads a plist only at bootstrap, so a plist Stim rewrote in place, or one an earlier release wrote, takes effect only
 * through an install. Checked: the plist's `ProgramArguments` and `ProcessType` against `renderPlist` for its options
 * and `shim`, the engine's `bin/stimd` when the engine store exists, started through `launcher` (`launcherFor`), and
 * `loaded`, the arguments launchd loaded.
 */
export function staleLaunchAgent(
  installed: InstalledService,
  loaded: string[] | null,
  shim: string | null,
  launcher: string | null = launcherFor(installed.label, shim, installed.stimHome),
): string | null {
  if (installed.port === null || installed.script === null) return null;
  if (installed.node === null && !shim)
    return "its plist starts an engine stimd, and this machine's engine store has no bin/stimd shim to start";
  const spec: ServiceSpec = {
    label: installed.label,
    host: installed.host,
    node: installed.node ?? installed.script,
    script: installed.script,
    ...(shim ? { stimd: shim } : {}),
    ...(launcher ? { launcher } : {}),
    port: installed.port,
    env: installed.env,
    pathPrepend: installed.pathPrepend,
    environment: {},
    logPath: '',
    workingDirectory: '',
    serve: null,
  };
  const args = [...(installed.host ? [installed.host, 'run'] : []), ...jobArguments(spec)];
  if (JSON.stringify(args) !== JSON.stringify(installed.programArguments))
    return shim && !installed.programArguments.includes(shim)
      ? "its plist does not start the engine's stimd shim"
      : launcher && !installed.launcher
        ? 'its plist starts the engine straight from an external volume, so the service hangs with nothing on its port while macOS holds reads of that volume'
        : 'its plist starts the server with arguments that `stim service install` no longer writes';
  const processType = /^\t<key>ProcessType<\/key>\n\t<string>([^<]*)<\/string>$/m.exec(renderPlist(spec))?.[1] ?? null;
  if ((installed.processType ?? null) !== processType)
    return `its plist sets ProcessType ${installed.processType ?? '(none)'}, and \`stim service install\` writes ${processType ?? 'none'}`;
  if (loaded && JSON.stringify(loaded) !== JSON.stringify(args))
    return shim && !loaded.includes(shim)
      ? "launchd still runs the definition it loaded before the plist named the engine's stimd shim, because it reads a plist only at bootstrap"
      : 'launchd still runs a definition other than its plist, because it reads a plist only at bootstrap';
  return null;
}

/** The job's `ProgramArguments` with the server script, which follows the launcher, `run` and node, set to `script`. */
export function argumentsWithScript(
  service: Pick<InstalledService, 'host' | 'programArguments'>,
  script: string,
): string[] {
  const index = service.host ? 3 : 1;
  return service.programArguments.map((argument, at) => (at === index ? script : argument));
}

const parseVersion = (v: string) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v);

export function compareVersions(a: string, b: string): number {
  const aa = parseVersion(a),
    bb = parseVersion(b);
  if (!aa || !bb) throw new ServiceError(`Cannot compare stim-server versions ${a} and ${b}.`);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(aa[i]) - Number(bb[i]);
    if (diff) return diff;
  }
  if (!aa[4] || !bb[4]) return aa[4] ? -1 : bb[4] ? 1 : 0;
  const ap = aa[4].split('.'),
    bp = bb[4].split('.');
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i],
      y = bp[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) - Number(y);
    if (/^\d+$/.test(x) !== /^\d+$/.test(y)) return /^\d+$/.test(x) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const RELEASE_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function validateRelease(value: string): string | null {
  return RELEASE_PATTERN.test(value)
    ? null
    : `An update takes an exact stim version such as 2.0.0, not a range or tag; got "${value}".`;
}

/** A stim-server install: its package version and the digest of the `stim` build it runs. */
export interface ServerBuild {
  version: string;
  stimBuild: string | null;
}

const packageNames = (entries: unknown[]) =>
  entries.map((entry) => (isJsonObject(entry) ? `${String(entry.name)}@${String(entry.version)}` : '?')).join(', ');

export const lastLines = (text: string): string => text.trim().split('\n').slice(-8).join('\n');

/**
 * Why `npm audit signatures --json` output does not vouch for every installed package, or null when it does. When npm
 * fails it prints `{"error":{"summary","detail"}}` on stdout, or only text on stderr; the message carries that error.
 */
export function signatureProblem(output: string, stderr = ''): string | null {
  let report: unknown;
  try {
    report = JSON.parse(output);
  } catch {
    report = null;
  }
  if (isJsonObject(report) && isJsonObject(report.error)) {
    const { summary, detail } = report.error;
    const text = [summary, detail].filter((part): part is string => typeof part === 'string' && part.trim() !== '');
    if (text.length) return `npm audit signatures failed: ${text.map((part) => part.trim()).join(' ')}`;
  }
  if (!isJsonObject(report) || !Array.isArray(report.invalid) || !Array.isArray(report.missing)) {
    const error = lastLines(stderr);
    return `npm audit signatures did not print a JSON report${error ? `:\n${error}` : ''}`;
  }
  if (report.invalid.length)
    return `npm found invalid registry signatures or attestations: ${packageNames(report.invalid)}`;
  if (report.missing.length) return `npm found packages without registry signatures: ${packageNames(report.missing)}`;
  return null;
}

/**
 * The pid of a service job's process that still runs the engine shim under `/bin/sh`, from `ps -axo pid=,ppid=,command=`
 * output: the job's own process (systemd) or its child (Stim Host under launchd). The shim execs node at once, so one
 * that is still there while nothing answers the job's port is blocked before node starts.
 */
export function stuckShimPid(ps: string, jobPid: number, script: string): number | null {
  const shim = `/bin/sh ${script}`;
  for (const line of ps.split('\n')) {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line) ?? [];
    if (!pid || !ppid || !command || (Number(pid) !== jobPid && Number(ppid) !== jobPid)) continue;
    if (command === shim || command.startsWith(`${shim} `)) return Number(pid);
  }
  return null;
}

/**
 * Why a stuck shim (`stuckShimPid`) blocks and how to clear it. `resolved` is the shim's real path, `app` the app macOS
 * attributes the job's file access to, and `restart` the service manager's restart remedy.
 */
export function stuckShimReport(
  pid: number,
  resolved: string,
  app: string,
  restart: string,
): { cause: string; fix: string } {
  const stuck = `The service's process ${pid} still runs the engine shim, so node never started`;
  if (!resolved.startsWith('/Volumes/'))
    return {
      cause: `${stuck}: its read of ${resolved} has not returned.`,
      fix: `Fix what blocks that path, then ${restart}.`,
    };
  return {
    cause: `${stuck}. The shim is on an external volume (${resolved}), and macOS holds a process's first read there while a Removable Volumes check waits, which can have no timeout even when access was allowed before; a restart waits the same way.`,
    fix: `Answer any permission dialog open on this Mac's screen, or give ${app} Full Disk Access in System Settings > Privacy & Security > Full Disk Access, which skips that check. Then ${restart}.`,
  };
}
