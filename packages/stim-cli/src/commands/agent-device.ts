import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { constants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import chalk from 'chalk';
import { AGENT_DEVICE_RETIRE_MS, resolveAgentDevice } from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import type { AgentDevicePlan, AgentDeviceRefusal } from '@stim-cli/agent-driver-agent-device/plan';
import { LOG_ROTATE_BYTES, withDirLockTransaction, workspaceId } from '@stim-cli/core';
import type { PresencePublishParams } from '@stim-cli/core/protocol';
import {
  agentEventFiles,
  agentActionGesture,
  agentSnapshotFile,
  macosAppState,
  parseAgentSnapshot,
  readAgentSnapshot,
  readMacosRecord,
  workspaceAgentDeviceDir,
  workspaceAgentDeviceWebDir,
  workspaceLogsDir,
  type ApkSimRecord,
} from '@stim-cli/core/state';
import { defineOp, type Op } from '../cli/define-op.ts';
import { phaseLine, quotedPath, refuseNoProject } from '../command-output.ts';
import { publishPresence } from '../daemon/client.ts';
import { projectAgentDeviceBin, resolveProjectSettings, settingValueAt } from '../workspace/settings.ts';
import { ownedApkSimSocket } from '../apksim/control.ts';
import { apkSimClosedByBack } from '../apksim/state.ts';
import { agentDeviceDaemon } from '../devices/activity.ts';
import { deviceSlotKey } from '../devices/device-slots.ts';
import { daemonEnv, remoteProfilePath } from '../engine/agent-device.ts';
import { androidAppProcess, iosAppProcess } from '../engine/app-install.ts';
import { getSessionArgs, inspectSessionForTeardown, remoteDaemonFrom } from '../engine/eas-simulator.ts';
import { connectionStatusArgs, parseConnectionStatus } from '../engine/devicerouter.ts';
import { resolveEasCliBin } from '../engine/remote-cache.ts';
import { getExecutor } from '../exec.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { liveWebRecord, readWebRecord } from '../web/state.ts';
import { getProject } from '../workspace/config.ts';
import { migrateWorkspaceAgentDeviceDir } from '../workspace/noindex-folders.ts';
import { findCommandWorkspaceAsync } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import {
  needsRevive,
  resolveWorkspaceDevices,
  reviveWorkspaceDevice,
  workspaceDevices,
  type WorkspaceDevice,
} from './workspace-device.ts';

export { needsRevive, workspaceDevices, type WorkspaceDevice };

interface EventsCursor {
  [path: string]: number;
}

function sizeOf(path: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    return fstatSync(fd).size;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function eventsCursor(stateDir: string): EventsCursor {
  return Object.fromEntries(agentEventFiles(stateDir).map((path) => [path, sizeOf(path)]));
}

/** The `action.recorded` details agent-device appended for `session` since `cursor`. */
export function recordedSince(
  stateDir: string,
  cursor: EventsCursor,
  session: string,
): { command: string; details: unknown }[] {
  const found: { command: string; details: unknown }[] = [];
  for (const path of agentEventFiles(stateDir)) {
    const start = cursor[path] ?? 0;
    const size = sizeOf(path);
    if (size <= start) continue;
    let fd: number | undefined;
    let text = '';
    try {
      fd = openSync(path, 'r');
      const buffer = Buffer.alloc(size - start);
      text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, start));
    } catch {
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    for (const line of text.split('\n')) {
      let event: { kind?: unknown; session?: unknown; command?: unknown; details?: unknown };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.kind === 'action.recorded' && event.session === session && typeof event.command === 'string')
        found.push({ command: event.command, details: event.details });
    }
  }
  return found;
}

function writeSnapshot(root: string, session: string, text: string): void {
  const tree = parseAgentSnapshot(text);
  if (!tree) return;
  const file = agentSnapshotFile(root, session);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(tree));
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
  }
}

const MIN_VERSION = [0, 21, 30] as const;
/** agent-device 0.21.47 is the first release whose web backend Stim verified attaching through AGENT_BROWSER_CDP. */
const WEB_MIN_VERSION = [0, 21, 47] as const;
const RECORD_WAIT_MS = 300;
const BACK_EXIT_WAIT_MS = 300;
const PUBLISH_TIMEOUT_MS = 1500;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
/** The terminal already sends SIGINT to agent-device, in the same foreground process group; Stim only outlives it. */
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const SESSION_LOST =
  /Error \(SESSION_NOT_FOUND\)|"code":\s*"SESSION_NOT_FOUND"|requires an active app session on the target device|No active proxy device lease for this session/;
const NO_AGENT_CONTROL = /has no agent control for this hosted session/;

function agentDeviceVersion(script: string | undefined, command: string): string | null {
  const file = script ? join(dirname(script), '..', 'package.json') : null;
  if (file) {
    try {
      const version = JSON.parse(readFileSync(file, 'utf8'))?.version;
      if (typeof version === 'string') return version;
    } catch {}
  }
  return getExecutor().runFileQuiet(command, ['--version'], { timeoutMs: 10_000 });
}

function versionAtLeast(version: string | null, wanted: readonly [number, number, number] = MIN_VERSION): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  const [wantMajor, wantMinor, wantPatch] = wanted;
  if (major !== wantMajor) return Number(major) > wantMajor;
  if (minor !== wantMinor) return Number(minor) > wantMinor;
  return Number(patch) >= wantPatch;
}

function refuse(found: AgentDeviceRefusal, json: boolean, exitCode = 1): void {
  if (json) console.log(JSON.stringify(found));
  console.error(chalk.red(phaseLine('error', `${found.code}: ${found.message}`)));
  console.error(phaseLine('remedy', found.remedy));
  process.exitCode = exitCode;
}

function publish(params: PresencePublishParams): Promise<void> {
  return publishPresence(params, PUBLISH_TIMEOUT_MS).then(
    () => undefined,
    () => undefined,
  );
}

function defaultSessionName(root: string, device: WorkspaceDevice): string {
  if (device.platform === 'web') return `stim-${device.slot}-web-${workspaceId(root).slice(0, 8)}`;
  return `stim-${device.slot}-${device.platform}`;
}

function resolveLocalAgentDevice(
  root: string | null,
): { invocation: { command: string; args: string[] }; found: string | null } | { refusal: AgentDeviceRefusal } {
  const bin = projectAgentDeviceBin(root ?? undefined, process.env);
  const remedy = bin
    ? 'Install the project dependencies, or correct or unset `agentDeviceBin`, then run the command again.'
    : undefined;
  let invocation: { command: string; args: string[] };
  try {
    invocation = resolveAgentDevice(process.env, bin);
  } catch (error) {
    return {
      refusal: {
        code: 'STIM_NO_DEVICE',
        message: (error instanceof Error ? error.message : String(error)).replace(/ on the hosting Mac/g, ''),
        remedy: remedy ?? 'npm install --global --prefix "$HOME/.local" agent-device',
      },
    };
  }
  const found = agentDeviceVersion(invocation.args[0], invocation.command);
  if (!versionAtLeast(found)) {
    return {
      refusal: {
        code: 'STIM_NO_DEVICE',
        message: `stim agent-device needs agent-device ${MIN_VERSION.join('.')} or later; found ${found?.trim() || 'no readable version'}.`,
        remedy: bin
          ? 'Update the agent-device that `agentDeviceBin` names, then run the command again.'
          : 'npm install --global --prefix "$HOME/.local" agent-device@latest',
      },
    };
  }
  return { invocation, found };
}

function exitCodeFromSignal(signal: string | null): number {
  if (!signal) return 1;
  const sig = Object.entries(constants.signals).find(([name]) => name === signal)?.[1];
  return sig !== undefined ? 128 + sig : 1;
}

function writeHostedAgentLog(
  hosted: { root: string; device: WorkspaceDevice; command: string },
  failed: boolean,
  slot: string | undefined,
  commands: ReadonlySet<string>,
): void {
  const directory = workspaceLogsDir(hosted.root);
  if (!commands.has(hosted.command) || !existsSync(directory)) return;
  const writer = createNdjsonWriter(join(directory, 'hosted-agent.ndjson'), { maxBytes: LOG_ROTATE_BYTES });
  writer.write({
    src: 'agent',
    level: failed ? 'error' : 'info',
    event: failed ? 'agent_failed' : 'agent_action',
    msg: `${hosted.device.kind === 'eas' ? 'EAS' : hosted.device.kind === 'devicerouter' ? 'DeviceRouter' : 'Hosted'} agent-device ${hosted.command} ${failed ? 'failed' : 'finished'}`,
    command: hosted.command,
    platform: hosted.device.platform,
    ...(slot === undefined ? {} : { slot }),
  });
  writer.close();
}

async function runHostedAgentDevice(
  root: string,
  plan: AgentDevicePlan,
  json: boolean,
  commands: ReadonlySet<string>,
): Promise<void> {
  const { device } = plan;
  if (!device.machine || !device.session) {
    return refuse(
      {
        code: 'STIM_NO_DEVICE',
        message: 'This hosted session is missing its machine or session identifier.',
        remedy: `Rerun \`stim ${device.platform} --remote <machine>\` to establish the hosted session.`,
      },
      json,
    );
  }
  const { prepareHostedAgentDeviceClientArgs } = await import('@stim-cli/agent-driver-agent-device/plan');
  const {
    defaultHostedArtifactName,
    peekHostedRecordingDest,
    rememberHostedRecordingDest,
    rewriteHostedArtifactPath,
    runHostedAgentExec,
    takeHostedRecordingDest,
    withHostedDeviceSelectors,
  } = await import('../device-host/hosted-agent.ts');

  const prepared = prepareHostedAgentDeviceClientArgs(plan);
  const command = plan.command ?? '';
  const platform = device.platform;
  const target: Omit<PresencePublishParams, 'command' | 'phase'> | null =
    (platform === 'ios' || platform === 'android') && COMMAND_NAME.test(command)
      ? {
          workspace: root,
          platform,
          ...(device.slot === 'default' ? {} : { slot: device.slot }),
        }
      : null;

  const started = target ? publish({ ...target, command, phase: 'start' }) : null;
  const cancellation = new AbortController();
  const onSignal = () => cancellation.abort();
  const signalNames = ['SIGINT', ...FORWARDED_SIGNALS] as const;
  for (const sig of signalNames) process.on(sig, onSignal);

  const hostedSession = device.session;
  const expectsArtifact = prepared.artifact?.kind === 'screenshot' || prepared.artifact?.kind === 'record-stop';
  const resolveArtifactDest = expectsArtifact
    ? () => {
        if (prepared.artifact?.kind === 'record-stop') {
          const localExt = prepared.artifact.ext ?? '.mp4';
          return prepared.artifact.destPath !== null
            ? resolve(prepared.artifact.destPath)
            : (peekHostedRecordingDest(root, hostedSession, 'agent-device') ??
                resolve(defaultHostedArtifactName('recording', localExt)));
        }
        const localExt = prepared.artifact?.ext ?? '.png';
        return resolve(prepared.artifact?.destPath ?? defaultHostedArtifactName('screenshot', localExt));
      }
    : undefined;

  let failed = true;
  try {
    let outcome;
    try {
      outcome = await runHostedAgentExec({
        machine: device.machine,
        session: device.session,
        driver: 'agent-device',
        args: prepared.args,
        ...(prepared.artifact?.ext ? { artifactExt: prepared.artifact.ext } : {}),
        ...(resolveArtifactDest ? { resolveArtifactDest } : {}),
        signal: cancellation.signal,
      });
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('STIM_')
          ? error.code
          : 'STIM_HOSTING_REFUSED';
      const remedy =
        error instanceof Error && 'remedy' in error && typeof error.remedy === 'string'
          ? error.remedy
          : device.platform === 'macos'
            ? `If the app has quit, run \`stim macos --remote ${device.machine}\` to start it again. Otherwise check the hosting Mac connection with \`stim doctor\` and retry.`
            : 'Check the hosting Mac connection with `stim doctor` and retry.';
      return refuse({ code, message: error instanceof Error ? error.message : String(error), remedy }, json);
    }

    const { result, writtenDest, artifactError } = outcome;
    if (result.refusal) {
      return refuse({ ...result.refusal, remedy: withHostedDeviceSelectors(result.refusal.remedy, device) }, json);
    }

    failed = result.code !== 0 || result.signal !== null;
    if (!failed && prepared.artifact?.kind === 'record-start') {
      const ext = prepared.artifact.ext ?? '.mp4';
      const dest = resolve(prepared.artifact.destPath ?? defaultHostedArtifactName('recording', ext));
      rememberHostedRecordingDest(root, device.session, 'agent-device', dest);
    }

    if (artifactError) {
      failed = true;
      const isRecording = prepared.artifact?.kind === 'record-stop';
      return refuse(
        {
          code: 'STIM_IO_ERROR',
          message: `Could not transfer hosted ${isRecording ? 'recording' : 'screenshot'} to ${artifactError.destPath}: ${artifactError.message}`,
          remedy: isRecording
            ? withHostedDeviceSelectors(
                'Fix the output path, directory permissions, disk space, or host connection, then retry `stim agent-device record stop` to download the recording.',
                device,
              )
            : 'Check directory permissions and free disk space, then retry the screenshot.',
        },
        json,
      );
    }

    if (writtenDest !== null && prepared.artifact?.kind === 'record-stop') {
      takeHostedRecordingDest(root, device.session, 'agent-device');
    }

    const stdout = rewriteHostedArtifactPath(result.stdout, writtenDest);
    const stderr = rewriteHostedArtifactPath(result.stderr, writtenDest);
    if (stdout) {
      process.stdout.on('error', () => {});
      process.stdout.write(stdout);
    }
    if (stderr) {
      process.stderr.on('error', () => {});
      process.stderr.write(stderr);
    }

    process.exitCode = result.signal ? exitCodeFromSignal(result.signal) : (result.code ?? 1);
  } finally {
    for (const sig of signalNames) process.off(sig, onSignal);
    if (COMMAND_NAME.test(command)) {
      writeHostedAgentLog({ root, device, command }, failed, target?.slot, commands);
    }
    if (target) {
      await started;
      await publish({ ...target, command, phase: 'end' });
    }
  }
}

async function checkApkSimAttach(
  root: string,
  invocation: { command: string; args: string[] },
): Promise<AgentDeviceRefusal | null> {
  const binary = invocation.args[0] ?? invocation.command;
  const file = join(workspaceAgentDeviceDir(root), 'apksim-attach.json');
  const key = JSON.stringify([binary, statSync(binary).mtimeMs]);
  try {
    if (readFileSync(file, 'utf8') === key) return null;
  } catch {}
  const help = await getExecutor().runFileQuietAsync(invocation.command, [...invocation.args, 'open', '--help'], {
    timeoutMs: 10000,
  });
  if (!help)
    return {
      code: 'STIM_NO_DEVICE',
      message: 'Could not check agent-device for APKSim attach support.',
      remedy: 'Run stim agent-device open --help to check the selected binary, then retry.',
    };
  if (!help.includes('a plain open attaches without a restart'))
    return {
      code: 'STIM_NO_DEVICE',
      message: 'This agent-device build cannot attach to APKSim.',
      remedy:
        'Update agent-device to 0.22.11 or later, or use stim device. If STIM_AGENT_DEVICE_BIN or agentDeviceBin is set, update the copy it names or unset it. If stopped, run stim android.',
    };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, key);
  return null;
}

async function runAgentDevice(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  const {
    AGENT_DEVICE_COMMANDS,
    POINT_COMMANDS,
    REOPENABLE_COMMANDS,
    localAgentDeviceArgs,
    needsNoWorkspace,
    planAgentDevice,
    positionals,
    unselectedArgs,
  } = await import('@stim-cli/agent-driver-agent-device/plan');

  const root = await findCommandWorkspaceAsync(process.cwd(), repoRootAsync, (line) => console.error(line));
  if (needsNoWorkspace(argv) || (argv[0] === 'open' && (argv[1] === '--help' || argv[1] === '-h'))) {
    const local = resolveLocalAgentDevice(root);
    if ('refusal' in local) return refuse(local.refusal, json);
    return execute(local.invocation, argv, null, null, {
      commands: AGENT_DEVICE_COMMANDS,
      pointCommands: POINT_COMMANDS,
      reopenableCommands: REOPENABLE_COMMANDS,
    });
  }

  if (!root) return refuseNoProject({ json });

  const unselected = unselectedArgs(argv);
  if (unselected) {
    const local = resolveLocalAgentDevice(root);
    if ('refusal' in local) return refuse(local.refusal, json);
    migrateWorkspaceAgentDeviceDir(root);
    if (unselected[positionals(unselected)[0] ?? -1] !== 'web') {
      return execute(local.invocation, unselected, null, root, {
        commands: AGENT_DEVICE_COMMANDS,
        pointCommands: POINT_COMMANDS,
        reopenableCommands: REOPENABLE_COMMANDS,
      });
    }
    if (!versionAtLeast(local.found, WEB_MIN_VERSION)) return refuse(webVersionRefusal(local.found, root), json);
    const dir = workspaceAgentDeviceWebDir(root);
    if (unselected.includes('setup') && !canSetUpWeb(local.invocation)) {
      return refuse(
        {
          code: 'STIM_NO_DEVICE',
          message: `agent-device web setup needs Node 24 or later; Stim runs agent-device on Node ${process.versions.node}.`,
          remedy: webSetupRemedy(local.invocation, dir),
        },
        json,
      );
    }
    return execute(
      local.invocation,
      unselected,
      null,
      root,
      {
        commands: AGENT_DEVICE_COMMANDS,
        pointCommands: POINT_COMMANDS,
        reopenableCommands: REOPENABLE_COMMANDS,
      },
      { AGENT_DEVICE_STATE_DIR: dir },
    );
  }

  let project = getProject(root);
  let state = readWorkspaceState(root);
  let devices = await resolveWorkspaceDevices(root, project, state);
  const sim = project?.apksim;
  if (sim && settingValueAt(resolveProjectSettings(root).settings, 'android.runtime') === 'apksim') {
    devices = devices.filter(
      (device) => device.platform !== 'android' || device.slot !== 'default' || device.kind !== 'owned',
    );
    devices.push({ platform: 'android', slot: 'default', kind: 'owned', name: sim.name, id: 'apksim:' + sim.name });
  }
  let plan = planAgentDevice(devices, argv);
  if ('refusal' in plan) return refuse(plan.refusal, json);
  if (plan.device.kind === 'hosted') {
    return runHostedAgentDevice(root, plan, json, AGENT_DEVICE_COMMANDS);
  }

  const local = resolveLocalAgentDevice(root);
  if ('refusal' in local) return refuse(local.refusal, json);
  migrateWorkspaceAgentDeviceDir(root);

  const apkSim = sim && plan.device.platform === 'android' && plan.device.id === 'apksim:' + sim.name ? sim : undefined;
  if (apkSim) {
    const { command, args } = plan;
    const refusal = await checkApkSimAttach(root, local.invocation);
    if (refusal) return refuse(refusal, json);
    const [verb, ...operands] = positionals(args).map((index) => args[index]);
    if (
      verb?.toLowerCase() === 'relaunch' ||
      ['batch', 'replay', 'test', 'install-from-source', 'install', 'reinstall', 'uninstall'].includes(command ?? '') ||
      args.some((arg) =>
        /^--(relaunch|launch-args|launch-env|launch-url|activity|bundle-url|install)(=|$)/.test(arg),
      ) ||
      (command === 'open' && (operands.length !== 1 || operands[0] !== apkSim.appId))
    ) {
      return refuse(
        {
          code: 'STIM_BAD_ARG',
          message: 'Stim manages APKSim installation, launch and development links.',
          remedy:
            'Run stim android to install or launch, stim reload android to reload, or stim revive after a stop. Attach with stim agent-device open ' +
            apkSim.appId +
            ' --platform android.',
        },
        json,
      );
    }
  }
  if (needsRevive(project, state, plan.device)) {
    const failed = await reviveWorkspaceDevice(root, plan.device, {
      commandName: 'stim agent-device',
      binaryName: 'agent-device',
      env: process.env,
      note: (line) => console.error(line),
    });
    if (failed) return refuse(failed.refusal, json, failed.exitCode);
    if (!apkSim) {
      project = getProject(root);
      state = readWorkspaceState(root);
      plan = planAgentDevice(await resolveWorkspaceDevices(root, project, state), argv);
      if ('refusal' in plan) return refuse(plan.refusal, json);
    }
  }
  if (apkSim && !(await launchedAppRunning(root, plan.device, apkSim.appId))) {
    const closedByBack = getProject(root)?.apksim?.exit?.closedByBack;
    return refuse(
      {
        code: 'STIM_NO_DEVICE',
        message: closedByBack ? apkSimClosedByBack : 'Cannot verify the running Stim-owned APKSim app.',
        remedy: closedByBack ? 'Run `stim revive`, then retry.' : 'Run stim android, then retry.',
      },
      json,
    );
  }
  const supervisor = apkSim && plan.command === 'back' ? getProject(root)?.apksim?.supervisor : undefined;

  const built = localAgentDeviceArgs(plan, defaultSessionName(root, plan.device), remoteProfilePath(root));
  if ('refusal' in built) return refuse(built.refusal, json);

  const { cdpPort } = plan.device;
  if (plan.device.platform === 'web' && cdpPort !== undefined) {
    if (!versionAtLeast(local.found, WEB_MIN_VERSION)) return refuse(webVersionRefusal(local.found, root), json);
    const dir = workspaceAgentDeviceWebDir(root);
    const owned = await verifyOwnedChrome(root, cdpPort);
    if ('refusal' in owned) return refuse(owned.refusal, json);
    const failed = await bindWebDaemon(local.invocation, dir, owned.endpoint);
    if (failed) return refuse(failed, json);
    return execute(
      local.invocation,
      argv,
      { plan, ...built },
      root,
      {
        commands: AGENT_DEVICE_COMMANDS,
        pointCommands: POINT_COMMANDS,
        reopenableCommands: REOPENABLE_COMMANDS,
      },
      {
        AGENT_DEVICE_STATE_DIR: dir,
        AGENT_DEVICE_CONFIG: join(dir, AGENT_CONFIG_FILE),
        AGENT_BROWSER_CDP: owned.endpoint,
      },
    );
  }

  await execute(
    local.invocation,
    argv,
    { plan, ...built },
    root,
    {
      commands: AGENT_DEVICE_COMMANDS,
      pointCommands: POINT_COMMANDS,
      reopenableCommands: REOPENABLE_COMMANDS,
    },
    apkSim
      ? {
          AGENT_DEVICE_STATE_DIR: join(apkSim.directory, 'agent-device'),
          AGENT_DEVICE_CONFIG: emptyAgentConfig(workspaceAgentDeviceDir(root)),
          ANDROID_CLI_APKSIM: '1',
          AGENT_DEVICE_RELAUNCH: 'false',
        }
      : plan.device.platform === 'macos'
        ? { AGENT_DEVICE_MACOS_APP_BACKEND: 'native' }
        : undefined,
  );
  if (supervisor && (await backClosedApkSim(root, supervisor)))
    console.error(phaseLine('agent-device', `${apkSimClosedByBack} Run \`stim revive\` to open it again.`));
}

async function backClosedApkSim(
  root: string,
  { pid, processToken }: NonNullable<ApkSimRecord['supervisor']>,
): Promise<boolean> {
  const deadline = Date.now() + BACK_EXIT_WAIT_MS;
  for (;;) {
    const current = getProject(root)?.apksim;
    if (current?.supervisor?.pid !== pid || current.supervisor.processToken !== processToken) return false;
    if (current.exit) return !!current.exit.closedByBack;
    if (Date.now() >= deadline) return false;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

function webVersionRefusal(found: string | null, root: string): AgentDeviceRefusal {
  return {
    code: 'STIM_NO_DEVICE',
    message: `stim agent-device drives the owned Chrome page with agent-device ${WEB_MIN_VERSION.join('.')} or later; found ${found?.trim() || 'no readable version'}.`,
    remedy: projectAgentDeviceBin(root, process.env)
      ? 'Update the copy named by `agentDeviceBin`, then retry.'
      : 'npm install --global --prefix "$HOME/.local" agent-device@latest',
  };
}

/** agent-device refuses web setup below Node 24 (agent-device 0.21.47), and Stim runs a script agent-device on its own Node. */
function canSetUpWeb(invocation: { command: string }): boolean {
  return invocation.command !== process.execPath || Number(process.versions.node.split('.')[0]) >= 24;
}

function webSetupRemedy(invocation: { command: string; args: string[] }, dir: string): string {
  if (canSetUpWeb(invocation)) return 'Run `stim agent-device web setup` once, then run the command again.';
  return `With Node 24 or later as node on PATH, run once: node ${quotedPath(invocation.args[0] ?? invocation.command)} web setup --state-dir ${quotedPath(dir)}`;
}

const WEB_ENDPOINT_FILE = 'stim-cdp-endpoint';
/** An explicit agent-device config replaces the user and project configs, whose stateDir or daemonBaseUrl would pick another daemon. */
const AGENT_CONFIG_FILE = 'stim-config.json';

function emptyAgentConfig(dir: string): string {
  const config = join(dir, AGENT_CONFIG_FILE);
  writeFileSync(`${config}.${process.pid}.tmp`, '{}\n');
  renameSync(`${config}.${process.pid}.tmp`, config);
  return config;
}

/** agent-device writes manifest.json into `<state dir>/tools/agent-browser/<version>` once its web setup finished. */
function webBackendInstalled(dir: string): boolean {
  const tools = join(dir, 'tools', 'agent-browser');
  try {
    return readdirSync(tools).some((version) => existsSync(join(tools, version, 'manifest.json')));
  } catch {
    return false;
  }
}

/** Restarts the web daemon when it was started for another browser endpoint, since agent-browser reads it at daemon start. */
async function bindWebDaemon(
  invocation: { command: string; args: string[] },
  dir: string,
  endpoint: string,
): Promise<AgentDeviceRefusal | null> {
  if (!webBackendInstalled(dir)) {
    return {
      code: 'STIM_NO_DEVICE',
      message: "agent-device's web backend is not set up for this workspace.",
      remedy: webSetupRemedy(invocation, dir),
    };
  }
  const file = join(dir, WEB_ENDPOINT_FILE);
  emptyAgentConfig(dir);
  return withDirLockTransaction(
    `${file}.lock`,
    async (): Promise<AgentDeviceRefusal | null> => {
      let bound: string | null = null;
      try {
        bound = readFileSync(file, 'utf8').trim();
      } catch {}
      if (bound === endpoint) return null;
      if (!['none', 'dead'].includes(agentDeviceDaemon(dir)) || existsSync(join(dir, 'daemon.lock'))) {
        try {
          await getExecutor().runFileAsync(
            invocation.command,
            [...invocation.args, 'daemon', 'stop', '--state-dir', dir],
            {
              timeoutMs: AGENT_DEVICE_RETIRE_MS + 20_000,
              env: { AGENT_DEVICE_CONFIG: join(dir, AGENT_CONFIG_FILE) },
              omitEnv: ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'],
            },
          );
        } catch (error) {
          return {
            code: 'STIM_NO_DEVICE',
            message: `The agent-device daemon of this workspace's web commands could not be stopped: ${error instanceof Error ? error.message : String(error)}`,
            remedy: `Run \`stim agent-device daemon stop --state-dir ${quotedPath(dir)} --clean\`, then run the command again.`,
          };
        }
      }
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, `${endpoint}\n`);
      renameSync(temporary, file);
      return null;
    },
    { waitMs: AGENT_DEVICE_RETIRE_MS + 30_000 },
  ).catch((error: unknown) => ({
    code: 'STIM_NO_DEVICE',
    message: `The agent-device daemon of this workspace's web commands could not be bound: ${error instanceof Error ? error.message : String(error)}`,
    remedy: 'Run the command again once the other stim agent-device command finishes.',
  }));
}

// @ref LLP 0013#agents-drive-the-owned-page-through-agent-device -- agent-device reaches only the owned Chrome
/**
 * The browser WebSocket endpoint of the workspace's owned Chrome, verified by its process, with the recorded page as its
 * only tab: agent-device's web backend (agent-browser 0.39.0) attaches a new session to another tab when one is open.
 * The endpoint names one Chrome launch, so a browser that later takes the port never answers it.
 */
async function verifyOwnedChrome(
  root: string,
  port: number,
): Promise<{ endpoint: string } | { refusal: AgentDeviceRefusal }> {
  const live = liveWebRecord(readWebRecord(root));
  let pages: string[] = [];
  let endpoint = '';
  try {
    if (live?.cdpPort !== port || !live.chromeProcess) throw new Error('the web record changed');
    const { openOwnedBrowser } = await import('../web/cdp.ts');
    const { cdp, url } = await openOwnedBrowser(port, live.chromeProcess.pid);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      pages = (Array.isArray(targetInfos) ? targetInfos : [])
        .filter((target) => target?.type === 'page')
        .map((target) => String(target.targetId));
      endpoint = url;
    } finally {
      cdp.close();
    }
  } catch {}
  if (!live || !pages.includes(live.targetId)) {
    return {
      refusal: {
        code: 'STIM_NO_DEVICE',
        message: "This workspace's owned Chrome is not running.",
        remedy: 'Run `stim web` to open the page in it.',
      },
    };
  }
  if (pages.length > 1) {
    return {
      refusal: {
        code: 'STIM_NO_DEVICE',
        message: `The owned Chrome has ${pages.length - 1} more tab${pages.length > 2 ? 's' : ''} open beside the page, and agent-device could act on one of them.`,
        remedy: 'Run `stim stop --slot web`, then `stim web`, to reopen the page alone.',
      },
    };
  }
  return { endpoint };
}

interface Run {
  plan: AgentDevicePlan;
  args: string[];
  session: string | null;
}

function lostSession(exit: AgentDeviceExit, device: WorkspaceDevice): boolean {
  const text = `${exit.stdout}${exit.stderr}`;
  if (exit.signal !== null || exit.code === 0 || NO_AGENT_CONTROL.test(text)) return false;
  return (
    SESSION_LOST.test(text) ||
    (device.id?.startsWith('apksim:') === true &&
      /android_apksim_attachment_stale|The attachment to the running app ended/.test(text))
  );
}

function sessionReopen(
  root: string,
  plan: AgentDevicePlan,
  args: readonly string[],
  reopenableCommands: ReadonlySet<string>,
): { appId: string; args: string[] } | null {
  const { device } = plan;
  if (!plan.command || !reopenableCommands.has(plan.command) || args.includes('--text-stdin')) return null;
  const session = plan.session ?? defaultSessionName(root, device);
  const otherDaemon =
    args.some((arg) => /^--(state-dir|daemon-base-url|config)(=|$)/.test(arg)) ||
    Boolean(process.env.AGENT_DEVICE_DAEMON_BASE_URL || process.env.AGENT_DEVICE_CONFIG);
  if (otherDaemon && !device.id?.startsWith('apksim:')) return null;
  if (device.kind === 'owned' && device.platform === 'macos' && device.bundleId) {
    return {
      appId: device.bundleId,
      args: ['open', device.bundleId, '--platform', 'macos', '--surface', 'app', '--session', session],
    };
  }
  if (device.kind !== 'owned' || device.id === null || (device.platform !== 'ios' && device.platform !== 'android'))
    return null;
  const launch = readWorkspaceLaunches(root)[deviceSlotKey(device.platform, device.slot)];
  if (!launch?.appId || launch.deviceId !== device.id) return null;
  return {
    appId: launch.appId,
    args: [
      'open',
      launch.appId,
      '--platform',
      device.platform,
      device.platform === 'ios' ? '--udid' : '--serial',
      device.id,
      '--session',
      session,
    ],
  };
}

/**
 * Whether the app runs on the owned device. `open` would boot a simulator that is shut down and cold start a stopped
 * app without its recorded launch arguments, so a local session is opened again only for a running app.
 */
async function launchedAppRunning(root: string, device: WorkspaceDevice, appId: string): Promise<boolean> {
  if (device.platform === 'macos') {
    const status = macosAppState(readMacosRecord(root));
    return status !== null && (status.state === 'running' || status.state === 'orphaned') && status.bundleId === appId;
  }
  if (device.id === null) return false;
  if (device.platform === 'android' && device.id.startsWith('apksim:')) {
    const instance = getProject(root)?.apksim;
    if (!instance?.resumed || instance.appId !== appId || device.id !== 'apksim:' + instance.name) return false;
    try {
      await ownedApkSimSocket(root, instance);
      return true;
    } catch {
      return false;
    }
  }
  const probe =
    device.platform === 'ios' ? await iosAppProcess(device.id, appId) : await androidAppProcess(device.id, appId);
  return probe.state === 'running';
}

interface AgentDeviceExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** What agent-device printed, when the run was captured instead of passed through. */
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * Runs agent-device with this terminal's stdin. `tee` also hands its stdout to `onStdout`; `capture` keeps both
 * streams instead of passing them through.
 */
async function spawnAgentDevice(
  invocation: { command: string; args: string[] },
  args: string[],
  env: NodeJS.ProcessEnv,
  mode: { tee?: boolean; capture?: boolean } = {},
  onStdout: (chunk: Buffer) => void = () => {},
): Promise<AgentDeviceExit> {
  const child = getExecutor().spawn(invocation.command, [...invocation.args, ...args], {
    stdio: ['inherit', mode.tee || mode.capture ? 'pipe' : 'inherit', mode.capture ? 'pipe' : 'inherit'],
    env,
  });
  const handlers = [
    ...FORWARDED_SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const),
    ['SIGINT', () => {}] as const,
  ];
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  if (mode.tee && child.stdout) {
    process.stdout.on('error', () => {});
    child.stdout.pipe(process.stdout, { end: false });
    child.stdout.on('data', onStdout);
  }
  if (mode.capture) {
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  }
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('error', (error) => {
      console.error(chalk.red(phaseLine('error', `agent-device could not start: ${error.message}`)));
      resolveExit({ code: 127, signal: null });
    });
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  for (const [signal, handler] of handlers) process.off(signal, handler);
  return { ...exit, stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
}

function userStateRemoteRun(run: Run | null): Run | null {
  const kind = run?.plan.device.kind;
  return kind === 'eas' || kind === 'devicerouter' ? run : null;
}

async function prepareRemoteDeviceEnv(
  invocation: { command: string; args: string[] },
  root: string,
  device: WorkspaceDevice,
  env: NodeJS.ProcessEnv,
): Promise<AgentDeviceRefusal | null> {
  if (device.kind === 'eas') {
    const sessionId = device.sessionId ?? '';
    const cli = resolveEasCliBin(root);
    if (!cli) {
      return {
        code: 'STIM_NO_DEVICE',
        message: 'EAS Simulator requires eas-cli.',
        remedy: 'Install eas-cli: npm install --global eas-cli',
      };
    }
    try {
      const stdout = await getExecutor().runFileAsync(cli.file, getSessionArgs(sessionId), {
        cwd: root,
        timeoutMs: 30_000,
        omitEnv: ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'],
      });
      const inspection = inspectSessionForTeardown(stdout, sessionId);
      if (inspection.action !== 'stop' || !['NEW', 'IN_PROGRESS'].includes(inspection.status)) throw new Error();
      const daemon = remoteDaemonFrom(JSON.parse(stdout).remoteConfig);
      if (!daemon) throw new Error();
      Object.assign(env, daemonEnv(daemon));
      return null;
    } catch {
      return {
        code: 'STIM_NO_DEVICE',
        message: 'The recorded EAS Simulator session is unavailable or ended.',
        remedy: `Run \`stim ${device.platform} --remote eas\` to launch a session.`,
      };
    }
  }
  if (device.kind === 'devicerouter') {
    delete env.AGENT_DEVICE_DAEMON_BASE_URL;
    delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    const resolvedStateDir = device.stateDir ? resolve(root, device.stateDir) : null;
    if (resolvedStateDir) env.AGENT_DEVICE_STATE_DIR = resolvedStateDir;
    else delete env.AGENT_DEVICE_STATE_DIR;
    const session = device.session ?? '';
    const expectedId = device.sessionId ?? '';
    if (!session || !expectedId) {
      return {
        code: 'STIM_NO_DEVICE',
        message: 'The recorded DeviceRouter session metadata is incomplete.',
        remedy: `Run \`stim stop\` and then \`stim ${device.platform} --remote devicerouter\` to start a session.`,
      };
    }
    try {
      const stdout = await getExecutor().runFileAsync(
        invocation.command,
        [...invocation.args, ...connectionStatusArgs(session)],
        {
          cwd: root,
          ...(resolvedStateDir ? { env: { AGENT_DEVICE_STATE_DIR: resolvedStateDir } } : {}),
          timeoutMs: 15_000,
          omitEnv: [
            'AGENT_DEVICE_DAEMON_BASE_URL',
            'AGENT_DEVICE_DAEMON_AUTH_TOKEN',
            ...(resolvedStateDir ? [] : ['AGENT_DEVICE_STATE_DIR']),
          ],
        },
      );
      const status = parseConnectionStatus(stdout);
      const expired = status.ok && status.deadlineAt !== null && Date.parse(status.deadlineAt) <= Date.now();
      if (!status.ok || !status.connected || status.cloudSessionId !== expectedId || expired) throw new Error();
      return null;
    } catch {
      return {
        code: 'STIM_NO_DEVICE',
        message: `The recorded DeviceRouter cloud connection for session ${session} is not active or does not match ${expectedId}.`,
        remedy: `Run \`stim stop\` and then \`stim ${device.platform} --remote devicerouter\` to book a fresh session.`,
      };
    }
  }
  return null;
}

function clearAgentOverrides(env: NodeJS.ProcessEnv, run: Run | null): void {
  if (run?.plan.device.platform === 'web') {
    for (const key of Object.keys(env)) if (key.startsWith('AGENT_BROWSER_')) delete env[key];
    delete env.AGENT_DEVICE_DAEMON_BASE_URL;
    delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
  } else if (run?.plan.device.platform === 'macos' || run?.plan.device.id?.startsWith('apksim:')) {
    delete env.AGENT_DEVICE_DAEMON_BASE_URL;
    delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    delete env.AGENT_DEVICE_CONFIG;
  }
  if (run?.plan.device.id?.startsWith('apksim:')) {
    for (const key of Object.keys(env))
      if (/^AGENT_DEVICE_(LAUNCH_|ACTIVITY$|BUNDLE_URL$|INSTALL$)/.test(key)) delete env[key];
  }
}

async function execute(
  invocation: { command: string; args: string[] },
  argv: string[],
  run: Run | null,
  root: string | null,
  sets: {
    commands: ReadonlySet<string>;
    pointCommands: ReadonlySet<string>;
    reopenableCommands: ReadonlySet<string>;
  },
  extraEnv?: Record<string, string>,
): Promise<void> {
  const remote = userStateRemoteRun(run);
  const local = root !== null && !remote;
  if (local) migrateWorkspaceAgentDeviceDir(root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(local ? { AGENT_DEVICE_STATE_DIR: workspaceAgentDeviceDir(root) } : {}),
  };
  if (extraEnv) {
    clearAgentOverrides(env, run);
    Object.assign(env, extraEnv);
  }
  if (root && remote) {
    const refusal = await prepareRemoteDeviceEnv(invocation, root, remote.plan.device, env);
    if (refusal) return refuse(refusal, argv.includes('--json'));
  }
  const stateDir = local ? env.AGENT_DEVICE_STATE_DIR : null;
  const command = run?.plan.command ?? null;
  const tracked =
    local && root && run?.session && stateDir && command && COMMAND_NAME.test(command)
      ? { root, session: run.session, stateDir, command, device: run.plan.device }
      : null;
  const cursor = tracked ? eventsCursor(tracked.stateDir) : {};
  const eas =
    root && remote && command && COMMAND_NAME.test(command) ? { root, device: remote.plan.device, command } : null;
  const shown = tracked ?? eas;
  const platform = shown?.device.platform;
  const target: Omit<PresencePublishParams, 'command' | 'phase'> | null =
    shown && (platform === 'ios' || platform === 'android')
      ? {
          workspace: shown.root,
          platform,
          ...(shown.device.slot === 'default' ? {} : { slot: shown.device.slot }),
          ...(shown.device.kind === 'physical' ? { physical: true } : {}),
        }
      : null;
  const started = target && command ? publish({ ...target, command, phase: 'start' }) : null;
  const tee = Boolean(tracked) && command === 'snapshot' && argv.includes('--json') && !process.stdout.isTTY;
  const args = run?.args ?? argv;
  const reopen = run && tracked ? sessionReopen(tracked.root, run.plan, args, sets.reopenableCommands) : null;
  const chunks: Buffer[] = [];
  let bytes = 0;
  const onStdout = (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= MAX_SNAPSHOT_BYTES) chunks.push(chunk);
  };
  let exit = await spawnAgentDevice(invocation, args, env, { tee: tee && !reopen, capture: reopen !== null }, onStdout);
  if (
    reopen &&
    run &&
    tracked &&
    lostSession(exit, run.plan.device) &&
    (await launchedAppRunning(tracked.root, run.plan.device, reopen.appId))
  ) {
    console.error(
      phaseLine(
        'agent-device',
        `no agent-device session is open on this ${run.plan.device.platform === 'macos' ? 'macOS app' : 'device'}; opening ${reopen.appId}, which this workspace launched, and running the command again`,
      ),
    );
    const opened = await spawnAgentDevice(
      invocation,
      reopen.args,
      { ...env, AGENT_DEVICE_RELAUNCH: 'false' },
      { capture: true },
    );
    if (opened.code === 0) exit = await spawnAgentDevice(invocation, args, env, { capture: true });
    else exit = opened.signal === null ? { ...exit, stderr: Buffer.concat([exit.stderr, opened.stderr]) } : opened;
  }
  if (reopen) {
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    process.stdout.write(exit.stdout);
    process.stderr.write(exit.stderr);
    if (tee) onStdout(exit.stdout);
  }
  process.exitCode = exit.signal ? 128 + (constants.signals[exit.signal] ?? 0) : (exit.code ?? 1);
  if (eas && target) {
    writeHostedAgentLog(eas, exit.code !== 0 || exit.signal !== null, target.slot, sets.commands);
    await started;
    return publish({ ...target, command: eas.command, phase: 'end' });
  }
  if (!tracked || !target || !run) return;
  if (tee && bytes <= MAX_SNAPSHOT_BYTES)
    writeSnapshot(tracked.root, tracked.session, Buffer.concat(chunks).toString('utf8'));
  let records = recordedSince(tracked.stateDir, cursor, tracked.session);
  if (!records.length && exit.code === 0 && sets.pointCommands.has(tracked.command)) {
    await new Promise((resolveWait) => setTimeout(resolveWait, RECORD_WAIT_MS));
    records = recordedSince(tracked.stateDir, cursor, tracked.session);
  }
  const tree = records.length ? readAgentSnapshot(tracked.root, tracked.session) : null;
  const ended = records.flatMap(({ command: recorded, details }) => {
    if (!COMMAND_NAME.test(recorded)) return [];
    const gesture = agentActionGesture(
      details,
      tree,
      recorded === tracked.command || records.length === 1 ? run.plan.target : undefined,
    );
    return gesture ? [{ command: recorded, gesture }] : [];
  });
  await started;
  if (!ended.length) await publish({ ...target, command: tracked.command, phase: 'end' });
  for (const { command: recorded, gesture } of ended)
    await publish({ ...target, command: recorded, phase: 'end', gesture });
}

const agentDevice: Op = defineOp({
  name: 'agent-device',
  arguments: '[args...]',
  description:
    "Run agent-device on this workspace's device or macOS app: Stim passes the platform, device, session and state directory, routes hosted sessions over stim-server RPC, revives an idle workspace first, and shows each action to stim-server viewers. Arguments are agent-device's own.",
  passThrough: true,
  run: async ({ args }) => {
    await runAgentDevice([...args]);
  },
});

export default agentDevice;
