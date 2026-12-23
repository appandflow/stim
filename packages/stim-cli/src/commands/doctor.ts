import { nearestCargoDir } from '../engine/cargo-config.ts';
import { linkedWorktreeFindings } from '../diagnostics/doctor-worktrees.ts';
import { trashHealthFindings } from '../diagnostics/doctor-trash.ts';
import { gcMarkHealthFindings } from '../diagnostics/doctor-gc-marks.ts';
import { diskPacerFindings } from '../diagnostics/doctor-gc-pacer.ts';
import { checkHistoryHelper, packagedHistoryHelper } from '../fsevents-helper.ts';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  daemonNdjsonFile,
  daemonSnapshotFile,
  gcLogFile,
  machineSettingValue,
  readDaemonSnapshot,
  readDiscoveryCensusFile,
  readDiscoveryScanFile,
  type DaemonPressure,
  type DaemonStatus,
} from '@stim-cli/core/state';
import { clearCrashHold } from '../stimd/crash-hold.ts';
import { probeDaemonAnswer, unansweredFindings, withAnswer } from '../daemon/answering.ts';
import { daemonFindings, daemonLine, daemonStatus, lastActionLine } from '../daemon/status.ts';
import { discoverToolchain, projectNodeBin, projectNodePin, type ToolchainEntry } from '@stim-cli/core/toolchain';
import { nodePinScope } from '../fingerprint/git-index.ts';
import { maintenanceStatus, maintenanceLine } from '../stimd/passes/status.ts';
import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import { runProcessOperation, verifiedProjectPwd } from '../cli-operation.ts';
import { recordDoctorRun } from '../guide-status.ts';
import { projectRegistry } from '../integrations/projects.ts';
import type { ProjectRegistry } from '../integrations/project-registry.ts';
import type { ProjectDoctor } from '../integrations/project-doctor.ts';
import { getProject, loadConfig } from '../workspace/config.ts';
import { autoDiscoverEnabled, broadDiscoverRoots, missingDiscoverRoots } from '../workspace/discovery.ts';
import {
  AUTO_DISCOVER_ENV,
  autoDiscoverSuggestion,
  DISCOVER_ROOTS_KEY,
  discoveryLines,
  discoveryReport,
  type DiscoveryReport,
} from '../workspace/discovery-report.ts';
import {
  projectSettingsContextAsync,
  resolveAndroidLayout,
  settingValueAt,
  type ProjectSettingsContext,
  type SettingsObject,
} from '../workspace/settings.ts';
import { isScopedHome, type StimContext } from '@stim-cli/core';
import { readMachineSettings, type MachineSettings } from '../diagnostics/doctor-config.ts';
import { checkWorktreeStorageLayout, storageDirectoryFindings } from '../diagnostics/doctor-storage.ts';
import {
  iosRuntimeMatches,
  listAllIosSimsAsync,
  listIosRuntimesAsync,
  pickDefaultIosCreation,
} from '../devices/ios.ts';
import { offloadCheck } from '../offload/client.ts';
import { resolveDeviceType, resolveRuntime } from './ios/support.ts';
import {
  allowanceSearchPaths,
  applyClaudeAllowance,
  claudeLocalSettingsPath,
  detectHarness,
  missingAllowance,
  sandboxAllowance,
  sandboxBlocksSocket,
  sandboxFinding,
} from '../diagnostics/sandbox.ts';
import { androidImageDecision, runDoctor } from '../diagnostics/doctor.ts';
import { installSystemImage } from '../devices/android-image.ts';
import { detectXcodeMajorAsync } from '../engine/xcode.ts';
import type { DoctorPlatform, Finding } from '../diagnostics/doctor.ts';
import { phaseLine, plural, refuseNoProject } from '../command-output.ts';
import { noProjectRefusal } from '../workspace/project.ts';
import { compareStimVersions, inspectStimVersions, type StimVersionReport } from '../diagnostics/stim-installations.ts';
import { measureDisk, measureMemory } from '../daemon/measure.ts';
import { classifyPressure, diskThresholds } from '../daemon/pressure.ts';
import { inspectBuildMachines, type BuildMachinesInspection } from '../offload/build-machines.ts';
import { doctorIo, keyConfirmer, type GeneratedTickets } from '../offload/tailnet.ts';
import { confirmInTerminal } from './device-provision.ts';
import { claudeHooksFindings, repairClaudeHooks } from '../diagnostics/doctor-claude-hooks.ts';
import { inspectHostedAgentDriver } from '../device-host/agent-driver.ts';
import { readServerSetup } from '../diagnostics/server-setup-probe.ts';
import { isServerFinding, serverSetupFindings } from '../diagnostics/server-setup.ts';
import { serverNetworkFindings } from '../diagnostics/server-network.ts';
import { serverPermissionFindings } from '../diagnostics/server-permissions.ts';
import { serviceToolchainEntries, serviceToolchainFindings } from '../diagnostics/server-toolchain.ts';
import { configuredMachineNames, configuredMachines, inspectDeviceHostMachines } from '../device-host/machines.ts';
import { findStaleHomeJobs, removeStaleHomeJobs } from '../daemon/launchd-jobs.ts';
import { inspectWatchmanMemory, memorySweepIsScoped } from './gc/memory.ts';
import { memoryCulpritFindings, readMemoryCulpritsAsync } from '../memory-culprits.ts';
import {
  inspectNestedWorktrees,
  nestedWorktreeFinding,
  watchedCheckouts,
  writeIgnoreDirs,
} from '../diagnostics/doctor-watchman.ts';

interface DoctorOptions {
  json?: boolean;
  fix?: boolean;
  platform?: DoctorPlatform;
}

export function parseDoctorPlatform(value: string): DoctorPlatform {
  if (value === 'ios' || value === 'android') return value;
  throw new Error('expected one of: ios, android');
}

/**
 * The simulator runtime `stim ios` would build for here: the one `ios.runtime` names, else the workspace's own
 * simulator's, else the one it would create a simulator on.
 */
async function iosTargetRuntime(root: string, settings: SettingsObject | null): Promise<string | null> {
  if (!settings) return null;
  try {
    const runtimes = await listIosRuntimesAsync();
    const runtime = resolveRuntime(null, settings);
    if (runtime) return runtimes.find((each) => iosRuntimeMatches(each, runtime))?.identifier ?? null;
    const udid = getProject(root)?.platforms?.ios?.deviceUdid;
    const own =
      typeof udid === 'string' ? (await listAllIosSimsAsync()).find((device) => device.udid === udid)?.runtime : null;
    if (own) return own;
    const deviceType = resolveDeviceType(null, settings) ?? undefined;
    return pickDefaultIosCreation([], runtimes, { deviceType })?.runtimeId ?? null;
  } catch {
    return null;
  }
}

function shareSettings(settings: SettingsObject | null): {
  exposure: 'auto' | 'tailscale' | 'proxy';
  publicUrl: string | null;
} {
  const exposure = settingValueAt(settings, 'share.exposure');
  const publicUrl = settingValueAt(settings, 'share.publicUrl');
  return {
    exposure: exposure === 'tailscale' || exposure === 'proxy' ? exposure : 'auto',
    publicUrl: typeof publicUrl === 'string' && publicUrl ? publicUrl : null,
  };
}

function withoutUnhandledRejection<T>(started: Promise<T>): Promise<T> {
  started.catch(() => {});
  return started;
}

function doctorTarget(platform?: DoctorPlatform): string {
  if (platform === 'ios') return 'iOS';
  if (platform === 'android') return 'Android';
  return 'all platforms';
}

function stimVersionLines(report: StimVersionReport): string[] {
  const resolved = report.resolved
    ? `${report.resolved.version ?? 'unknown version'} at ${report.resolved.path}`
    : 'not found on PATH';
  const paths = `${report.installations.length} distinct PATH install${report.installations.length === 1 ? '' : 's'}`;
  const pathVersions = [...new Set(report.installations.map((entry) => entry.version).filter(Boolean))];
  const versions = pathVersions.length > 1 ? ` (${pathVersions.join(', ')})` : '';
  return [
    phaseLine('version', report.runningVersion),
    phaseLine('resolved', resolved),
    phaseLine('installs', paths + versions),
  ];
}

const OVERRIDES: Record<string, string> = {
  node: 'put another node first on PATH',
  JAVA_HOME: 'set JAVA_HOME',
  ANDROID_HOME: 'set ANDROID_HOME',
};

/**
 * Where the toolchain a process without a login shell, such as stim-server under Stim Desktop, finds each tool,
 * and the Node the project's dev server runs on.
 */
export interface ToolchainReport {
  entries: ToolchainEntry[];
  projectNode: {
    pin: string;
    spec: string;
    bin: string | null;
    version: string | null;
    match: 'exact' | 'major' | null;
  } | null;
  services?: Array<{ label: string; entries: ToolchainEntry[] }>;
}

export function toolchainReport(root: string, env: NodeJS.ProcessEnv = process.env): ToolchainReport {
  const { entries } = discoverToolchain(env);
  const scope = nodePinScope(root);
  const pin = projectNodePin(scope.root, undefined, scope.top);
  const pinned = pin ? projectNodeBin(scope.root, env, undefined, scope.top) : null;
  return {
    entries,
    projectNode: pin
      ? {
          pin: pin.file,
          spec: pin.spec,
          bin: pinned?.bin ?? null,
          version: pinned?.version ?? null,
          match: pinned?.match ?? null,
        }
      : null,
  };
}

function toolchainLine(entry: ToolchainEntry, name: string = entry.name): string {
  const where =
    entry.source === 'environment'
      ? 'from the environment'
      : entry.source === 'discovered'
        ? `found from ${entry.from ?? 'a standard location'}`
        : 'not found';
  const override = OVERRIDES[entry.name] ? `; ${OVERRIDES[entry.name]} to override` : '';
  return phaseLine(name, `${entry.value ?? 'unset'} (${where}${override})`);
}

function toolchainLines(report: ToolchainReport): string[] {
  const project = report.projectNode;
  return [
    ...report.entries.map((entry) => toolchainLine(entry)),
    ...(report.services ?? []).flatMap((service) =>
      service.entries.map((entry) => toolchainLine(entry, `${service.label} ${entry.name}`)),
    ),
    ...(project
      ? [
          phaseLine(
            'project node',
            !project.bin
              ? `${project.pin} pins ${project.spec}, which no nvm, fnm, Volta, asdf, mise or Homebrew install provides; Metro runs on the node on PATH`
              : project.match === 'major'
                ? `${project.version} at ${project.bin}, the newest installed Node of the major ${project.pin} pins and not older than ${project.spec}, since no install has ${project.spec}; Metro runs on it when the node on PATH does not fit the pin`
                : `${project.version} at ${project.bin}, which ${project.pin} pins (${project.spec}); Metro runs on it when the node on PATH does not satisfy the pin`,
          ),
        ]
      : []),
  ];
}

function canonicalOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const DISCOVERY_TITLE = 'Checkouts Stim does not fully manage';

function verdict(findings: readonly Finding[]): string {
  const costs = findings.filter((finding) => finding.level === 'cost');
  if (!costs.length) return `${findings.length} note(s)`;
  return `${costs.length} to fix: ${costs.map((finding) => finding.title).join('; ')}`;
}

function discoverySection(report: DiscoveryReport, env: NodeJS.ProcessEnv): string[] {
  const lines =
    report.scan.status === 'absent' && isScopedHome(env)
      ? ['A scoped Stim home never scans the home folder, so it lists nothing.']
      : discoveryLines(report, homedir());
  return lines.map((line) => (line ? `  ${line}` : line));
}

function discoveredPointer(report: DiscoveryReport): string[] {
  const checkouts = report.groups.reduce((sum, group) => sum + group.checkouts, 0);
  if (checkouts)
    return [
      phaseLine(
        'discovered',
        `the last census lists ${plural(checkouts, 'checkout')} Stim does not fully manage${report.rootsChangedSinceCensus ? ', from before a settings change' : ''}; \`stim doctor --discovered\` lists them`,
      ),
    ];
  return [report.scan.status, report.census].some((status) => status === 'unreadable' || status === 'unusable')
    ? [phaseLine('discovered', 'Stim cannot read what the home folder scan found; `stim doctor --discovered` says why')]
    : [];
}

function pressureLines(pressure: DaemonPressure | null): string[] {
  return pressure
    ? [phaseLine('pressure', `${pressure.level}${pressure.reasons.length ? `: ${pressure.reasons.join('; ')}` : ''}`)]
    : [];
}

async function inspectPressure(
  env: NodeJS.ProcessEnv,
): Promise<{ pressure: DaemonPressure | null; findings: Finding[] }> {
  const config = loadConfig();
  const { thresholds, error } = diskThresholds(config, env);
  if (error)
    return {
      pressure: null,
      findings: [
        {
          level: 'cost',
          title: 'A disk threshold setting is invalid',
          detail: error,
          fix: 'Fix the value with `stim settings set <key> <value>`, or unset the environment variable.',
        },
      ],
    };
  const [disk, memory] = await Promise.all([measureDisk(config), measureMemory()]);
  const pressure = classifyPressure({
    disk,
    memory,
    thresholds,
    previousWarningSince: readDaemonSnapshot()?.pressure?.memoryWarningSince ?? null,
    now: Date.now(),
  });
  if (pressure.level === 'normal') return { pressure, findings: [] };
  return {
    pressure,
    findings: [
      {
        level: pressure.disk === 'normal' ? 'note' : 'cost',
        title: `The pressure level is ${pressure.level}`,
        detail: `${pressure.reasons.join('; ')}. The stim-daemon runs its pressure ladder each tick until the level is back to normal: idle workspaces, parked devices, shared caches, dormant devices, then idle Gradle daemons and leftovers${pressure.disk === 'critical' ? ", and other tools' caches" : ''}. start, ios and android refuse with STIM_LOW_DISK only under disk.hardFloorGb.`,
        fix: 'Run `stim status` to see what it did, `stim gc --dry-run` to see what else Stim can reclaim, and free space outside Stim.',
      },
    ],
  };
}

export function doctorSuccessLines(
  platform: DoctorPlatform | undefined,
  stim: StimVersionReport,
  pressure: DaemonPressure | null = null,
  projectLines: string[] = [],
  toolchain: string[] = [],
): string[] {
  return [
    `Doctor (${doctorTarget(platform)})`,
    phaseLine('result', 'PASS'),
    phaseLine('findings', '0'),
    ...stimVersionLines(stim),
    ...pressureLines(pressure),
    ...(toolchain.length ? ['', 'Toolchain', ...toolchain] : []),
    '',
    'Shared',
    phaseLine('settings', 'every Stim setting type, machine config paths, companions and inert keys'),
    phaseLine('storage', 'temporary staging and build-cache volume placement'),
    ...projectLines,
  ];
}

export function shadowedStimFinding(report: StimVersionReport): Finding | null {
  if (!report.resolvedIsOlder || !report.resolved?.version || !report.highestVersion) return null;
  const newer = [
    ...((compareStimVersions(report.runningVersion, report.resolved.version) ?? 0) > 0
      ? [{ path: report.runningPath, version: report.runningVersion }]
      : []),
    ...report.installations.filter(
      (entry) => entry.version && (compareStimVersions(entry.version, report.resolved?.version ?? '') ?? 0) > 0,
    ),
  ].find((entry) => entry.version === report.highestVersion);
  const newerLocation = newer?.path ? ` at ${newer.path}` : '';
  return {
    level: 'cost',
    title: 'The Stim resolved from PATH is older than another installation',
    detail: `${report.resolved.path} reports ${report.resolved.version}, while ${report.highestVersion} is also installed${newerLocation}. A shell command named stim uses the first executable on PATH, so newer commands and fixes can appear to be missing.`,
    fix: `Update or remove ${report.resolved.path}, or put the ${report.highestVersion} installation earlier on PATH. Then run \`stim doctor\` again.`,
  };
}

/**
 * Status goes to stderr so `--json --fix` still prints one parseable payload
 * on stdout, and the report that follows shows what the write left.
 */
export function applySandboxFix(
  settingsRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  note: (message: string) => void = console.error,
  socketBlocked = false,
  platform: NodeJS.Platform = process.platform,
): 0 | 1 {
  const harness = detectHarness(env);
  if (harness === 'claude-code' && platform === 'linux' && socketBlocked) {
    note(chalk.yellow('Claude Code on Linux cannot allow a single Unix socket path. Run Stim outside the sandbox.'));
    return 1;
  }
  if (harness === 'codex') {
    note(chalk.yellow('Nothing to apply under Codex.'));
    note(
      chalk.dim(
        'Its sandbox is one setting, `sandbox_mode`, with no per-path allowance: the only value that clears Stim is `danger-full-access`, which turns the sandbox off rather than allowing these four. Run Stim with the sandbox off instead, or set it yourself.',
      ),
    );
    return 1;
  }
  if (harness !== 'claude-code') {
    note(chalk.dim('No sandboxing harness detected, so there is nothing to apply.'));
    return 0;
  }

  const stimHome = env.STIM_HOME || '~/.stim';
  const target = claudeLocalSettingsPath(settingsRoot);
  const missing = missingAllowance(
    allowanceSearchPaths(settingsRoot, env.HOME ?? env.USERPROFILE),
    stimHome,
    undefined,
    undefined,
    env,
  );
  if (missing.length === 0) {
    note(chalk.green('Stim is already allowed through this sandbox. Nothing to apply.'));
    return 0;
  }

  const result = applyClaudeAllowance(target, sandboxAllowance(stimHome, undefined, env));
  if (result.status === 'refused') {
    note(chalk.red(result.reason));
    note(chalk.dim(`Nothing was written. Add ${missing.join(', ')} by hand.`));
    return 1;
  }
  note(chalk.green(`${result.status === 'created' ? 'Wrote' : 'Updated'} ${target}`));
  note(
    chalk.dim(
      "Added writes to Stim's state directory, the simulator XPC service, stimd's socket, and local port binding. Claude Code reads project settings from the directory a session starts in, so this file only counts for sessions rooted there. Restart the session for it to take effect.",
    ),
  );
  return 0;
}

interface PreparedDoctor {
  settingsContext: ProjectSettingsContext;
  machineSettings: MachineSettings;
  settings: SettingsObject | null;
  selected: ReturnType<ProjectRegistry['selectDoctor']>;
  doctors: ProjectDoctor[];
}

async function prepareDoctor(
  root: string,
  platform: DoctorPlatform | undefined,
  registry: Pick<ProjectRegistry, 'selectDoctor'>,
  operation?: StimContext,
  lexicalStart: string | null | undefined = operation?.projectRoot,
  withoutModules = false,
): Promise<PreparedDoctor> {
  const settingsContext = await projectSettingsContextAsync(root, undefined, {
    env: operation?.env ?? process.env,
    signal: operation?.signal,
  });
  const machineSettings = readMachineSettings(settingsContext);
  const settings = machineSettings.corrupt ? null : machineSettings.settings;
  const selected = registry.selectDoctor(root, platform, lexicalStart);
  const doctors = await selected.load(withoutModules);
  return { settingsContext, machineSettings, settings, selected, doctors };
}

export interface DoctorReport {
  project: string;
  platform: DoctorPlatform | null;
  stim: StimVersionReport;
  pressure: DaemonPressure | null;
  /** @internal Carries no compatibility: the maintenance state, as `status --json` prints it. */
  maintenance: ReturnType<typeof maintenanceStatus> & { logPath: string };
  /** @internal Carries no compatibility: the stim-daemon state, as `status --json` prints it. */
  daemon: DaemonStatus & { logPath: string };
  /**
   * @internal Carries no compatibility: what the last home folder scan found that Stim does not fully manage, grouped
   * by folder with the size of the build output, from the daemon's cached result.
   */
  discovery: DiscoveryReport;
  remoteMachines: Array<BuildMachinesInspection['machines'][number] & { priority?: number; name?: string }>;
  deviceHosts: Array<
    Awaited<ReturnType<typeof inspectDeviceHostMachines>>['machines'][number] & { priority?: number; name?: string }
  >;
  toolchain: ToolchainReport | null;
  findings: Finding[];
}

async function repairDoctorProject(
  root: string,
  platform: DoctorPlatform | undefined,
  prepared: PreparedDoctor,
  env: NodeJS.ProcessEnv,
  note: (message: string) => void,
  operation?: StimContext,
  source: {
    confirm: ((question: string) => Promise<boolean>) | null;
    host: NodeJS.Platform;
    operation?: StimContext;
  } = { confirm: null, host: process.platform },
): Promise<0 | 1> {
  const { settingsContext, settings, doctors } = prepared;
  const signal = operation?.signal;
  const settingsRoot = settingsContext.repoRoot ?? root;
  let exitCode: 0 | 1 = 0;
  signal?.throwIfAborted();
  const socketBlocked = detectHarness(env) !== null && (await sandboxBlocksSocket(undefined, env));
  if (
    sandboxFinding(settingsRoot, {
      env,
      home: env.HOME ?? env.USERPROFILE,
      stimHome: env.STIM_HOME,
      socketBlocked,
      platform: source.host,
    })
  ) {
    exitCode = applySandboxFix(settingsRoot, env, note, socketBlocked, source.host);
  }
  for (const doctor of doctors) {
    signal?.throwIfAborted();
    if (!doctor.repair) continue;
    try {
      const repair = await doctor.repair(platform, settings, settingsContext.repoRoot, operation);
      signal?.throwIfAborted();
      for (const path of repair.removed) note(phaseLine('cache', `removed ${path}; next build reconfigures`));
      for (const { path, reason } of repair.refused) note(phaseLine('cache', `kept ${path}: ${reason}`));
      if (repair.refused.length > 0) exitCode = 1;
    } catch (error) {
      if (
        error instanceof Error &&
        ('reportCleanup' in error || ('code' in error && error.code === 'STIM_CLAIM_UNAVAILABLE'))
      )
        throw error;
      signal?.throwIfAborted();
      note(phaseLine('cache', `Project repair failed: ${(error as Error).message}`));
      exitCode = 1;
    }
  }
  const image =
    settings &&
    androidImageDecision(
      platform,
      resolveAndroidLayout(settings, root, settingsContext.repoRoot ?? root),
      settings,
      env,
    );
  if (image?.kind === 'install') {
    const installed = await installSystemImage({
      pkg: image.pkg,
      env,
      signal,
      note: (line) => note(phaseLine('image', line)),
    });
    signal?.throwIfAborted();
    if (!installed.ok) {
      note(phaseLine('image', `${installed.message} ${installed.remedy}`));
      exitCode = 1;
    } else if (installed.installed) note(phaseLine('image', `installed ${image.pkg}`));
  }
  if (source.host === 'darwin')
    for (const { label, home } of await removeStaleHomeJobs())
      note(phaseLine('launchd', `removed ${label}: ${home} no longer exists`));
  const nestedToFix = await inspectNestedWorktrees(root);
  signal?.throwIfAborted();
  const watchedToFix = await watchedCheckouts(nestedToFix.map((entry) => entry.checkout));
  for (const entry of nestedToFix) {
    signal?.throwIfAborted();
    let result: ReturnType<typeof writeIgnoreDirs>;
    try {
      result = writeIgnoreDirs(entry);
    } catch (error) {
      result = {
        status: 'refused',
        reason: `${entry.configPath} could not be written: ${(error as Error).message}`,
      };
    }
    if (result.status === 'refused') {
      note(phaseLine('checkout', `kept ${result.reason}; add ${entry.add.join(', ')} to ignore_dirs by hand`));
      exitCode = 1;
    } else {
      note(phaseLine('checkout', `${result.status} ${entry.configPath}: ignore_dirs ${entry.add.join(', ')}`));
      if (watchedToFix.has(entry.checkout))
        note(
          phaseLine(
            'checkout',
            `Watchman watches ${entry.checkout} and reads the file only when it adds a root: run \`watchman watch-del ${entry.checkout}\`, then restart watchman to free its memory`,
          ),
        );
    }
  }
  try {
    await repairClaudeHooks({ root, env, confirm: source.confirm, note });
  } catch (error) {
    note(
      phaseLine('claude', `Claude Code hooks repair failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    exitCode = 1;
  }
  const sourceOperation = operation ?? source.operation;
  for (const doctor of doctors) {
    if (!doctor.repairSource || !sourceOperation) continue;
    signal?.throwIfAborted();
    try {
      const failed = await doctor.repairSource({
        platform,
        settings,
        host: source.host,
        operation: sourceOperation,
        confirm: source.confirm,
        note,
      });
      if (failed) exitCode = 1;
    } catch (error) {
      if (
        error instanceof Error &&
        ('reportCleanup' in error || ('code' in error && error.code === 'STIM_CLAIM_UNAVAILABLE'))
      )
        throw error;
      signal?.throwIfAborted();
      note(
        phaseLine('source', `Source checkout repair failed: ${error instanceof Error ? error.message : String(error)}`),
      );
      exitCode = 1;
    }
  }
  return exitCode;
}

export async function repairDoctorReport(
  operation: StimContext,
  platform: DoctorPlatform | undefined,
  version: string,
  beforeRepair?: (workspace: string) => void,
  lexicalStart?: string | null,
): Promise<{ report: DoctorReport; exitCode: 0 | 1 }> {
  const root = projectRegistry.findProjectRoot(
    operation.projectRoot,
    platform === 'android' ? undefined : lexicalStart,
  );
  if (!root) {
    const refusal = noProjectRefusal(operation.projectRoot);
    throw Object.assign(new Error(refusal.message), refusal);
  }
  beforeRepair?.(root);
  operation.signal.throwIfAborted();
  const prepared = await prepareDoctor(root, platform, projectRegistry, operation, lexicalStart);
  const exitCode = await repairDoctorProject(
    root,
    platform,
    prepared,
    operation.env,
    (message) => operation.output('stderr', `${message}\n`),
    operation,
  );
  operation.signal.throwIfAborted();
  const report = await assembleDoctorReport(
    root,
    { platform, fix: true },
    version,
    prepared,
    (runningVersion) =>
      inspectStimVersions(runningVersion, { operation, cwd: root, env: operation.env, runningPath: '' }),
    process.platform,
    operation,
  );
  return { report, exitCode };
}

function withPriority<T extends { machine: string }>(machines: T[]): Array<T & { priority?: number; name?: string }> {
  const order = configuredMachines() ?? [];
  const names = configuredMachineNames();
  return machines.map((each) => {
    const at = order.indexOf(each.machine);
    const name = names.get(each.machine);
    return at < 0 ? each : { ...each, priority: at + 1, ...(name === undefined ? {} : { name }) };
  });
}

export async function readDoctorReport(
  operation: StimContext,
  platform: DoctorPlatform | undefined,
  version: string,
  requestAccess = false,
  lexicalStart?: string | null,
): Promise<DoctorReport> {
  const found =
    projectRegistry.findProjectRoot(operation.projectRoot, platform === 'android' ? undefined : lexicalStart) ??
    nearestCargoDir(operation.projectRoot);
  if (!found) {
    const refusal = noProjectRefusal(operation.projectRoot);
    throw Object.assign(new Error(refusal.message), refusal);
  }
  const root = found;
  // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a machine-access request leaves the module unloaded
  const prepared = await prepareDoctor(root, platform, projectRegistry, operation, lexicalStart, requestAccess);
  return assembleDoctorReport(
    root,
    { platform, fix: requestAccess },
    version,
    prepared,
    (runningVersion) =>
      inspectStimVersions(runningVersion, {
        operation,
        cwd: root,
        env: operation.env,
        runningPath: '',
      }),
    process.platform,
    operation,
  );
}

async function assembleDoctorReport(
  root: string,
  opts: DoctorOptions,
  version: string,
  prepared: PreparedDoctor,
  inspectVersions: (version: string) => StimVersionReport | Promise<StimVersionReport>,
  host: NodeJS.Platform,
  operation?: StimContext,
  interactive = false,
): Promise<DoctorReport> {
  const { settingsContext, machineSettings, settings, selected, doctors } = prepared;
  const env = operation?.env ?? process.env;
  const io = doctorIo(operation);
  const worktrees = withoutUnhandledRejection(linkedWorktreeFindings(root, operation));
  const stim = await inspectVersions(version);

  const { findings, context } = await runDoctor(
    root,
    {
      xcodeMajor: selected.platforms.includes('ios') && host === 'darwin' ? await detectXcodeMajorAsync() : null,
      platform: opts.platform,
      platforms: selected.platforms,
      host,
      machineSettings,
      repoRoot: settingsContext.repoRoot,
      remoteEnv: env,
      operation,
      tailnetStatus: io.status,
    },
    doctors.map((doctor) => doctor.inspect),
  );
  findings.unshift(...(await checkWorktreeStorageLayout(context)));
  findings.push(...(await claudeHooksFindings(root, env, operation)));
  if (
    selected.problem &&
    !(
      selected.problem.kind === 'not-an-app' &&
      !selected.problem.unsupported &&
      !opts.platform &&
      nearestCargoDir(root)
    )
  )
    findings.unshift({
      level: selected.problem.unsupported ? 'note' : 'cost',
      ...(selected.problem.kind === 'not-an-app' ? { code: 'not-an-app' } : {}),
      title:
        selected.problem.kind === 'unreadable'
          ? 'The project could not be read'
          : 'This directory has no supported app for this operation',
      detail: selected.problem.message,
      fix: selected.problem.remedy,
    });
  for (const doctor of doctors) {
    if (doctor.inspectAsync) findings.push(...(await doctor.inspectAsync(context)));
  }

  if (detectHarness(env)) {
    const sandbox = sandboxFinding(settingsContext.repoRoot ?? root, {
      env,
      home: env.HOME ?? env.USERPROFILE,
      stimHome: operation?.home ?? env.STIM_HOME,
      socketBlocked: await sandboxBlocksSocket(undefined, env),
    });
    if (sandbox) findings.push(sandbox);
  }

  if (process.platform === 'darwin') {
    const helper = packagedHistoryHelper();
    const checked = checkHistoryHelper(helper.binary, helper.sha256);
    if (!checked.ok && checked.kind === 'digest')
      findings.push({
        level: 'cost',
        title: 'FSEvents helper digest mismatch',
        detail: `${checked.reason}; filesystem history uses activity and mark TTLs instead.`,
        fix: 'Reinstall the Stim package. In a source checkout, run node scripts/fetch-fsevents.mjs.',
      });
  }
  const shadowed = shadowedStimFinding(stim);
  if (shadowed) findings.push(shadowed);

  findings.push(...(await storageDirectoryFindings()));
  const pressure = await inspectPressure(env);
  findings.push(...pressure.findings);
  const watchmanMemory = withoutUnhandledRejection(inspectWatchmanMemory(env, operation));
  const tickets: GeneratedTickets = new Map();
  const confirmKey = keyConfirmer(interactive ? confirmInTerminal : null);
  const deviceHosts = withoutUnhandledRejection(
    inspectDeviceHostMachines({ fix: opts.fix === true, version, tickets, operation, confirmKey }, io),
  );
  const nestedWorktrees = await inspectNestedWorktrees(root);
  const watched = withoutUnhandledRejection(watchedCheckouts(nestedWorktrees.map((entry) => entry.checkout)));
  const targetInspectors = doctors.flatMap((doctor) => {
    const inspect = doctor.offloadTargets?.(context, () => iosTargetRuntime(root, settings));
    return inspect ? [inspect] : [];
  });
  const remoteMachinesInspection = withoutUnhandledRejection(
    inspectBuildMachines(
      {
        fix: opts.fix === true,
        version,
        tickets,
        operation,
        confirmKey,
        check: targetInspectors.length
          ? offloadCheck(root, async () => (await Promise.all(targetInspectors.map((inspect) => inspect()))).flat())
          : null,
      },
      io,
    ),
  );

  const serverSetup = withoutUnhandledRejection(readServerSetup(version, shareSettings(settings)));
  const daemonAnswer = probeDaemonAnswer(daemonStatus(env));
  const watchman = await watchmanMemory;
  if (watchman) findings.push(watchman);
  if (!memorySweepIsScoped(env)) findings.push(...memoryCulpritFindings(await readMemoryCulpritsAsync()));
  const watchedRoots = await watched;
  for (const entry of nestedWorktrees) findings.push(nestedWorktreeFinding(entry, watchedRoots.has(entry.checkout)));
  const remoteMachines = await remoteMachinesInspection;
  findings.push(...remoteMachines.findings);
  const deviceHostMachines = await deviceHosts;
  const reported = new Set(remoteMachines.findings.map((each) => each.title));
  findings.push(...deviceHostMachines.findings.filter((each) => !reported.has(each.title)));
  const agentDriver = inspectHostedAgentDriver();
  if (agentDriver) findings.push(agentDriver);
  findings.push(...(await (await import('../plugin-refs.ts')).pluginRefFindings(prepared.settingsContext)));
  const setup = await serverSetup;
  if (setup)
    findings.push(
      ...serverSetupFindings(setup),
      ...serverNetworkFindings(setup),
      ...serviceToolchainFindings(setup),
      ...serverPermissionFindings(setup),
    );

  const toolchain = host === 'darwin' ? toolchainReport(root, env) : null;
  if (toolchain && setup?.services.length) {
    toolchain.services = setup.services.map(({ label, installed }) => ({
      label,
      entries: serviceToolchainEntries(installed, homedir()),
    }));
  }
  const staleJobs = host === 'darwin' ? await findStaleHomeJobs(Date.now() + 3000) : [];
  if (staleJobs.length)
    findings.push({
      level: 'note',
      title: 'launchd holds stimd jobs of Stim homes that no longer exist',
      detail: `${staleJobs.length} stopped ${staleJobs.length === 1 ? 'job names a' : 'jobs name'} Stim home${staleJobs.length === 1 ? '' : 's'} that ${staleJobs.length === 1 ? 'is' : 'are'} gone, such as ${staleJobs[0]?.label} (${staleJobs[0]?.home}). They stay registered until the login session ends.`,
      fix: 'Run `stim doctor --fix` to remove them; it never touches a running job or one whose home exists.',
    });
  const maintenance = maintenanceStatus(env);
  const answer = await daemonAnswer;
  const decidedAt = Date.now();
  const answered = withAnswer(daemonStatus(env), answer);
  findings.push(
    ...daemonFindings(answered, { probed: true, now: decidedAt }),
    ...gcMarkHealthFindings(answered, decidedAt),
    ...diskPacerFindings(answered, decidedAt),
    ...(await worktrees),
    ...(await trashHealthFindings(decidedAt, operation?.signal)),
  );
  const silent = unansweredFindings(answered, decidedAt);
  const missingRoots = missingDiscoverRoots(loadConfig(), env);
  if (missingRoots.length)
    findings.push({
      level: 'note',
      title: 'maintenance.managedFolders names paths that are not folders',
      detail: `${missingRoots.join(', ')} ${missingRoots.length === 1 ? 'is' : 'are'} missing or not a folder, so nothing is discovered there.`,
      fix: 'Correct the list with `stim settings set maintenance.managedFolders <json array> --scope machine`.',
    });
  const broadRoots = broadDiscoverRoots(loadConfig(), env);
  if (broadRoots.length)
    findings.push({
      level: 'note',
      title: 'maintenance.managedFolders names folders that are too broad',
      detail: `${broadRoots.join(', ')} resolve${broadRoots.length === 1 ? 's' : ''} to the home folder, a folder holding it or the filesystem root, so nothing is discovered there.`,
      fix: 'Name folders below the home folder, such as ~/Developer.',
    });
  const rootsSetting = machineSettingValue(DISCOVER_ROOTS_KEY, { config: loadConfig(), env });
  const autoDiscover = autoDiscoverEnabled(loadConfig(), env);
  const discovery = discoveryReport({
    scan: readDiscoveryScanFile(),
    census: readDiscoveryCensusFile(),
    setting: rootsSetting,
    autoDiscover,
    home: homedir(),
    canonical: canonicalOrSelf,
  });
  const override = env[AUTO_DISCOVER_ENV];
  const suggestion = autoDiscoverSuggestion(
    discovery,
    rootsSetting,
    autoDiscover,
    homedir(),
    override === undefined || override === '' ? null : override,
  );
  if (suggestion)
    findings.push({
      code: 'auto-discover-suggested',
      level: 'note',
      title: 'Checkouts Stim does not manage hold a lot of build output',
      ...suggestion,
    });
  findings.push(...silent);
  return {
    project: root,
    platform: opts.platform ?? null,
    stim,
    pressure: pressure.pressure,
    maintenance: { ...maintenance, logPath: gcLogFile() },
    daemon: { ...answered, logPath: daemonNdjsonFile() },
    discovery,
    remoteMachines: withPriority(remoteMachines.machines),
    deviceHosts: withPriority(deviceHostMachines.machines),
    toolchain,
    findings,
  };
}

export function doctorOp(
  inspectVersions: (version: string) => StimVersionReport | Promise<StimVersionReport> = inspectStimVersions,
  host: NodeJS.Platform = process.platform,
  registry: Pick<ProjectRegistry, 'findProjectRoot' | 'selectDoctor'> = projectRegistry,
): Op {
  return defineOp({
    name: 'doctor',
    description:
      'Inspect the source checkout and report project state that can make native worktrees slow or invalid. The checkout is left untouched unless --fix is passed; --platform filters native findings. Each run in a supported native app is recorded in Stim state so guide can say when doctor is due.',
    options: {
      json: { flags: '--json', description: 'print the findings as JSON' },
      discovered: {
        flags: '--discovered',
        description:
          'also list the checkouts the daemon found that Stim does not fully manage, with the command that adds their folder; --json always carries them',
      },
      platform: {
        flags: '--platform <platform>',
        description: 'report shared findings plus only this native platform: ios or android',
        parse: parseDoctorPlatform,
      },
      fix: {
        flags: '--fix',
        description:
          'repair the sandbox allowance when the report names it, remove stopped stimd launchd jobs whose Stim home no longer exists (macOS), and stale Android .cxx configurations in a React Native or Expo checkout; install the Android system image stim android would install on its first emulator run; add linked worktrees nested in a checkout to its .watchmanconfig ignore_dirs; in a terminal, after asking about each step and its cost, bring the source checkout to a state worktrees can clone (reinstall a stale or missing dependency tree, run pod install --clean-install and, for a conflict with a gitignored Podfile.lock, pod update of only the named pods, and run the prebuild Stim has no current record of, without compiling, except for an unreadable record, which keeps the manual remedy in the report, and, where the checkout has a .claude folder or doctor runs in Claude Code, write the Claude Code worktree hooks that create and remove its worktrees with Stim); ask each remote machine in remote.machines for build and device-host approval. Stop native builds first. Generated CMake output must be ignored and untracked; custom launcher settings and source files are preserved.',
      },
    },
    run: async ({ options: opts, version }) => {
      const cwd = process.cwd();
      const lexicalStart = verifiedProjectPwd(cwd);
      const root =
        registry.findProjectRoot(cwd, opts.platform === 'android' ? undefined : lexicalStart) ??
        (opts.fix ? null : nearestCargoDir(cwd));
      if (!root) {
        refuseNoProject({ json: Boolean(opts.json) });
        return;
      }
      const prepared = await prepareDoctor(root, opts.platform, registry, undefined, lexicalStart);
      const { selected, doctors } = prepared;
      const finish = () => {
        recordDoctorRun(root, opts.platform, version, undefined, selected.platforms);
      };

      if (opts.fix) {
        const interactive = !opts.json && process.stdin.isTTY === true && process.stderr.isTTY === true;
        const { value: failed, interrupted } = await runProcessOperation(root, (operation) =>
          repairDoctorProject(root, opts.platform, prepared, process.env, console.error, undefined, {
            confirm: interactive ? confirmInTerminal : null,
            host,
            operation,
          }),
        );
        if (interrupted !== null) {
          process.exitCode = interrupted;
          return;
        }
        if (failed) process.exitCode = 1;
      }

      const interactive =
        opts.fix === true && !opts.json && process.stdin.isTTY === true && process.stderr.isTTY === true;
      const { value: report, interrupted } = await runProcessOperation(root, (operation) =>
        assembleDoctorReport(root, opts, version, prepared, inspectVersions, host, operation, interactive),
      );
      if (interrupted !== null) {
        process.exitCode = interrupted;
        return;
      }
      if (opts.fix && clearCrashHold()) console.error('stimd crash hold cleared; the next command starts stimd again.');
      const { stim, toolchain, maintenance, daemon } = report;
      const order = (configuredMachines() ?? []).map((machine, at) => `${at + 1} ${machine}`);
      const maintenanceLines = [
        ...(order.length
          ? [phaseLine('placement order', `${order.join(', ')} (first with room and load under its limit)`)]
          : []),
        phaseLine('daemon', daemonLine(daemon)),
        phaseLine('daemon snapshot', lastActionLine(daemon) ?? `${daemonSnapshotFile()}; no action yet`),
        phaseLine('daemon log', daemonNdjsonFile()),
        phaseLine('cleanup log', gcLogFile()),
        phaseLine('last pass', maintenanceLine(maintenance, false) ?? 'no pass has run yet'),
      ];
      if (opts.json) {
        console.log(JSON.stringify(report));
        finish();
        return;
      }
      const findings = opts.discovered
        ? report.findings
        : report.findings.filter((finding) => finding.code !== 'auto-discover-suggested');

      if (findings.length === 0) {
        const lines = [
          ...doctorSuccessLines(
            opts.platform,
            stim,
            report.pressure,
            doctors.flatMap((doctor) => doctor.successLines?.(opts.platform) ?? []),
            toolchain ? toolchainLines(toolchain) : [],
          ),
          ...maintenanceLines,
          ...(opts.discovered
            ? ['', DISCOVERY_TITLE, ...discoverySection(report.discovery, process.env)]
            : discoveredPointer(report.discovery)),
          '',
          `Doctor (${doctorTarget(opts.platform)}): PASS, 0 findings.`,
        ];
        for (const [index, line] of lines.entries()) {
          if (index === 1) console.log(chalk.green(line));
          else if (line && !line.startsWith('  ')) console.log(chalk.bold(line));
          else console.log(chalk.dim(line));
        }
        finish();
        return;
      }

      const ordered = findings.toSorted((a, b) => (a.level === b.level ? 0 : a.level === 'cost' ? -1 : 1));
      console.log(chalk.bold(`Doctor (${doctorTarget(opts.platform)})`));
      console.log(chalk.yellow(phaseLine('result', verdict(findings))));
      for (const line of [...stimVersionLines(stim), ...pressureLines(report.pressure), ...maintenanceLines])
        console.log(chalk.dim(line));
      if (toolchain) {
        console.log(chalk.bold('\nToolchain'));
        for (const line of toolchainLines(toolchain)) console.log(chalk.dim(line));
      }
      for (const f of ordered) {
        const tag =
          f.level !== 'cost'
            ? chalk.dim('note')
            : isServerFinding(f)
              ? chalk.yellow('problem')
              : chalk.yellow('costs time');
        console.log(`\n${tag}  ${chalk.bold(f.title)}`);
        console.log(`  ${f.detail}`);
        if (f.fix) console.log(chalk.dim(`  -> ${f.fix}`));
      }

      if (opts.discovered) {
        console.log(chalk.bold(`\n${DISCOVERY_TITLE}`));
        for (const line of discoverySection(report.discovery, process.env)) console.log(chalk.dim(line));
      } else for (const line of discoveredPointer(report.discovery)) console.log(chalk.dim(`\n${line}`));

      const projectCosts = findings.some((finding) => finding.level === 'cost' && !isServerFinding(finding));
      console.log(
        chalk.dim(
          `\n${findings.length} finding(s), ${verdict(findings)}.${projectCosts ? ' Fix relevant "costs time" findings before copying the source checkout into a native worktree.' : ''}${findings.some(isServerFinding) ? ' Doctor reports stim-server problems and never changes a server.' : ''}`,
        ),
      );
      finish();
    },
  });
}

const doctor: Op = doctorOp();

export default doctor;
