import { appleServicesLines } from '../apple-services.ts';
import { maintenanceStatus, maintenanceLines } from '../stimd/passes/status.ts';
import { probeDaemonAnswer, stuckStimdRemedy, withAnswer } from '../daemon/answering.ts';
import {
  crashLines,
  daemonLine,
  daemonStatus,
  lastActionLine,
  unverifiedLines,
  sandboxLines,
  waitingLines,
} from '../daemon/status.ts';
import {
  createRefreshScheduler,
  WATCH_DEBOUNCE_MS,
  WATCH_ANSWER_INTERVAL_MS,
  WATCH_FALLBACK_MS,
  WATCH_LIGHT_INTERVAL_MS,
  WATCH_MACHINE_INTERVAL_MS,
  WATCH_TABLES_INTERVAL_MS,
  watchChangeKey,
  watchPayload,
  watchStatusSources,
} from '../status-watch.ts';
import type { StatusSources } from '../status-watch.ts';
import { watchStdoutReader } from '../stdout-reader.ts';
import { endStreamOnSwitch } from '../daemon/engine-switch.ts';
import { iosStatusName, liveProbes, readStatus, refreshLightFacts, type StatusSnapshot } from '../status-read.ts';
import chalk from 'chalk';
import { statSync } from 'fs';
import { totalmem, userInfo } from 'os';
import { join, relative } from 'path';
import { quotedPath } from '@stim-cli/core';
import { defineOp, type Op } from '../cli/define-op.ts';
import { admissionLimits, getConfigDir, loadConfig } from '../workspace/config.ts';
import { getExecutor } from '../exec.ts';
import { describeMetroLastStop } from '../stimd/metro/stop-cause.ts';
import { PLUGIN_PROJECT_ID } from '../integrations/plugin-projects.ts';
import { projectPluginAt, projectRegistry } from '../integrations/projects.ts';
import { detectIsExpo, findServerWorkspace, projectShortcut } from '../workspace/project.ts';
import { buildStatusLine } from '../engine/build-progress.ts';
import { formatBytes, formatSize, volumeRootFor } from '../fs-util.ts';
import { formatDuration, formatLongDuration, plural, refuseNoProject } from '../command-output.ts';
import { currentOnly } from '../status-current.ts';
import {
  withDerivedFacts,
  withGitChip,
  type AgentSession,
  type DeviceAppProcess,
  type DeviceIdleShutdownRecord,
  type LastBuildReport,
  type ProjectRecord,
  type StatusPayload,
  type TestRunEntry,
  archiveRoot,
  readArchives,
  type ArchivedWorkspace,
  readDaemonSnapshot,
  type DaemonSnapshot,
  DEVICE_METRO_IDLE_STOP_REASON,
  DEVICE_RECLAIM_REASON,
  loadPerCore,
  maxLoadPerCore,
  storageStatus,
  checkStorage,
  watchStorage,
} from '@stim-cli/core/state';
import { type DeviceActivity } from '../devices/activity.ts';
import {
  activityLabel,
  capacity,
  capacityLoad,
  loadLine,
  deviceLeaseLines,
  diskLine,
  gitSummaryText,
  parseDfFree,
  poolLine,
  remoteDeviceLine,
  slotUsageLines,
  tightVolumes,
} from '../status.ts';
import { createStatusMeasurer, type StatusMeasurer } from '../status-measures.ts';
import { isBootedParked, parkedMaxSetting, POOL_SETTING_REMEDY, readParked } from '../devices/sim-pool.ts';
import type { EnvironmentState, VolumeInfo, WorktreeFacts } from '../status.ts';
import { physicalDeviceLine } from '../physical-devices.ts';
import { hostedAgentLine } from '../hosted-names.ts';

function iosStatusLines(record: EnvironmentState['ios'], slotLabel: string): string[] {
  const out: string[] = [];
  const host = record?.udid ? record.host : undefined;
  const iosDevices: EnvironmentState['ios'][] = [
    record,
    ...(host
      ? [
          {
            host,
            name: host.device?.name ?? null,
            udid: '',
            owned: false,
            state: host.state ?? 'unverified',
          },
        ]
      : []),
  ];
  for (const ios of iosDevices) {
    if (!ios) continue;
    const booted = ios.state === 'Booted' ? chalk.green('booted') : chalk.dim(ios.state.toLowerCase());
    const owned = ios.owned ? chalk.dim(' (owned)') : '';
    out.push(
      `  ios${slotLabel}: ${chalk.cyan(iosStatusName(ios))} ${booted}${owned}${activitySuffix(ios.activity)}${appSuffix(ios.app)}${idleShutdownSuffix(ios.idleShutdown)}`,
    );
    if (!ios.udid && ios.host) out.push(chalk.dim(`    agent: ${hostedAgentLine(ios.host.agent, ios.host.machine)}`));
  }
  return out;
}

function androidStatusLines(record: EnvironmentState['android'], slotLabel: string): string[] {
  const out: string[] = [];
  if (record?.host && !record.serial) {
    const host = record.host;
    out.push(
      `  android${slotLabel}: ${chalk.cyan(`${host.device?.name ?? 'Android emulator'} on ${host.machine}${host.selected === 'auto' && host.reason ? ` (auto: ${host.reason})` : ''}`)} ${host.state ?? 'unverified'}`,
    );
  } else if (record) {
    const kind = record.physical ? chalk.dim('(physical)') : chalk.dim('(emulator)');
    const observed = record.state ? ` ${record.state}${record.serial ? ` (${record.serial})` : ''}` : '';
    out.push(
      `  android${slotLabel}: ${chalk.cyan(record.name)} ${kind}${observed}${record.owned ? chalk.dim(' (owned)') : ''}${activitySuffix(record.activity)}${appSuffix(record.app)}${idleShutdownSuffix(record.idleShutdown)}`,
    );
    if (record.host) {
      const host = record.host;
      out.push(
        `  android${slotLabel}: ${chalk.cyan(`${host.device?.name ?? 'Android emulator'} on ${host.machine}${host.selected === 'auto' && host.reason ? ` (auto: ${host.reason})` : ''}`)} ${host.state ?? 'unverified'}`,
      );
    }
  }
  if (record?.host) out.push(chalk.dim(`    agent: ${hostedAgentLine(record.host.agent, record.host.machine)}`));
  return out;
}

function appKind(path: string, isExpo: boolean | undefined): string {
  return (isExpo ?? detectIsExpo(path)) ? 'expo' : 'bare';
}

function pluginProject(path: string, bundleId: string | null | undefined): ReturnType<typeof projectPluginAt> {
  const plugin = projectPluginAt(path);
  if (!plugin) return null;
  const selected = [projectRegistry.selectIos(path), projectRegistry.selectAndroid(path)];
  if (selected.some((selection) => 'id' in selection && selection.id === PLUGIN_PROJECT_ID))
    return selected.every((selection) => 'problem' in selection || selection.id === PLUGIN_PROJECT_ID) ? plugin : null;
  return bundleId || projectRegistry.isMobileProject(path) ? null : plugin;
}

function appLine(path: string, { bundleId, isExpo }: ProjectRecord, state: EnvironmentState): string {
  const plugin = pluginProject(path, bundleId);
  const id =
    bundleId ??
    [state.ios, ...(state.slots ?? []).map((slot) => slot.ios)].find((ios) => ios?.host && !ios.udid && ios.app)?.app
      ?.id;
  return plugin
    ? `  project: ${plugin.name} (plugin ${plugin.package})${id ? `, app: ${id}` : ''}`
    : `  app: ${id ?? '?'} (${appKind(path, isExpo)})`;
}

function formatGb(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

function phaseMarker({ phase, warmStep, pathMissing }: EnvironmentState): string {
  if (pathMissing) return chalk.yellow(' [folder missing]');
  if (phase === 'warming') return chalk.cyan(` [warming: ${warmStep}]`);
  if (phase === 'ready') return chalk.green(' [ready]');
  return '';
}

const WATCH_GIT_MAX_AGE_MS = 60_000;

const statusOp: Op = defineOp({
  name: 'status',
  description: 'Show every environment on this machine: devices, ports, what is actually running, and anything stuck.',
  options: {
    json: { flags: '--json', description: 'print the state as JSON' },
    watch: { flags: '--watch', description: 'keep running and print the state again each time it changes' },
    fresh: {
      flags: '--fresh',
      description: "with --json, read the state now instead of answering from stimd's last snapshot",
    },
    current: {
      flags: '--current',
      description: 'show only the workspace this directory belongs to, beside the machine-wide sections',
    },
  },
  async run({ options }) {
    const json = Boolean(options.json);
    const current = Boolean(options.current);
    if (current && !currentWorkspace(process.cwd()))
      return refuseNoProject({ json }, noCurrentWorkspace(process.cwd()));
    if (options.watch) return watchStatus(json, current);
    watchStorage(1000);
    const [snapshot, daemonAnswer] = await Promise.all([
      readStatus({ probes: liveProbes({ sharedListing: true }) }),
      probeDaemonAnswer(daemonStatus()),
      checkStorage(),
    ]);
    for (const line of renderStatus({ ...snapshot, daemonAnswer }, json, undefined, undefined, current))
      console.log(line);
  },
});

function currentWorkspace(cwd: string): string | null {
  const root = findServerWorkspace(cwd)?.root ?? null;
  return root && loadConfig()?.projects?.[root] ? root : null;
}

function noCurrentWorkspace(cwd: string): { code: string; message: string; remedy: string } {
  return {
    code: 'STIM_NO_PROJECT',
    message: `No Stim workspace contains ${cwd}.`,
    remedy:
      'Run `stim status --current` from a workspace that `stim status` lists, run `stim start`, `stim ios` or `stim android` in this app first, or drop --current to see every workspace.',
  };
}

export default statusOp;

function timeIn(at: string, now: number): string {
  const since = Date.parse(at);
  return Number.isFinite(since) ? ` for ${formatLongDuration(Math.max(0, now - since))}` : '';
}

/** A source checkout whose installed dependencies maintenance deleted, so a worktree warm has none to copy. */
function sourceDependenciesLine(root: string, { at, dirs }: { at: string; dirs: string[] }): string {
  return `  source checkout: ${dirs.map((dir) => relative(root, dir) || dir).join(' and ')} deleted ${at}; worktree warm has nothing to copy until they are installed here`;
}

function serviceLines({ services = [] }: EnvironmentState): string[] {
  return services.map((service) => {
    const ports = Object.entries(service.ports)
      .map(([label, port]) => `${label} ${port}`)
      .join(', ');
    const label = service.running
      ? chalk.green('running')
      : chalk.dim(service.stoppedBy === 'idle' ? 'stopped idle; stim revive starts it' : 'stopped');
    const failure = service.teardownFailure ? chalk.yellow(`; teardown failed: ${service.teardownFailure}`) : '';
    return `  service ${service.name}: ${label}${ports ? chalk.dim(` (${ports})`) : ''}${failure}`;
  });
}

/** The workspace's stage and how long it has been in it: running, idle, dormant or stopped. */
function stageLine(state: EnvironmentState, snapshot: DaemonSnapshot | null, now: number): string {
  if (state.dormantStage) {
    const { at, deletedDevices, archived } = state.dormantStage;
    const back = deletedDevices.length
      ? 'the next `stim ios` or `stim android` creates a device'
      : `${state.metro?.idleStop ? '`stim revive`' : '`stim ios` or `stim android`'} resumes it`;
    return `  stage: dormant${timeIn(at, now)}; ${deletedDevices.length ? `deleted ${deletedDevices.join(', ')}` : 'no owned device deleted'}${archived ? '; logs archived' : ''}; ${back}`;
  }
  if (state.idleStage) {
    const { at, idleMinutes, freedBytes, freedPartial } = state.idleStage;
    const restore = state.metro?.idleStop ? '`stim revive`' : '`stim ios` or `stim android`';
    const freed =
      freedBytes || freedPartial
        ? `; freed ${formatSize({ bytes: freedBytes, ...(freedPartial ? { partial: true } : {}) })}`
        : '';
    return `  stage: idle${timeIn(at, now)}, after ${idleMinutes}m without activity${freed}; ${restore} resumes it`;
  }
  if (!state.live && state.build?.state !== 'running') return '  stage: stopped';
  const decision = snapshot?.workspaces.find((entry) => entry.path === state.path);
  const last = decision?.lastActivity;
  const at = Date.parse(last?.at ?? '');
  const activity =
    last && Number.isFinite(at)
      ? `; last activity ${formatLongDuration(Math.max(0, now - at))} ago (${last.basis})`
      : '';
  const kept = decision?.outcome === 'kept' && decision.detail ? `; the idle stage leaves it: ${decision.detail}` : '';
  return `  stage: running${activity}${kept}`;
}

function jsonEnvironments({
  states,
  labelOnlyRoots,
  projects,
  cwdRoot,
}: Pick<StatusSnapshot, 'states' | 'labelOnlyRoots' | 'projects' | 'cwdRoot'>): StatusPayload['environments'] {
  return states.map((state, i) =>
    withDerivedFacts({
      ...state,
      ...(labelOnlyRoots[i] ? { labelOnly: true as const } : {}),
      ...(cwdRoot !== null && projects[i]?.[0] === cwdRoot ? { current: true as const } : {}),
    }),
  );
}

function humanScope(
  { projects, cwdRoot, orphanWorktrees }: Pick<StatusSnapshot, 'projects' | 'cwdRoot' | 'orphanWorktrees'>,
  current: boolean,
): { entries: [number, StatusSnapshot['projects'][number]][]; orphanWorktrees: WorktreeFacts[] } {
  if (!current) return { entries: [...projects.entries()], orphanWorktrees };
  return { entries: [...projects.entries()].filter(([, [path]]) => path === cwdRoot), orphanWorktrees: [] };
}

function windowsStatusLine(windows: NonNullable<EnvironmentState['windows']>): string {
  const host = windows.host;
  const where = host ? ` on ${host.machine}${chalk.dim(` (session ${host.session})`)}` : '';
  const build = windows.build;
  const placement =
    build.buildMachine === undefined
      ? ''
      : `; build placement ${build.buildMachine}, built on ${build.builtOn ?? 'none'}`;
  return `  Windows ${windows.product}: ${windows.state}${where}; build ${build.state}${placement}`;
}

function linuxStatusLine(linux: NonNullable<EnvironmentState['linux']>): string {
  const host = linux.host;
  const where = host ? ` on ${host.machine}${chalk.dim(` (session ${host.session})`)}` : '';
  const build = linux.build;
  const placement =
    build.buildMachine === undefined
      ? ''
      : `; build placement ${build.buildMachine}, built on ${build.builtOn ?? 'none'}`;
  return `  Linux ${linux.product}: ${linux.state}${where}; build ${build.state}${placement}`;
}

function macosStatusLines(macos: NonNullable<EnvironmentState['macos']>): string[] {
  const host = macos.host;
  const where = host ? ` on ${host.machine} as ${host.bundleId}${chalk.dim(` (session ${host.session})`)}` : '';
  const build = macos.build;
  const placement =
    build.buildMachine === undefined
      ? ''
      : `; build placement ${build.buildMachine}, built on ${build.builtOn ?? 'none'}`;
  const lines = [`  macOS ${macos.product}: ${macos.state}${where}; build ${build.state}${placement}`];
  if (host) lines.push(chalk.dim(`    agent: ${hostedAgentLine(host.agent, host.machine)}`));
  return lines;
}

const storageLines = (storage = storageStatus()): string[] =>
  storage?.problem ? [chalk.yellow(`storage: ${storage.problem} (${storage.dir})`)] : [];

export function renderStatus(
  {
    archived,
    archivedUsage: usage,
    appleServices,
    projects,
    states,
    labelOnlyRoots,
    leases,
    leaseNow,
    orphanWorktrees,
    simsAvailable,
    simctlError,
    cwdRoot,
    machine,
    slotUsage,
    daemonAnswer,
    pendingDelete,
  }: StatusSnapshot,
  json: boolean,
  settle: (payload: StatusPayload) => StatusPayload = (payload) => payload,
  cwd: string = process.cwd(),
  current?: boolean,
): string[] {
  const out: string[] = [];
  const totalMemoryMb = Math.round(totalmem() / (1024 * 1024));
  const cap = {
    ...capacity(states, totalMemoryMb),
    ...slotUsage,
    load: capacityLoad(loadPerCore(), maxLoadPerCore(), null),
  };
  const pools = (['ios', 'android'] as const).map((platform) => {
    const { max, error } = parkedMaxSetting(platform);
    const records = readParked(platform);
    return {
      error,
      line: poolLine({
        platform,
        parked: records.length,
        booted: records.filter((record) => isBootedParked(record)).length,
        max,
      }),
    };
  });

  const maintenance = maintenanceStatus();
  if (pendingDelete) maintenance.pendingDelete = pendingDelete;
  const daemon = withAnswer(daemonStatus(), daemonAnswer);
  if (json) {
    const full = {
      environments: jsonEnvironments({ states, labelOnlyRoots, projects, cwdRoot }),
      archived,
      archivedUsage: usage,
      capacity: cap,
      deviceLeases: leases,
      unprovisionedWorktrees: orphanWorktrees.map(withGitChip),
      simctlAvailable: simsAvailable,
      machine,
      maintenance,
      appleServices,
      daemon,
      storage: storageStatus() ?? undefined,
    } satisfies StatusPayload;
    out.push(JSON.stringify(settle(current ? currentOnly(full) : full)));
    return out;
  }
  const shown = humanScope({ projects, cwdRoot, orphanWorktrees }, Boolean(current));

  const now = Date.now();
  const snapshot = daemon.running ? readDaemonSnapshot() : null;
  out.push(chalk.dim(daemonLine(daemon, now)));
  out.push(...storageLines());
  const remedy = stuckStimdRemedy(daemon, now);
  if (remedy) out.push(chalk.yellow(remedy));
  out.push(...sandboxLines(daemon).map((line) => chalk.yellow(line)));
  const lastAction = lastActionLine(daemon, now);
  if (lastAction) out.push(chalk.dim(lastAction));
  out.push(...waitingLines(daemon, now));
  out.push(...unverifiedLines(daemon, now).map((line) => chalk.yellow(line)));
  out.push(...crashLines(daemon).map((line) => chalk.yellow(line)));
  out.push(...appleServicesLines(appleServices));
  out.push(...maintenanceLines(maintenance).map((line) => chalk.dim(line)));
  if (usage.count) out.push(`Archived: ${plural(usage.count, 'workspace')}, ${formatBytes(usage.bytes)}`);

  if (projects.length === 0 && orphanWorktrees.length === 0) {
    out.push(chalk.dim('No projects registered.'));
    for (const pool of pools) {
      if (pool.error) out.push(chalk.yellow(`${pool.error} ${POOL_SETTING_REMEDY}`));
      if (pool.line) out.push(chalk.dim(pool.line));
    }
    for (const line of deviceLeaseLines(leases, leaseNow)) out.push(line);
    out.push(chalk.dim(loadLine(cap.load)));
    for (const line of slotUsageLines(cap, admissionLimits().derived)) out.push(chalk.dim(line));
    return out;
  }

  if (!simsAvailable) {
    out.push(chalk.yellow(`simctl could not be read (${simctlError}), so no iOS sim below could be checked.`));
  }

  for (const [i, [path, proj]] of shown.entries) {
    const state = states[i];
    if (!state) continue;
    const shortcut = projectShortcut(path, proj);
    const marker = path === cwdRoot ? chalk.bold.cyan(`* ${shortcut}`) : shortcut;
    out.push(`\n${marker}${phaseMarker(state)} ${chalk.dim(`(${path})`)}`);
    out.push(
      labelOnlyRoots[i]
        ? chalk.dim('  worktree root (holds the label; the app registers its own entry)')
        : chalk.dim(appLine(path, proj, state)),
    );

    if (!labelOnlyRoots[i]) out.push(chalk.dim(stageLine(state, snapshot, now)));
    if (!labelOnlyRoots[i] && state.sourceDependenciesCleared)
      out.push(chalk.dim(sourceDependenciesLine(state.path, state.sourceDependenciesCleared)));
    if (state.metro) {
      const label = state.metro.running
        ? chalk.green(`running (pid ${state.metro.pid})`)
        : state.metro.idleStop
          ? chalk.dim(
              `stopped (idle) after ${state.metro.idleStop.idleMinutes}m; \`stim revive\` restarts it and relaunches the app`,
            )
          : state.metro.lastStop
            ? chalk.dim(
                `not running${state.metro.lastStop.reason === 'vanished' ? '' : ` since ${state.metro.lastStop.at}`}; ${describeMetroLastStop(state.metro.lastStop)}`,
              )
            : chalk.dim('not running');
      out.push(`  metro: port ${state.metro.port} ${label}`);
      if (state.metro.tunnel) {
        const { provider, url } = state.metro.tunnel;
        out.push(`  tunnel: ${provider}${provider === 'tailscale' ? ' (tailnet-only)' : ''} ${url}`);
      }
    }
    out.push(...serviceLines(state));
    if (state.supervisor) {
      const health = state.supervisor.healthy ? chalk.green('healthy') : chalk.yellow('not answering');
      const mode = state.supervisor.mode ? chalk.dim(` (${state.supervisor.mode})`) : '';
      out.push(`  supervisor: pid ${state.supervisor.pid}${mode} ${health}`);
    }
    if (state.build) {
      const line = `  ${buildStatusLine(state.build, Date.now())}`;
      out.push(state.build.state === 'running' ? line : chalk.yellow(line));
    }
    out.push(...lastBuildsLines(state.lastBuilds));
    out.push(...testRunLines(state.tests));
    if (state.worktree?.git) out.push(chalk.dim(`  git: ${gitSummaryText(state.worktree.git)}`));
    for (const agent of state.agents ?? []) out.push(chalk.dim(`  agent: ${agentLine(agent)}`));
    if (state.logs) {
      const n = state.logs.errorsSinceMarker;
      const errs = n > 0 ? chalk.yellow(` (${n} error${n === 1 ? '' : 's'} since the last marker)`) : '';
      out.push(chalk.dim(`  logs: ${state.logs.dir}`) + errs);
    }
    for (const deviceState of [{ slot: 'default', ios: state.ios, android: state.android }, ...(state.slots ?? [])]) {
      const slotLabel = deviceState.slot === 'default' ? '' : ` [${deviceState.slot}]`;
      out.push(...iosStatusLines(deviceState.ios, slotLabel));
      out.push(...androidStatusLines(deviceState.android, slotLabel));
    }
    if (state.macos) out.push(...macosStatusLines(state.macos));
    if (state.windows) out.push(windowsStatusLine(state.windows));
    if (state.linux) out.push(linuxStatusLine(state.linux));
    if (state.apksim) out.push(`  APKSim ${state.apksim.serial} ${state.apksim.appId}: ${state.apksim.state}`);
    if (state.web) {
      const browser = state.web.running
        ? chalk.green(`running (pid ${state.web.pid}, DevTools ${state.web.cdpEndpoint})`)
        : chalk.dim('not running');
      const page = state.web.page;
      const failed = page?.state === 'failed' ? ` -- ${chalk.yellow(`page failed: ${page.error}`)}` : '';
      out.push(
        `  web: ${chalk.cyan(page?.url ?? state.web.url)} ${browser}${state.web.headless ? '' : chalk.dim(' (headed)')}${activitySuffix(state.web.activity)}${failed}`,
      );
    }
    for (const device of state.physicalDevices ?? []) out.push(`  ${physicalDeviceLine(device, leaseNow)}`);
    for (const remote of state.remoteDevices ?? []) out.push(`  ${remoteDeviceLine(remote)}`);
    for (const w of state.warnings) out.push(chalk.yellow(`  ! ${w}`));
    if (state.pathMissing)
      out.push(
        chalk.yellow(
          `  ! the folder is gone; run \`stim worktree remove ${quotedPath(path)}\` or \`stim gc\` to remove the entry`,
        ),
      );
    for (const note of state.issues.filter((issue) => issue.severity === 'info')) {
      out.push(chalk.dim(`  - ${note.message}`));
    }
  }

  for (const pool of pools) {
    if (pool.error) out.push(chalk.yellow(`\n${pool.error} ${POOL_SETTING_REMEDY}`));
    if (pool.line) out.push(chalk.dim(`\n${pool.line}`));
  }

  const leaseLines = deviceLeaseLines(leases, leaseNow);
  if (leaseLines.length) {
    out.push('');
    for (const line of leaseLines) out.push(line);
  }

  if (shown.orphanWorktrees.length) {
    out.push(chalk.dim(`\nWorktrees with no environment (${shown.orphanWorktrees.length}):`));
    for (const w of shown.orphanWorktrees) out.push(chalk.dim(`  ${orphanWorktreeLine(w)}`));
  }

  out.push(
    chalk.dim(
      machine?.memorySource === 'footprint'
        ? `\n${cap.liveCount} active environment(s) use ${formatGb(cap.committedMb)} of ${formatGb(cap.totalMemoryMb)}.`
        : `\n${cap.liveCount} active environment(s), roughly ${formatGb(cap.committedMb)} of ${formatGb(cap.totalMemoryMb)} committed.`,
    ),
  );
  out.push(chalk.dim(loadLine(cap.load)));
  for (const line of slotUsageLines(cap, admissionLimits().derived)) out.push(chalk.dim(line));
  const volumes = readVolumes(cwdRoot || cwd);
  const line = diskLine(volumes);
  if (line) {
    const tight = tightVolumes(volumes);
    if (tight.length) {
      const which = tight.map((v) => v.volume).join(' and ');
      out.push(
        chalk.yellow(
          `${line} A single iOS build can exhaust ${which} -- run \`stim gc\` before starting another environment.`,
        ),
      );
    } else {
      out.push(chalk.dim(line));
    }
  }
  if (cap.overCapacity) {
    out.push(
      chalk.yellow(
        'Over comfortable capacity. A machine that swaps is slower than one working in sequence -- release one before starting another.',
      ),
    );
  }
  return out;
}

function watchedPids({ roots, states }: StatusSnapshot): number[] {
  return [
    ...roots.flatMap((root) => [
      ...(root.supervisorPid ? [root.supervisorPid] : []),
      ...(root.build ? [root.build.pid] : []),
      ...root.browserPids,
      ...(root.macosPids ?? []),
    ]),
    ...states.flatMap((state) => (state.metro?.running && state.metro.pid ? [state.metro.pid] : [])),
  ];
}

export interface StatusWatch {
  /** Ends the watch as `StatusSources.stop` does, calling `released` once its children have ended. */
  stop(released?: () => void): void;
}

/**
 * Reads status now and again on every change until stopped, and calls `emit` with each new rendering: the JSON payload
 * with `json`, the human view otherwise. `emit` never sees the same rendering twice in a row. `cwd` stands for the
 * directory status runs in, which marks the current workspace.
 */
export function runStatusWatch({
  json,
  current = false,
  cwd = process.cwd(),
  emit,
  failed,
}: {
  json: boolean;
  current?: boolean;
  cwd?: string;
  emit: (text: string) => void;
  failed: (message: string) => void;
}): StatusWatch {
  watchStorage();
  let last: string | null = null;
  let lastPayload: StatusPayload | null = null;
  let archiveStamp: number | null = null;
  let archives: ArchivedWorkspace[] | undefined;
  let snapshot: StatusSnapshot | null = null;
  let sources: StatusSources | null = null;
  let tablesAt = 0;
  let machineDue = false;
  let answer: StatusSnapshot['daemonAnswer'] = {};
  let answerAt = 0;
  let probing = false;
  let stopped = false;
  const probeAnswer = () => {
    if (probing || Date.now() - answerAt < WATCH_ANSWER_INTERVAL_MS) return;
    probing = true;
    answerAt = Date.now();
    void probeDaemonAnswer(daemonStatus())
      .then((result) => {
        const changed = JSON.stringify(result) !== JSON.stringify(answer);
        answer = result;
        if (changed && !stopped) scheduler.trigger('light');
        return undefined;
      })
      .finally(() => {
        probing = false;
      });
  };
  const measurer: StatusMeasurer = createStatusMeasurer({ updated: () => scheduler.trigger('light') });
  const scheduler = createRefreshScheduler({
    debounceMs: WATCH_DEBOUNCE_MS,
    lightIntervalMs: WATCH_LIGHT_INTERVAL_MS,
    run: async (kind) => {
      let text: string;
      let payload = null as StatusPayload | null;
      try {
        const now = Date.now();
        if (kind === 'light' && snapshot) {
          const machine = json && machineDue;
          const tables = machine || now - tablesAt >= WATCH_TABLES_INTERVAL_MS;
          machineDue = false;
          await refreshLightFacts(snapshot, { tables, machine });
          if (tables) tablesAt = now;
        } else {
          let stamp: number | null = null;
          try {
            stamp = statSync(archiveRoot()).mtimeMs;
          } catch {}
          if (archives === undefined || stamp !== archiveStamp) {
            archives = readArchives();
            archiveStamp = stamp;
          }
          const first = snapshot === null;
          snapshot = await readStatus({
            git: first ? 'none' : 'all',
            cwd,
            probes: liveProbes({
              simctlListing: sources?.simulatorListing(),
              gitMaxAgeMs: WATCH_GIT_MAX_AGE_MS,
              archives,
            }),
          });
          tablesAt = now;
          machineDue = false;
          sources?.watchRepositories(snapshot.gitCommonDirs);
          sources?.watchProcesses(watchedPids(snapshot));
          if (first) scheduler.trigger('full', 0);
        }
        probeAnswer();
        snapshot.daemonAnswer = answer;
        measurer.schedule(snapshot.states, snapshot.worktrees);
        text = renderStatus(snapshot, json, (full) => (payload = watchPayload(lastPayload, full)), cwd, current).join(
          '\n',
        );
      } catch (error) {
        failed(String((error as Error)?.message || error));
        return;
      } finally {
        sources?.reconcile();
      }
      const key = json && payload ? watchChangeKey(payload) : text;
      if (key === last) return;
      last = key;
      lastPayload = payload;
      emit(text);
    },
  });
  const fallback = setInterval(() => scheduler.trigger('full'), WATCH_FALLBACK_MS);
  const machine = setInterval(() => {
    if (!json || !snapshot?.machine) return;
    machineDue = true;
    scheduler.trigger('light');
  }, WATCH_MACHINE_INTERVAL_MS);
  sources = watchStatusSources({
    home: getConfigDir(),
    deviceSet:
      process.platform === 'darwin'
        ? join(userInfo().homedir, 'Library', 'Developer', 'CoreSimulator', 'Devices')
        : null,
    onChange: (kind) => scheduler.trigger(kind),
  });
  scheduler.trigger('full', 0);
  return {
    stop(released) {
      stopped = true;
      measurer.stop();
      clearInterval(fallback);
      clearInterval(machine);
      scheduler.stop();
      sources?.stop(released);
    },
  };
}

async function watchStatus(json: boolean, current: boolean): Promise<void> {
  const finish = () => {
    stopReader();
    watch.stop();
    process.exit(0);
  };
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  const watch = runStatusWatch({
    json,
    current,
    emit: (text) => process.stdout.write(`${!json && process.stdout.isTTY ? '\x1b[2J\x1b[H' : ''}${text}\n`),
    failed: (message) => console.error(chalk.red(message)),
  });
  const stopReader = watchStdoutReader(finish);
  endStreamOnSwitch();
  await new Promise<never>(() => {});
}

function agentLine({ tool, title, sessionId, lastActiveAt }: AgentSession): string {
  const at = lastActiveAt ? `, active ${lastActiveAt}` : '';
  return `${tool === 'codex' ? 'Codex' : 'Claude Code'} ${title ? `"${title}"` : sessionId}${at}`;
}

function orphanWorktreeLine(w: WorktreeFacts): string {
  return `${w.path}${w.branch ? ` [${w.branch}]` : ''}${w.git ? ` -- ${gitSummaryText(w.git)}` : ''}`;
}

function lastBuildsLines(reports: EnvironmentState['lastBuilds']): string[] {
  const texts = Object.values(reports ?? {}).map(lastBuildText);
  return texts.length ? [chalk.dim(`  last build: ${texts.join(', ')}`)] : [];
}

function testRunLines(tests: EnvironmentState['tests']): string[] {
  if (!tests?.length) return [];
  const running = tests.filter((entry) => entry.status === 'running');
  if (running.length > 0) {
    return running.map((entry) => {
      const label = entry.kind ?? entry.runner ?? entry.command;
      const where = entry.placement === 'remote' && entry.machine ? ` on ${entry.machine}` : '';
      return `  test: ${label} ${chalk.cyan('running')}${where} ${chalk.dim(`(${entry.command})`)}`;
    });
  }
  const latest = tests[0];
  if (!latest) return [];
  return [chalk.dim(`  last test: ${testRunText(latest)}`)];
}

function testRunText(entry: TestRunEntry): string {
  const label = entry.kind ?? entry.runner ?? entry.command;
  const took = entry.durationMs === null ? '' : ` in ${formatDuration(entry.durationMs)}`;
  const where = entry.placement === 'remote' && entry.machine ? ` on ${entry.machine}` : '';
  const code = entry.status === 'failed' && entry.exitCode !== null ? ` (exit ${entry.exitCode})` : '';
  return `${label} ${entry.status}${code}${took}${where}`;
}

function lastBuildText(report: LastBuildReport): string {
  const source = report.cacheHit ? `${report.cacheHit} cache` : report.status === 'ok' ? 'compiled' : 'no cache hit';
  const took = report.durationMs === null ? '' : ` in ${formatDuration(report.durationMs)}`;
  const placement =
    report.buildMachine === undefined
      ? ''
      : `; build placement ${report.buildMachine}, built on ${report.builtOn ?? (report.cacheHit ? 'none (cache)' : 'none')}`;
  return `${report.platform} ${report.status === 'ok' ? source : `failed (${report.errorCode ?? 'error'}), ${source}`}${took}${placement}`;
}

function idleShutdownSuffix(record: DeviceIdleShutdownRecord | undefined): string {
  if (!record) return '';
  const why =
    record.reason === DEVICE_RECLAIM_REASON
      ? 'reclaimed for a waiting run after 2m idle'
      : record.reason === DEVICE_METRO_IDLE_STOP_REASON
        ? "with Metro's idle stop; idle.minutes"
        : 'idle.minutes';
  return chalk.dim(` -- shut down after ${record.idleMinutes}m idle at ${record.at} (${why})`);
}

function activitySuffix(activity: DeviceActivity | undefined): string {
  const label = activityLabel(activity, Date.now());
  return label ? ` -- ${activity?.state === 'driven' ? chalk.magenta(label) : chalk.dim(label)}` : '';
}

function appSuffix(app: DeviceAppProcess | undefined): string {
  if (!app) return '';
  if (app.state === 'running') return chalk.dim(` -- ${app.id} running`);
  if (app.state === 'stopped') return ` -- ${chalk.yellow(`${app.id} not running`)}`;
  return chalk.dim(` -- ${app.id} process unknown`);
}

export function readVolumes(projectPath: string): VolumeInfo[] {
  const roots = [...new Set(['/', volumeRootFor(getConfigDir()), volumeRootFor(projectPath)])];
  const volumes: VolumeInfo[] = [];
  for (const volume of roots) {
    const disk = parseDfFree(getExecutor().runFileQuiet('df', ['-k', volume], { timeoutMs: 5000 }));
    if (disk) volumes.push({ volume, disk });
  }
  return volumes;
}
