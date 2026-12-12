import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import chalk from 'chalk';
import { argentHomeDir, argentLinkConfigPath } from '@stim-cli/agent-driver-argent/call-log';
import type { ArgentPlan, ArgentRefusal } from '@stim-cli/agent-driver-argent/plan';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import type { PresencePublishParams } from '@stim-cli/core/protocol';
import { argentAdbHomeDir, workspaceLogsDir } from '@stim-cli/core/state';
import { defineOp, type Op } from '../cli/define-op.ts';
import { phaseLine, refuseNoProject } from '../command-output.ts';
import { publishPresence } from '../daemon/client.ts';
import { resolveArgentInvocation, type ArgentInvocation } from '../devices/local-agent-drivers.ts';
import { getExecutor } from '../exec.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { getProject } from '../workspace/config.ts';
import { findCommandWorkspaceAsync } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import { needsRevive, resolveWorkspaceDevices, reviveWorkspaceDevice } from './workspace-device.ts';

const PUBLISH_TIMEOUT_MS = 1500;
const FORWARDED_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const DEFAULT_ADB_SERVER_PORT = 5037;
const TOOL_SERVER_FILE = /^tool-server(?:-.*)?\.json$/;
const LOOPBACK_ADB_SOCKET = /^tcp:(?:(127\.0\.0\.1|localhost|\[::1\]):)?(\d+)$/i;

function refuse(found: ArgentRefusal, json: boolean, exitCode = 1): void {
  if (json) console.log(JSON.stringify(found));
  console.error(chalk.red(phaseLine('error', `${found.code}: ${found.message}`)));
  console.error(phaseLine('remedy', found.remedy));
  process.exitCode = exitCode;
}

function missingArgentRefusal(): ArgentRefusal {
  return {
    code: 'STIM_NO_DEVICE',
    message: 'stim argent requires Argent (`@swmansion/argent`), which was not found in node_modules/.bin or on PATH.',
    remedy: 'Install Argent: npm install --global @swmansion/argent (or add it to your project devDependencies).',
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
}

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function normalizeLoopbackHost(host: string): string {
  return normalizeHost(host) === '::1' ? '::1' : '127.0.0.1';
}

// Mirrors Argent's `packages/argent-tools-client/src/launcher.ts` (`healthCheckHost`):
// local tool-servers bound to wildcard addresses (`0.0.0.0`, `::`, `::0`, `""`) are reached over loopback.
function healthCheckHost(host: string): string {
  const normalized = normalizeHost(host);
  if (normalized === '0.0.0.0' || normalized === '') return '127.0.0.1';
  if (normalized === '::' || normalized === '::0') return '::1';
  return normalized;
}

function parsePort(value: unknown): number | null {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

function readToolServerRecords(homeDir: string): { file: string; parsed: Record<string, unknown> }[] {
  let entries: string[];
  try {
    entries = readdirSync(homeDir);
  } catch {
    return [];
  }
  const records: { file: string; parsed: Record<string, unknown> }[] = [];
  for (const file of entries) {
    if (!TOOL_SERVER_FILE.test(file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(homeDir, file), 'utf8'));
      if (isPlainObject(parsed)) records.push({ file, parsed });
    } catch {}
  }
  return records;
}

function remoteHomeLinkRefusal(homeDir: string): ArgentRefusal | null {
  try {
    const raw = readFileSync(argentLinkConfigPath({ ARGENT_HOME_DIR: homeDir }), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      isPlainObject(parsed) &&
      typeof parsed.url === 'string' &&
      parsed.url.trim() !== '' &&
      typeof parsed.host === 'string' &&
      typeof parsed.port === 'number'
    ) {
      return {
        code: 'STIM_BAD_ARG',
        message: 'stim argent cannot run while Argent is linked to a remote tool-server.',
        remedy: "Run `argent unlink` so stim argent drives only this machine's local devices.",
      };
    }
  } catch {}
  for (const { file, parsed } of readToolServerRecords(homeDir)) {
    const remoteHost = typeof parsed.host === 'string' && !isLoopbackHost(healthCheckHost(parsed.host));
    let remoteUrl = false;
    if (typeof parsed.url === 'string' && parsed.url.trim() !== '') {
      try {
        remoteUrl = !isLoopbackHost(healthCheckHost(new URL(parsed.url).hostname));
      } catch {
        remoteUrl = true;
      }
    }
    if (remoteHost || remoteUrl) {
      return {
        code: 'STIM_BAD_ARG',
        message: `stim argent cannot run while ${file} in ${homeDir} points to a remote Argent tool-server.`,
        remedy:
          "Run `argent unlink` or remove the remote tool-server record so stim argent drives only this machine's local devices.",
      };
    }
  }
  return null;
}

function remoteLinkRefusal(env: NodeJS.ProcessEnv): ArgentRefusal | null {
  if (env.ARGENT_TOOLS_URL?.trim()) {
    return {
      code: 'STIM_BAD_ARG',
      message: 'stim argent cannot run while ARGENT_TOOLS_URL points to another Argent tool-server.',
      remedy: "Unset ARGENT_TOOLS_URL so stim argent drives only this machine's local devices.",
    };
  }
  return remoteHomeLinkRefusal(argentHomeDir(env));
}

interface AndroidAdbTarget {
  host: string;
  adbHost: string;
  port: number;
  homeDir: string;
}

function applyAndroidAdbEnv(baseEnv: NodeJS.ProcessEnv, target: AndroidAdbTarget): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ANDROID_ADB_SERVER_PORT: String(target.port),
    ANDROID_ADB_SERVER_ADDRESS: target.adbHost,
  };
  if (env.ADB_SERVER_SOCKET?.trim()) {
    env.ADB_SERVER_SOCKET = `tcp:${target.adbHost}:${target.port}`;
  }
  return env;
}

function resolveAndroidAdbTarget(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
): AndroidAdbTarget | { refusal: ArgentRefusal } {
  const rawEnvPort = env.ANDROID_ADB_SERVER_PORT?.trim();
  let envPort: number | null = null;
  if (rawEnvPort) {
    envPort = parsePort(rawEnvPort);
    if (envPort === null) {
      return {
        refusal: {
          code: 'STIM_BAD_ARG',
          message: `ANDROID_ADB_SERVER_PORT=${rawEnvPort} is not a valid TCP port for stim argent.`,
          remedy:
            'Set ANDROID_ADB_SERVER_PORT to a port between 1 and 65535, or use `stim agent-device --platform android`.',
        },
      };
    }
  }

  const rawAddress = env.ANDROID_ADB_SERVER_ADDRESS?.trim();
  if (rawAddress && !isLoopbackHost(rawAddress)) {
    return {
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `stim argent cannot run on Android while ANDROID_ADB_SERVER_ADDRESS=${rawAddress} points to a non-loopback ADB server.`,
        remedy:
          'Unset ANDROID_ADB_SERVER_ADDRESS (or point it at loopback 127.0.0.1, localhost, or ::1), or use `stim agent-device --platform android`.',
      },
    };
  }

  const rawSocket = env.ADB_SERVER_SOCKET?.trim();
  let socketHost: string | undefined;
  let socketPort: number | null = null;
  if (rawSocket) {
    const match = LOOPBACK_ADB_SOCKET.exec(rawSocket);
    socketHost = match?.[1];
    socketPort = match?.[2] ? parsePort(match[2]) : null;
    if (socketPort === null) {
      return {
        refusal: {
          code: 'STIM_BAD_ARG',
          message: `stim argent cannot run on Android while ADB_SERVER_SOCKET=${rawSocket} uses a non-standard ADB server socket.`,
          remedy:
            'Unset ADB_SERVER_SOCKET (or point it at loopback tcp:<port>), or use `stim agent-device --platform android`.',
        },
      };
    }
    if (envPort !== null && envPort !== socketPort) {
      return {
        refusal: {
          code: 'STIM_BAD_ARG',
          message: `ADB_SERVER_SOCKET (${rawSocket}) conflicts with ANDROID_ADB_SERVER_PORT=${envPort}.`,
          remedy: 'Match ADB_SERVER_SOCKET and ANDROID_ADB_SERVER_PORT, or use `stim agent-device --platform android`.',
        },
      };
    }
  }

  const effectiveHost = normalizeLoopbackHost(socketHost ?? (rawSocket ? '127.0.0.1' : rawAddress || '127.0.0.1'));
  const effectivePort = socketPort ?? envPort ?? DEFAULT_ADB_SERVER_PORT;
  const callerHomeDir = argentHomeDir(env);
  const scopedHomeDir = argentAdbHomeDir(effectiveHost, effectivePort);

  const scopedLinkRefusal = remoteHomeLinkRefusal(scopedHomeDir);
  if (scopedLinkRefusal) return { refusal: scopedLinkRefusal };

  const configPaths = [join(callerHomeDir, 'config.json'), join(projectRoot, '.argent', 'config.json')];
  if (scopedHomeDir !== callerHomeDir) configPaths.push(join(scopedHomeDir, 'config.json'));

  for (const configPath of configPaths) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch {
      continue;
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.android)) continue;
    const rawConfigured = parsed.android.adbServerPort;
    if (rawConfigured === undefined || rawConfigured === null) continue;
    const configured = parsePort(rawConfigured);
    if (configured !== effectivePort) {
      return {
        refusal: {
          code: 'STIM_BAD_ARG',
          message: `Argent config ${configPath} sets android.adbServerPort=${String(rawConfigured)}, which conflicts with Stim's ADB server port ${effectivePort}.`,
          remedy: `Unset android.adbServerPort in ${configPath} (or match ANDROID_ADB_SERVER_PORT=${effectivePort}), or use \`stim agent-device --platform android\`.`,
        },
      };
    }
  }

  const adbHost = effectiveHost === '::1' ? '[::1]' : '127.0.0.1';
  return { host: effectiveHost, adbHost, port: effectivePort, homeDir: scopedHomeDir };
}

function publish(params: PresencePublishParams): Promise<boolean> {
  return publishPresence(params, PUBLISH_TIMEOUT_MS).catch(() => false);
}

interface ArgentExit {
  code: number | null;
  signal: string | null;
}

async function spawnArgent(invocation: ArgentInvocation, args: string[], env: NodeJS.ProcessEnv): Promise<ArgentExit> {
  let child;
  try {
    child = getExecutor().spawn(invocation.command, [...invocation.args, ...args], {
      stdio: ['inherit', 'inherit', 'inherit'],
      env,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(phaseLine('error', `argent could not start: ${message}`)));
    return { code: 127, signal: null };
  }
  const handlers = [
    ...FORWARDED_SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const),
    ['SIGINT', () => {}] as const,
  ];
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    return await new Promise<ArgentExit>((resolve) => {
      child.once('error', (error) => {
        console.error(chalk.red(phaseLine('error', `argent could not start: ${error.message}`)));
        resolve({ code: 127, signal: null });
      });
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

function writeArgentAgentLog(
  root: string,
  plan: ArgentPlan,
  deviceId: string,
  startedAt: number,
  finishedAt: number,
  exit: ArgentExit,
  presencePublished: boolean,
): void {
  const failed = exit.code !== 0 || exit.signal !== null;
  const durationMs = Math.max(0, finishedAt - startedAt);
  const writer = createNdjsonWriter(join(workspaceLogsDir(root), 'argent-agent.ndjson'), {
    maxBytes: LOG_ROTATE_BYTES,
  });
  writer.write({
    src: 'agent',
    level: failed ? 'error' : 'info',
    event: failed ? 'agent_failed' : 'agent_action',
    startedAt,
    ts: finishedAt,
    durationMs,
    command: plan.tool,
    platform: plan.device.platform,
    deviceId,
    ...(plan.device.slot === 'default' ? {} : { slot: plan.device.slot }),
    ...(plan.gesture ? { gesture: plan.gesture } : {}),
    ...(presencePublished ? { presencePublished: true } : {}),
    msg: `argent ${plan.tool}`,
  });
  writer.close();
}

function exitCodeFromSignal(signal: string | null): number {
  if (!signal) return 1;
  const sig = Object.entries(constants.signals).find(([name]) => name === signal)?.[1];
  return sig !== undefined ? 128 + sig : 1;
}

async function runHostedArgent(root: string, plan: ArgentPlan, json: boolean): Promise<void> {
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
  const { prepareHostedArgentClientArgs } = await import('@stim-cli/agent-driver-argent/plan');
  const {
    defaultHostedArtifactName,
    peekHostedRecordingDest,
    rememberHostedRecordingDest,
    rewriteHostedArtifactPath,
    runHostedAgentExec,
    takeHostedRecordingDest,
    withHostedDeviceSelectors,
  } = await import('../device-host/hosted-agent.ts');

  const prepared = prepareHostedArgentClientArgs(plan);
  const platform = device.platform;
  const target: Omit<PresencePublishParams, 'command' | 'phase'> | null =
    (platform === 'ios' || platform === 'android') && COMMAND_NAME.test(plan.tool)
      ? {
          workspace: root,
          platform,
          ...(device.slot === 'default' ? {} : { slot: device.slot }),
        }
      : null;

  const startedAt = Date.now();
  const started = target ? publish({ ...target, command: plan.tool, phase: 'start' }) : null;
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
            ? resolvePath(prepared.artifact.destPath)
            : (peekHostedRecordingDest(root, hostedSession, 'argent') ??
                resolvePath(defaultHostedArtifactName('recording', localExt)));
        }
        const localExt = prepared.artifact?.ext ?? '.png';
        return resolvePath(prepared.artifact?.destPath ?? defaultHostedArtifactName('screenshot', localExt));
      }
    : undefined;

  let exit: ArgentExit = { code: 1, signal: null };
  let failed = true;
  try {
    let outcome;
    try {
      outcome = await runHostedAgentExec({
        machine: device.machine,
        session: device.session,
        driver: 'argent',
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
          : 'Check the hosting Mac connection with `stim doctor` and retry.';
      return refuse({ code, message: error instanceof Error ? error.message : String(error), remedy }, json);
    }

    const { result, writtenDest, artifactError } = outcome;
    if (result.refusal) {
      return refuse({ ...result.refusal, remedy: withHostedDeviceSelectors(result.refusal.remedy, device) }, json);
    }

    exit = { code: result.code, signal: result.signal };
    failed = exit.code !== 0 || exit.signal !== null;

    if (!failed && prepared.artifact?.kind === 'record-start') {
      const ext = prepared.artifact.ext ?? '.mp4';
      const dest = resolvePath(prepared.artifact.destPath ?? defaultHostedArtifactName('recording', ext));
      rememberHostedRecordingDest(root, device.session, 'argent', dest);
    }

    if (artifactError) {
      exit = { code: 1, signal: null };
      failed = true;
      const isRecording = prepared.artifact?.kind === 'record-stop';
      return refuse(
        {
          code: 'STIM_IO_ERROR',
          message: `Could not transfer hosted ${isRecording ? 'recording' : 'screenshot'} to ${artifactError.destPath}: ${artifactError.message}`,
          remedy: isRecording
            ? withHostedDeviceSelectors(
                'Fix the output path, directory permissions, disk space, or host connection, then retry `stim argent screen-recording-stop` to download the recording.',
                device,
              )
            : 'Check directory permissions and free disk space, then retry the screenshot.',
        },
        json,
      );
    }

    if (writtenDest !== null && prepared.artifact?.kind === 'record-stop') {
      takeHostedRecordingDest(root, device.session, 'argent');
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
    const finishedAt = Date.now();
    let publishedEnd = false;
    if (target) {
      await started;
      publishedEnd = await publish({
        ...target,
        command: plan.tool,
        phase: 'end',
        ...(!failed && plan.gesture ? { gesture: plan.gesture } : {}),
      });
    }
    writeArgentAgentLog(root, plan, device.session, startedAt, finishedAt, exit, publishedEnd);
  }
}

async function runArgent(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  const { argentArgs, argentHelpOrVersion, planArgent } = await import('@stim-cli/agent-driver-argent/plan');

  const helpOrVersion = argentHelpOrVersion(argv);
  if (helpOrVersion) {
    if ('refusal' in helpOrVersion) return refuse(helpOrVersion.refusal, json);
    const contactsServer = helpOrVersion.args[0] === 'run' && helpOrVersion.args[1] !== '--help';
    if (contactsServer) {
      const linkRefusal = remoteLinkRefusal(process.env);
      if (linkRefusal) return refuse(linkRefusal, json);
    }
    const invocation = resolveArgentInvocation(process.env, { projectRoot: process.cwd() });
    if (!invocation) return refuse(missingArgentRefusal(), json);
    const exit = await spawnArgent(invocation, helpOrVersion.args, process.env);
    process.exitCode = exit.signal ? exitCodeFromSignal(exit.signal) : (exit.code ?? 1);
    return;
  }

  const root = await findCommandWorkspaceAsync(process.cwd(), repoRootAsync, (line) => console.error(line));
  if (!root) return refuseNoProject({ json });

  let project = getProject(root);
  let state = readWorkspaceState(root);
  const androidAdbProbe = resolveAndroidAdbTarget(process.env, root);
  const androidDiscoveryOpts =
    'refusal' in androidAdbProbe
      ? { skipAndroidDiscovery: true }
      : { androidEnv: applyAndroidAdbEnv(process.env, androidAdbProbe) };
  let plan = planArgent(await resolveWorkspaceDevices(root, project, state, androidDiscoveryOpts), argv);
  if ('refusal' in plan) return refuse(plan.refusal, json);

  if (plan.device.kind === 'hosted') {
    return runHostedArgent(root, plan, json);
  }

  const invocation = resolveArgentInvocation(process.env, { projectRoot: root });
  if (!invocation) return refuse(missingArgentRefusal(), json);

  const linkRefusal = remoteLinkRefusal(process.env);
  if (linkRefusal) return refuse(linkRefusal, json);

  const androidAdb = plan.device.platform === 'android' ? androidAdbProbe : null;
  if (androidAdb && 'refusal' in androidAdb) return refuse(androidAdb.refusal, json);

  if (needsRevive(project, state, plan.device)) {
    const failed = await reviveWorkspaceDevice(root, plan.device, {
      commandName: 'stim argent',
      binaryName: 'argent',
      env: androidAdb ? applyAndroidAdbEnv(process.env, androidAdb) : process.env,
      note: (line) => console.error(line),
    });
    if (failed) return refuse(failed.refusal, json, failed.exitCode);
    project = getProject(root);
    state = readWorkspaceState(root);
    plan = planArgent(await resolveWorkspaceDevices(root, project, state, androidDiscoveryOpts), argv);
    if ('refusal' in plan) return refuse(plan.refusal, json);
  }

  const built = argentArgs(plan);
  if ('refusal' in built) return refuse(built.refusal, json);

  const childEnv: NodeJS.ProcessEnv = {
    ...(androidAdb ? applyAndroidAdbEnv(process.env, androidAdb) : process.env),
    ARGENT_UDID: built.deviceId,
  };
  if (androidAdb) {
    mkdirSync(androidAdb.homeDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(androidAdb.homeDir, 0o700);
    childEnv.ARGENT_HOME_DIR = androidAdb.homeDir;
  }

  const platform = plan.device.platform;
  const target: Omit<PresencePublishParams, 'command' | 'phase'> | null =
    (platform === 'ios' || platform === 'android') && COMMAND_NAME.test(plan.tool)
      ? {
          workspace: root,
          platform,
          ...(plan.device.slot === 'default' ? {} : { slot: plan.device.slot }),
          ...(plan.device.kind === 'physical' ? { physical: true } : {}),
        }
      : null;

  const startedAt = Date.now();
  const started = target ? publish({ ...target, command: plan.tool, phase: 'start' }) : null;
  let exit: ArgentExit = { code: 127, signal: null };
  let failed = true;
  try {
    exit = await spawnArgent(invocation, built.args, childEnv);
    failed = exit.code !== 0 || exit.signal !== null;
    process.exitCode = exit.signal ? exitCodeFromSignal(exit.signal) : (exit.code ?? 1);
  } finally {
    const finishedAt = Date.now();
    let publishedEnd = false;
    if (target) {
      await started;
      publishedEnd = await publish({
        ...target,
        command: plan.tool,
        phase: 'end',
        ...(!failed && plan.gesture ? { gesture: plan.gesture } : {}),
      });
    }
    writeArgentAgentLog(root, plan, built.deviceId, startedAt, finishedAt, exit, publishedEnd);
  }
}

const argent: Op = defineOp({
  name: 'argent',
  arguments: '[args...]',
  description:
    "Run an Argent device tool on this workspace's device: Stim injects the workspace device ID, blocks lifecycle and host-wide tools, revives an idle workspace first, publishes live presence, and records actions in stim logs.",
  passThrough: true,
  run: async ({ args }) => {
    await runArgent([...args]);
  },
});

export default argent;
