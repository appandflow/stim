import { basename, dirname } from 'node:path';
import { DESKTOP_API, type DeviceHostReadiness } from '@stim-cli/core/protocol';
import { UPGRADE_GUIDE_URL, type InstalledService, type LaunchdJob, type UnitJob } from '@stim-cli/core/state';
import { serviceInstallCommand, stuckShimReport } from '@stim-cli/server/service-plist';
import type { Finding } from './doctor.ts';
import { screenLockReport } from './screen-lock.ts';
import { compareStimVersions } from './stim-installations.ts';

/** @internal The `code` of each finding this module reports, which the settings guide topic documents and its test reads. */
export const SERVER_FINDING_CODES = [
  'server-multiple',
  'server-service-crash',
  'server-service-override',
  'server-service-stale',
  'server-desktop-authority',
  'server-version',
  'server-home',
  'server-leftover',
  'server-keep-awake',
  'server-screen-lock',
  'server-tailscale',
  'server-tailscale-route',
  'server-funnel',
  'server-share-proxy',
  'server-tcp-lowat',
  'server-service-paths',
  'server-socket-permissions',
  'server-macos-permission',
  'server-linger',
] as const;

export const isServerFinding = (finding: Finding): boolean =>
  SERVER_FINDING_CODES.some((code) => code === finding.code);

const DEFAULT_SERVER_PORT = 7787;
const FLAPPING_RUNS = 3;

export type ServerKind = 'service' | 'desktop' | 'share' | 'manual';

export interface ServerProcess {
  pid: number;
  ppid: number;
  command: string;
  script: string;
  port: number;
  share: boolean;
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

export interface ServerHealthReading {
  version: string;
  stim: string;
  stimBuild?: string;
  stimHome: string;
  startup?: { state: string };
  keepAwake?: { setting: boolean; held: boolean; reason?: string };
  loopbackOnly?: boolean;
  host?: { name: string; screenRecording: boolean; accessibility: boolean };
  lan?: boolean;
  /** Reported while the server hosts devices for another machine. */
  deviceHost?: DeviceHostReadiness;
}

export interface InstalledServerService {
  manager: 'launchd' | 'systemd';
  label: string;
  installed: InstalledService;
  job: LaunchdJob | UnitJob | null;
  /** The systemd drop-in that sets `ExecStart=`, which the unit's own command never runs under. */
  override?: string | undefined;
  /** The job's process that still runs the engine shim (`stuckShimPid`), and the shim's real path. */
  stuckShim?: { pid: number; script: string } | undefined;
}

/**
 * A LaunchAgent or systemd unit `stim service install` wrote whose definition is not what install writes now
 * (`staleLaunchAgent`, `staleSystemdUnit`).
 */
export interface StaleService {
  label: string;
  installed: InstalledService;
  reason: string;
}

/** A systemd unit install wrote whose file sets `KillMode=process` while systemd has `loaded` another mode. */
export interface KillModeOverride {
  label: string;
  loaded: string;
}

export interface ServerReading extends ServerProcess {
  kind: ServerKind;
  label?: string;
  health: ServerHealthReading | null;
}

interface LocalServerReading {
  port: number | null;
  version: string;
  desktopApi: number;
}

export interface ServerSetup {
  platform: 'darwin' | 'linux';
  stimHome: string;
  version: string;
  build: string | null;
  services: InstalledServerService[];
  /** Managed LaunchAgents and systemd units with a stale definition; only the stale report reads them. */
  staleServices: StaleService[];
  /** Managed systemd units whose loaded `KillMode=` is not the unit's `KillMode=process`. */
  killModeOverrides: KillModeOverride[];
  servers: ServerReading[];
  local: LocalServerReading | null;
  clients: { build: number; deviceHost: number };
  network: NetworkReading;
  missingPaths: string[];
  /** The Stim home's local socket and its directory; null on a machine without one. */
  socket: SocketReading | null;
  /** External-volume and macOS privacy reads; null off macOS. */
  permissions: PermissionReading | null;
  /** Whether systemd keeps this user's services running without a login; null without a systemd service. */
  linger: { user: string; enabled: boolean } | null;
}

export interface SocketReading {
  path: string;
  dir: { isDirectory: boolean; mode: number; uid: number } | null;
  socket: { mode: number; uid: number } | null;
  /** The uid doctor runs as. */
  uid: number;
}

export interface PermissionReading {
  macosMajor: number;
  doctorApp: string | null;
  /** Android SDK and AVD roots on an external volume, and whether listing one failed with a privacy denial. */
  external: Array<{ path: string; blocked: boolean }>;
  /** Lines of a service's log in which macOS denied a path under /Volumes. */
  logDenials: Array<{ label: string; line: string }>;
}

export interface NetworkReading {
  host: string;
  tailscaleStatus: unknown;
  serve: unknown;
  share: { exposure: 'auto' | 'tailscale' | 'proxy'; publicUrl: string | null };
  shares: Array<{ id: string; workspace: string; auth: 'generated' | 'set' | 'none' }> | null;
  notsentLowat: number | null;
}

/** The launcher a macOS service runs the server under repeats the server's command line; its node child is the server. */
const STIM_HOST_LAUNCHER = /\/Contents\/MacOS\/stim-host run /;

const SERVER_COMMAND =
  /^\S*[/\\]?node(?:\.exe)?\s+(?:-\S+\s+)*(.*?(?:stim-server(?:\.mjs)?|(?:bin\/stim|dist\/cli)\.mjs))(?=\s|$)(?:\s+(.*))?$/;
const SERVER_SCRIPT = /(?:^|\/)stim-server(?:\.mjs)?$/;
const CLI_SCRIPT = /(?:^|\/)(?:bin\/stim|dist\/cli)\.mjs$/;

export function parseServerProcesses(ps: string): ServerProcess[] {
  const servers: ServerProcess[] = [];
  for (const row of parseProcessRows(ps)) {
    if (STIM_HOST_LAUNCHER.test(row.command)) continue;
    const [, script, rest = ''] = SERVER_COMMAND.exec(row.command) ?? [];
    if (script === undefined) continue;
    const args = rest.split(/\s+/).filter(Boolean);
    if (!SERVER_SCRIPT.test(script) && (!CLI_SCRIPT.test(script) || args.shift() !== 'serve')) continue;
    if (args[0] !== undefined && !args[0].startsWith('-')) continue;
    if (args.includes('--version') || args.includes('--help')) continue;
    const flag = args.findIndex((each) => each === '--port' || each.startsWith('--port='));
    const port = Number(args[flag]?.startsWith('--port=') ? args[flag]?.slice('--port='.length) : args[flag + 1]);
    servers.push({
      ...row,
      script,
      port: flag >= 0 && Number.isInteger(port) ? port : DEFAULT_SERVER_PORT,
      share: args.includes('--share'),
    });
  }
  return servers;
}

export function parseProcessRows(ps: string): ProcessRow[] {
  return ps.split('\n').flatMap((line) => {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line) ?? [];
    return pid && ppid && command ? [{ pid: Number(pid), ppid: Number(ppid), command }] : [];
  });
}

const BUNDLED_SERVER = /\.app\/Contents\/Resources\/stim-server\//;

export function classifyServers(
  servers: readonly ServerProcess[],
  rows: readonly ProcessRow[],
  services: readonly InstalledServerService[],
): Array<ServerProcess & { kind: ServerKind; label?: string }> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ancestry = (pid: number): ProcessRow[] => {
    const chain: ProcessRow[] = [];
    for (let at = byPid.get(pid), depth = 0; at && depth < 32; at = byPid.get(at.ppid), depth += 1) chain.push(at);
    return chain;
  };
  return servers.map((server) => {
    const chain = ancestry(server.pid);
    const service = services.find((each) => each.job?.pid != null && chain.some((row) => row.pid === each.job?.pid));
    if (service) return { ...server, kind: 'service', label: service.label };
    if (server.share) return { ...server, kind: 'share' };
    if (
      BUNDLED_SERVER.test(server.script) ||
      chain.some((row) => /\/Contents\/MacOS\/StimDesktop(\s|$)/.test(row.command))
    )
      return { ...server, kind: 'desktop' };
    return { ...server, kind: 'manual' };
  });
}

export const describeServer = (server: ServerReading): string => {
  const who =
    server.kind === 'service'
      ? `the ${server.label ?? 'stim-server'} service`
      : server.kind === 'desktop'
        ? "Stim Desktop's bundled server"
        : server.kind === 'share'
          ? 'a `stim share` server'
          : 'a server someone started by hand';
  return `pid ${server.pid}, ${who}, port ${server.port}`;
};

export const labelFlag = (label: string): string => (label === 'dev.stim.server' ? '' : ` --label ${label}`);

export const sameHome = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

const majorOf = (version: string | undefined): number => Number(/^(\d+)\./.exec(version ?? '')?.[1] ?? NaN);

function updateRemedy(server: ServerReading, setup: ServerSetup): string {
  if (server.kind === 'service') {
    const installed = setup.services.find((each) => each.label === server.label)?.installed;
    const earlierMajor = majorOf(server.health?.stim) < majorOf(setup.version);
    if (installed?.script?.endsWith('/bin/stimd') && !earlierMajor)
      return `Run \`stim engine update\` there, or \`stim engine use ${setup.version}\` for exactly this version.`;
    const command = installed
      ? serviceInstallCommand({ ...installed, port: installed.port ?? server.port })
      : `env -u STIM_HOME stim service install${labelFlag(server.label ?? 'dev.stim.server')} --port ${server.port}`;
    const fill = installed?.env.length ? ', with each <value> set to what the service sets now' : '';
    const run = earlierMajor
      ? `Follow ${UPGRADE_GUIDE_URL} first. At its services step, once active work has drained, run \`${command}\`${fill}.`
      : `Run \`${command}\`${fill}.`;
    return `${run} The service does not run the engine's stimd shim, so \`stim engine update\` does not move it.`;
  }
  if (server.kind === 'desktop')
    return 'Update Stim Desktop; it bundles the server it runs. Or install a server separately with `stim service install` so Desktop adopts it.';
  return `Stop pid ${server.pid} and start \`stim serve\` from the installation on PATH again.`;
}

function versionFindings(setup: ServerSetup): Finding[] {
  return setup.servers.flatMap((server): Finding[] => {
    if (!server.health || server.kind === 'share') return [];
    const compared = compareStimVersions(server.health.stim, setup.version);
    if (compared === null ? server.health.stim === setup.version : compared === 0) {
      const { stimBuild } = server.health;
      if (!stimBuild || !setup.build || stimBuild === setup.build) return [];
      return [
        {
          code: 'server-version',
          level: 'note',
          title: `A stim-server runs another build of stim ${setup.version} than this machine's`,
          detail: `${describeServer(server)}. Both report ${setup.version}, but their builds differ (${stimBuild} and ${setup.build}), as with a checkout build beside a release; machines with another build compatibility version refuse each other's builds.`,
          fix: updateRemedy(server, setup),
        },
      ];
    }
    const older = compared !== null && compared < 0;
    return [
      {
        code: 'server-version',
        level: 'note',
        title: `A stim-server runs stim ${server.health.stim}, but this machine's stim is ${setup.version}`,
        detail: `${describeServer(server)}. Remote builds need both machines on one build compatibility version, and a server of another version can refuse requests that a newer stim sends.`,
        fix: older
          ? updateRemedy(server, setup)
          : `Update the \`stim\` on PATH to ${server.health.stim} with \`npm install --global stim@${server.health.stim}\`.`,
      },
    ];
  });
}

function homeFindings(setup: ServerSetup): Finding[] {
  return setup.servers.flatMap((server): Finding[] => {
    if (!server.health || server.kind === 'share' || sameHome(server.health.stimHome, setup.stimHome)) return [];
    const service = server.kind === 'service' ? setup.services.find((each) => each.label === server.label) : null;
    const fix = service
      ? `If the service should serve ${setup.stimHome}, run \`STIM_HOME=${setup.stimHome} stim service install${labelFlag(service.label)} --port ${server.port}\` again, repeating any --env and --path-prepend it was installed with (\`stim service status\` lists them). If ${server.health.stimHome} is the right home, unset STIM_HOME in this shell.`
      : `Run \`stim\` with STIM_HOME=${server.health.stimHome}, or stop the server and start it with STIM_HOME=${setup.stimHome}.`;
    return [
      {
        code: 'server-home',
        level: 'note',
        title: "A stim-server serves another Stim home than this stim's",
        detail: `${describeServer(server)} serves ${server.health.stimHome}; this stim uses ${setup.stimHome}. Commands here and the server read different state, so Desktop and paired devices do not see this checkout's workspaces. A scratch STIM_HOME produces the same difference on purpose.`,
        fix,
      },
    ];
  });
}

/** The exit a job last made: its code, `signal N` from systemd, or null for a job that has not exited (launchd prints `(never exited)`). */
const lastExit = (job: LaunchdJob | UnitJob | null): { failed: boolean; text: string } | null => {
  const text = job?.lastExitCode;
  if (!text) return null;
  if (/^-?\d+$/.test(text)) return { failed: Number(text) !== 0, text };
  return text.startsWith('signal') ? { failed: true, text } : null;
};

function killModeFindings(setup: ServerSetup): Finding[] {
  return setup.killModeOverrides.map(({ label, loaded }) => ({
    code: 'server-service-override',
    level: 'note',
    title: `systemd runs the ${label} service with KillMode=${loaded}, not its unit's KillMode=process`,
    detail: `A drop-in in ~/.config/systemd/user/${label}.service.d/ sets it, or systemd has not reloaded the unit, so its stimd keeps the successor handover at an engine switch.`,
    fix: `Remove KillMode= from that drop-in, then run \`systemctl --user daemon-reload\`; Stim never edits a drop-in.`,
  }));
}

function overrideFindings(service: InstalledServerService): Finding[] {
  if (!service.override || service.installed.script?.endsWith('/bin/stimd')) return [];
  return [
    {
      code: 'server-service-override',
      level: 'note',
      title: `A systemd drop-in overrides the command of the ${service.label} service`,
      detail: `${service.override}, so the service does not run the engine's stimd shim and keeps running the build that command names.`,
      fix: `Remove ExecStart= from that drop-in, run \`systemctl --user daemon-reload\`, then run \`stim service install\` with the service's options; Stim never edits a drop-in.`,
    },
  ];
}

function staleFindings(setup: ServerSetup): Finding[] {
  return setup.staleServices.map((service) => {
    const fill = service.installed.env.length ? ', with each <value> set to what the service sets now' : '';
    return {
      code: 'server-service-stale',
      level: 'note',
      title: `The ${service.label} service does not run what \`stim service install\` writes now`,
      detail: `${service.reason[0]?.toUpperCase()}${service.reason.slice(1)}.`,
      fix: `Run \`${serviceInstallCommand(service.installed)}\` once when no build runs${fill}.`,
    };
  });
}

function serviceStateFindings(setup: ServerSetup): Finding[] {
  return setup.services.flatMap((service): Finding[] => [
    ...overrideFindings(service),
    ...crashFindings(setup, service),
  ]);
}

function crashFindings(setup: ServerSetup, service: InstalledServerService): Finding[] {
  const { job, installed } = service;
  const server = setup.servers.find((each) => each.kind === 'service' && each.label === service.label);
  const log = installed.logPath ? ` The log is ${installed.logPath}.` : '';
  const rollback = installed.script?.endsWith('/bin/stimd')
    ? ' It runs the Stim engine: `stim engine rollback` switches the engine back to its previous build.'
    : '';
  const last = lastExit(job);
  const failed = last?.failed === true;
  const exit = failed ? `, and its last exit was ${last?.text}` : '';
  if (!job) {
    return [
      {
        code: 'server-service-crash',
        level: 'cost',
        title: `The ${service.label} service is installed but not running`,
        detail: `${service.manager === 'launchd' ? 'launchd' : 'systemd'} has no running job for ${service.label}, so nothing serves this Stim home through it.${log}`,
        fix:
          service.manager === 'launchd'
            ? `Run \`launchctl bootstrap gui/${process.getuid?.() ?? 501} ~/Library/LaunchAgents/${service.label}.plist\`, or remove the service with \`stim service uninstall${labelFlag(service.label)}\`.${rollback}`
            : `Run \`systemctl --user restart ${service.label}.service\`, or remove the service with \`stim service uninstall${labelFlag(service.label)}\`.${rollback}`,
      },
    ];
  }
  const runs = job.runs ?? 0;
  const down = job.pid === null || server === undefined || server.health === null;
  if (down && service.stuckShim) {
    const app = installed.host ? basename(dirname(dirname(dirname(installed.host))), '.app') : 'node';
    const restart =
      service.manager === 'launchd'
        ? `run \`launchctl kickstart -k gui/${process.getuid?.() ?? 501}/${service.label}\``
        : `run \`systemctl --user restart ${service.label}.service\``;
    const { cause, fix } = stuckShimReport(service.stuckShim.pid, service.stuckShim.script, app, restart);
    return [
      {
        code: 'server-service-crash',
        level: 'cost',
        title: `The ${service.label} service is stuck before its server starts`,
        detail: `${cause} Nothing answers on port ${installed.port ?? DEFAULT_SERVER_PORT}.`,
        fix,
      },
    ];
  }
  if (down && failed) {
    return [
      {
        code: 'server-service-crash',
        level: 'cost',
        title: `The ${service.label} service keeps stopping`,
        detail: `Its job has started ${runs} time${runs === 1 ? '' : 's'}${exit}, and it does not answer on port ${installed.port ?? DEFAULT_SERVER_PORT} now.${log}`,
        fix: `${installed.logPath ? `Read the end of ${installed.logPath} for the error. ` : ''}Fix what it reports, then restart the service.${rollback}`.trim(),
      },
    ];
  }
  if (failed && runs >= FLAPPING_RUNS) {
    return [
      {
        code: 'server-service-crash',
        level: 'note',
        title: `The ${service.label} service has restarted ${runs - 1} times`,
        detail: `It runs now (pid ${job.pid})${exit}. Repeated restarts end running builds and hosted devices.${log}`,
        fix: `${installed.logPath ? `Read ${installed.logPath} for what stopped it.` : 'Read its log for what stopped it.'}${rollback}`,
      },
    ];
  }
  return [];
}

const homeOf = (server: ServerReading): string | null => server.health?.stimHome ?? null;

function homeGroups(setup: ServerSetup): Array<[string, ServerReading[]]> {
  const groups = new Map<string, ServerReading[]>();
  for (const server of setup.servers) {
    const home = homeOf(server);
    if (server.kind === 'share' || home === null) continue;
    const key = [...groups.keys()].find((each) => sameHome(each, home)) ?? home;
    groups.set(key, [...(groups.get(key) ?? []), server]);
  }
  return [...groups].filter(([, members]) => members.length >= 2);
}

function multipleFindings(setup: ServerSetup): Finding[] {
  return homeGroups(setup).flatMap(([home, members]): Finding[] => {
    const owner = setup.local?.port == null ? null : members.find((each) => each.port === setup.local?.port);
    const keep =
      members.find((each) => each.kind === 'service') ??
      owner ??
      members.find((each) => each.kind === 'desktop') ??
      members[0];
    if (!keep) return [];
    const others = members.filter((each) => each !== keep);
    const steps = others.map((each) =>
      each.kind === 'service'
        ? `Remove the ${each.label} service with \`stim service uninstall${labelFlag(each.label ?? '')}\`.`
        : each.kind === 'desktop'
          ? "Quit Stim Desktop and update it: a current Stim Desktop runs this Stim home's stimd instead of a server of its own, and a development copy runs the stimd of the package `-stimEngine <package dir>` names."
          : `Stop pid ${each.pid} with \`kill ${each.pid}\`.`,
    );
    return [
      {
        code: 'server-multiple',
        level: 'cost',
        title: `${members.length} stim-servers serve ${home}`,
        detail: `${members.map(describeServer).join('; ')}. Only one of them holds the Stim home's local socket, so Desktop and the CLI reach one while paired devices may reach another, and each keeps its own pairings in memory.${owner ? ` The server on port ${owner.port} holds the socket.` : ''}`,
        fix: `Keep ${describeServer(keep)}. ${steps.join(' ')}`,
      },
    ];
  });
}

function leftoverFindings(setup: ServerSetup): Finding[] {
  const grouped = new Set(homeGroups(setup).flatMap(([, members]) => members));
  const loose = setup.servers.filter((server) => server.kind === 'manual' && !grouped.has(server));
  if (loose.length === 0) return [];
  const rows = loose.map(
    (server) => `${describeServer(server)}${homeOf(server) ? `, Stim home ${homeOf(server)}` : ''}`,
  );
  return [
    {
      code: 'server-leftover',
      level: 'note',
      title: `${loose.length} stim-server${loose.length === 1 ? '' : 's'} started by hand ${loose.length === 1 ? 'is' : 'are'} running`,
      detail: `No installed service or Stim Desktop owns ${loose.length === 1 ? 'it' : 'them'}: ${rows.join('; ')}. A forgotten server holds its port and its Stim home's local socket. Doctor does not stop servers.`,
      fix: `If you do not need ${loose.length === 1 ? 'it' : 'one'}, stop it with \`kill ${loose.map((server) => server.pid).join(' ')}\`.`,
    },
  ];
}

function keepAwakeFindings(setup: ServerSetup): Finding[] {
  if (setup.platform !== 'darwin' || setup.clients.build + setup.clients.deviceHost === 0) return [];
  const sleepy = setup.servers.find(
    (server) =>
      server.kind !== 'share' &&
      server.health !== null &&
      sameHome(server.health.stimHome, setup.stimHome) &&
      server.health.keepAwake &&
      !server.health.keepAwake.held &&
      server.health.keepAwake.reason === 'off',
  );
  if (!sleepy) return [];
  const total = setup.clients.build + setup.clients.deviceHost;
  const kinds = [
    setup.clients.build ? `${setup.clients.build} for builds` : null,
    setup.clients.deviceHost ? `${setup.clients.deviceHost} for hosted devices` : null,
  ].filter(Boolean);
  return [
    {
      code: 'server-keep-awake',
      level: 'note',
      title: 'This Mac serves build or device clients but may sleep',
      detail: `${total} approved client${total === 1 ? '' : 's'} (${kinds.join(', ')}) use this Mac's stim-server, and \`server.keepAwake\` is off, so an idle Mac sleeps and drops their builds and sessions.`,
      fix: 'Run `stim settings set server.keepAwake true`; the server then holds a sleep assertion on AC power while it serves other machines. Confirm with `stim service status`.',
    },
  ];
}

function screenLockFindings(setup: ServerSetup): Finding[] {
  const settings = setup.servers.find((server) => server.kind !== 'share' && server.health?.deviceHost?.screenLock)
    ?.health?.deviceHost?.screenLock;
  const report = settings ? screenLockReport(settings) : null;
  if (!report) return [];
  return [
    {
      code: 'server-screen-lock',
      level: 'note',
      title: 'This Mac hosts devices for other machines but may lock its screen or sleep its display',
      ...report,
    },
  ];
}

function desktopAuthorityFindings(setup: ServerSetup): Finding[] {
  const local = setup.local;
  if (!local || local.desktopApi >= DESKTOP_API) return [];
  const owner = setup.servers.find((server) => local.port !== null && server.port === local.port);
  if (!owner || owner.kind === 'desktop' || owner.kind === 'share') return [];
  return [
    {
      code: 'server-desktop-authority',
      level: 'cost',
      title: "The stim-server on this Stim home's socket is too old for Desktop actions",
      detail: `${describeServer(owner)} runs ${local.version} without Stim Desktop's API ${DESKTOP_API}, so Stim Desktop reads from it but refuses to run actions through it (start, stop, reload, setup fixes).`,
      fix:
        owner.kind === 'service'
          ? `Run \`stim engine update\` to move it past ${local.version}.`
          : `Stop pid ${owner.pid} and start a newer \`stim serve\`, or install it as a service with \`stim service install\`.`,
    },
  ];
}

export function serverSetupFindings(setup: ServerSetup): Finding[] {
  return [
    ...multipleFindings(setup),
    ...serviceStateFindings(setup),
    ...staleFindings(setup),
    ...killModeFindings(setup),
    ...versionFindings(setup),
    ...homeFindings(setup),
    ...desktopAuthorityFindings(setup),
    ...leftoverFindings(setup),
    ...keepAwakeFindings(setup),
    ...screenLockFindings(setup),
  ];
}
