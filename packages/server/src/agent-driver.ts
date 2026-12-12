import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  HostedAgentExecResult,
  HostedAgentPlatform,
  HostedAgentRefusal,
  HostedAgentTarget,
} from '@stim-cli/agent-driver';
import { deviceHostArea, isJsonObject, type BuiltinAgentDriver, type HostedAgentGrant } from '@stim-cli/core/state';
import type { HostedPresence } from './hosted-presence.ts';

export type AgentAccess = { grant: HostedAgentGrant; notice?: string };

export interface HostedAgentExecutorOptions {
  /** Reads the host's configured `hosting.agentDriver` value ('none' | 'auto' | 'agent-device' | 'argent'). */
  setting: () => unknown;
  /** Reads the current host process environment. */
  env: () => NodeJS.ProcessEnv;
  /** Resolves a hosted session's private area on disk; defaults to `deviceHostArea(session)`. */
  sessionArea?: (session: string) => string;
  /** Optional hosted presence hub for publishing agent actions and snapshot trees. */
  presence?: Pick<HostedPresence, 'observeSnapshot' | 'recordAction' | 'forget'>;
  /** Maximum inline artifact bytes transferred over RPC (default 8 MiB, within NoiseSocket 16 MiB server cap). */
  maxArtifactBytes?: number;
  /** Default command timeout in ms (default 60_000). */
  defaultTimeoutMs?: number;
  /** Maximum UTF-8 bytes kept for stdout and stderr combined (default 2 MiB). */
  maxOutputBytes?: number;
  /** Optional override for resolving `agent-device` in tests. */
  resolveAgentDeviceBin?: (env: NodeJS.ProcessEnv) => { command: string; args: string[] } | null;
  /** Optional override for resolving `argent` in tests. */
  resolveArgentBin?: (env: NodeJS.ProcessEnv) => { command: string; args: string[] } | null;
}

export interface HostedAgentExecInput {
  target: HostedAgentTarget;
  driver: BuiltinAgentDriver;
  args: string[];
  timeoutMs?: number;
  artifactExt?: string;
  signal?: AbortSignal;
}

interface ActiveRun {
  kill: () => void;
  done: Promise<void>;
}

interface ActiveRecording {
  driver: BuiltinAgentDriver;
  tempPath: string;
  ext: string;
}

interface ChildExit {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

/** 8 MiB raw -> ~10.67 MiB base64, safely inside NoiseSocket's 16 MiB MAX_SERVER_MESSAGE_BYTES limit. */
const DEFAULT_MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MIN_AGENT_DEVICE_VERSION = [0, 21, 30] as const;
const KILL_GRACE_MS = 2000;
const DAEMON_STOP_TIMEOUT_MS = 10_000;
const TOOL_SERVER_FILE = /^tool-server(?:-.*)?\.json$/;
const SESSION_LOST =
  /Error \(SESSION_NOT_FOUND\)|"code":\s*"SESSION_NOT_FOUND"|requires an active app session on the target device/;

function refusedResult(refusal: HostedAgentRefusal): HostedAgentExecResult {
  return { code: 1, signal: null, stdout: '', stderr: '', refusal };
}

function versionAtLeast(version: string | null, wanted: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  const [wantMajor, wantMinor, wantPatch] = wanted;
  if (major !== wantMajor) return Number(major) > wantMajor;
  if (minor !== wantMinor) return Number(minor) > wantMinor;
  return Number(patch) >= wantPatch;
}

function readAgentDevicePackageVersion(scriptPath: string | undefined): string | null {
  if (!scriptPath) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dirname(scriptPath), '..', 'package.json'), 'utf8'));
    return isJsonObject(parsed) && typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
}

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::0' ||
    normalized === ''
  );
}

const noop = (): void => {};

async function argentHomeHasRemoteLink(homeDir: string): Promise<string | null> {
  try {
    const { argentLinkConfigPath } = await import('@stim-cli/agent-driver-argent/call-log');
    const raw = readFileSync(argentLinkConfigPath({ ARGENT_HOME_DIR: homeDir }), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      isJsonObject(parsed) &&
      typeof parsed.url === 'string' &&
      parsed.url.trim() !== '' &&
      typeof parsed.host === 'string' &&
      typeof parsed.port === 'number'
    ) {
      return 'link.json';
    }
  } catch {}
  let entries: string[];
  try {
    entries = readdirSync(homeDir);
  } catch {
    return null;
  }
  for (const file of entries) {
    if (!TOOL_SERVER_FILE.test(file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(homeDir, file), 'utf8'));
      if (!isJsonObject(parsed)) continue;
      const remoteHost = typeof parsed.host === 'string' && !isLoopbackHost(parsed.host);
      let remoteUrl = false;
      if (typeof parsed.url === 'string' && parsed.url.trim() !== '') {
        try {
          remoteUrl = !isLoopbackHost(new URL(parsed.url).hostname);
        } catch {
          remoteUrl = true;
        }
      }
      if (remoteHost || remoteUrl) return file;
    } catch {}
  }
  return null;
}

function loopbackAdbPort(env: NodeJS.ProcessEnv): number {
  const raw = env.ANDROID_ADB_SERVER_PORT?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return 5037;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {}
}

function devicePolicy(target: Extract<HostedAgentTarget, { platform: 'ios' | 'android' }>): Record<string, unknown> {
  const selector = target.platform === 'ios' ? 'udid' : 'serial';
  const id = target.platform === 'ios' ? target.udid : target.serial;
  return {
    version: 1,
    devices: { allow: [{ [selector]: id }] },
    capabilities: { deny: ['device-shutdown'] },
  };
}

/**
 * Executes hosted `agent-device` and `argent` CLI commands directly on the hosting Mac for `device-host.agent.exec`.
 * Replaces the legacy HTTP proxy bridge: commands arrive over the authenticated `device-host` WebSocket, are
 * validated by the shared driver planners, run in session-private state directories, and return stdout, stderr,
 * exit status, and any bounded output artifact bytes directly in the RPC reply.
 */
export class HostedAgentExecutor {
  private readonly options: HostedAgentExecutorOptions;
  private readonly sessions = new Map<string, AgentAccess>();
  private readonly active = new Map<string, Set<ActiveRun>>();
  private readonly recordings = new Map<string, ActiveRecording>();
  private closed = false;

  constructor(options: HostedAgentExecutorOptions) {
    this.options = options;
  }

  private area(session: string): string {
    return this.options.sessionArea ? this.options.sessionArea(session) : deviceHostArea(session);
  }

  private async resolveAgentDevice(env: NodeJS.ProcessEnv): Promise<{ command: string; args: string[] } | null> {
    if (this.options.resolveAgentDeviceBin) return this.options.resolveAgentDeviceBin(env);
    try {
      const { resolveAgentDevice } = await import('@stim-cli/agent-driver-agent-device/agent-device-bin');
      const resolved = resolveAgentDevice(env);
      const version = readAgentDevicePackageVersion(resolved.args[0]);
      if (version !== null && !versionAtLeast(version, MIN_AGENT_DEVICE_VERSION)) return null;
      return { command: resolved.command, args: resolved.args };
    } catch {
      return null;
    }
  }

  private async resolveArgent(env: NodeJS.ProcessEnv): Promise<{ command: string; args: string[] } | null> {
    if (this.options.resolveArgentBin) return this.options.resolveArgentBin(env);
    const { resolveArgentHostBin } = await import('@stim-cli/agent-driver-argent/argent-bin');
    return resolveArgentHostBin(env);
  }

  /** Evaluates the current `hosting.agentDriver` setting and installed drivers for `platform`. */
  async grantFor(platform: HostedAgentPlatform): Promise<AgentAccess> {
    const setting = this.options.setting();
    if (setting === undefined || setting === 'none') return { grant: { driver: 'none' } };
    const env = this.options.env();

    if (setting === 'auto') {
      const available: BuiltinAgentDriver[] = [];
      if (await this.resolveAgentDevice(env)) available.push('agent-device');
      if (platform !== 'macos' && (await this.resolveArgent(env))) available.push('argent');
      if (available.length === 0) {
        return {
          grant: { driver: 'none' },
          notice:
            platform === 'macos'
              ? 'hosting.agentDriver is auto, but agent-device is not installed on the hosting Mac.'
              : 'hosting.agentDriver is auto, but neither agent-device nor argent is installed on the hosting Mac.',
        };
      }
      const primary = available.length === 1 ? (available[0] ?? 'agent-device') : 'auto';
      return { grant: { driver: primary, drivers: available } };
    }

    if (setting === 'agent-device') {
      if (await this.resolveAgentDevice(env)) {
        return { grant: { driver: 'agent-device', drivers: ['agent-device'] } };
      }
      return {
        grant: { driver: 'none' },
        notice:
          'hosting.agentDriver is agent-device, but agent-device (0.21.30 or later) is not installed on the hosting Mac.',
      };
    }

    if (setting === 'argent') {
      if (platform === 'macos') {
        return {
          grant: { driver: 'none' },
          notice:
            "Hosted argent is not supported on macOS until Argent's macOS helper aligns with Stim's supervisor. Set hosting.agentDriver to auto or agent-device to drive hosted macOS apps.",
        };
      }
      if (await this.resolveArgent(env)) {
        return { grant: { driver: 'argent', drivers: ['argent'] } };
      }
      return {
        grant: { driver: 'none' },
        notice: 'hosting.agentDriver is argent, but @swmansion/argent is not installed on the hosting Mac.',
      };
    }

    return {
      grant: { driver: 'none' },
      notice: `hosting.agentDriver names ${JSON.stringify(setting)}, which this stim-server does not support.`,
    };
  }

  /** Records a running hosted session so `app.launch` / `app.attach` can advertise its available agent drivers. */
  async appRunning(session: string, platform: HostedAgentPlatform): Promise<AgentAccess> {
    const access = await this.grantFor(platform);
    this.sessions.set(session, access);
    return access;
  }

  /** What `app.launch` and `app.attach` report for `session`; undefined before the app is recorded running. */
  access(session: string): AgentAccess | undefined {
    return this.sessions.get(session);
  }

  /** Stops active child processes, cleans up temp artifacts and session agent daemon for `session`. */
  async appStopped(session: string): Promise<void> {
    this.sessions.delete(session);
    this.options.presence?.forget(session);

    const active = this.active.get(session);
    if (active) {
      const runs = [...active];
      for (const run of runs) run.kill();
      await Promise.allSettled(runs.map((run) => run.done));
      this.active.delete(session);
    }

    const recording = this.recordings.get(session);
    if (recording) {
      this.recordings.delete(session);
      rmSync(recording.tempPath, { force: true });
    }

    const area = this.area(session);
    rmSync(join(area, 'agent-artifacts'), { recursive: true, force: true });

    const stateDir = join(area, 'agent-device');
    if (existsSync(join(stateDir, 'daemon.json'))) {
      const bin = await this.resolveAgentDevice(this.options.env());
      if (bin) {
        const stopEnv: NodeJS.ProcessEnv = { ...this.options.env(), AGENT_DEVICE_STATE_DIR: stateDir };
        delete stopEnv.AGENT_DEVICE_DAEMON_BASE_URL;
        delete stopEnv.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
        delete stopEnv.AGENT_DEVICE_CONFIG;
        await this.spawnTracked(
          session,
          bin.command,
          [...bin.args, 'daemon', 'stop', '--state-dir', stateDir],
          stopEnv,
          DAEMON_STOP_TIMEOUT_MS,
        ).catch(() => undefined);
      }
    }
  }

  private checkDriverPermission(driver: BuiltinAgentDriver): HostedAgentRefusal | null {
    const setting = this.options.setting();
    if (setting === undefined || setting === 'none') {
      return {
        code: 'STIM_HOSTING_REFUSED',
        message: 'Hosted agent control is disabled on this Mac (hosting.agentDriver is none).',
        remedy: `On the hosting Mac, run \`stim settings set hosting.agentDriver auto\` (or \`${driver}\`).`,
      };
    }
    if (setting === 'auto' || setting === driver) return null;
    return {
      code: 'STIM_HOSTING_REFUSED',
      message: `This hosting Mac allows only hosting.agentDriver=${String(setting)}, not ${driver}.`,
      remedy: `Use \`stim ${String(setting)}\` or set \`hosting.agentDriver\` to \`auto\` or \`${driver}\` on the hosting Mac.`,
    };
  }

  private spawnTracked(
    session: string,
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ChildExit> {
    const maxOutputBytes = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    return new Promise<ChildExit>((resolve) => {
      if (this.closed || signal?.aborted) {
        resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: false, aborted: true });
        return;
      }

      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        resolve({ code: 127, signal: null, stdout: '', stderr: `${message}\n`, timedOut: false, aborted: false });
        return;
      }

      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killTimer: NodeJS.Timeout | undefined;
      let forceKillTimer: NodeJS.Timeout | undefined;
      let outBytes = 0;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];

      const stopChild = () => {
        if (settled) return;
        killProcessGroup(child, 'SIGTERM');
        forceKillTimer ??= setTimeout(() => killProcessGroup(child, 'SIGKILL'), KILL_GRACE_MS);
        forceKillTimer.unref();
      };

      const onAbort = () => {
        aborted = true;
        stopChild();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      killTimer = setTimeout(() => {
        timedOut = true;
        stopChild();
      }, timeoutMs);
      killTimer.unref();

      let resolveDone: () => void = noop;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const entry: ActiveRun = { kill: onAbort, done };
      let set = this.active.get(session);
      if (!set) {
        set = new Set();
        this.active.set(session, set);
      }
      set.add(entry);

      const finish = (code: number | null, exitSignal: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(forceKillTimer);
        signal?.removeEventListener('abort', onAbort);
        const current = this.active.get(session);
        current?.delete(entry);
        if (current && current.size === 0) this.active.delete(session);
        resolveDone();
        resolve({
          code,
          signal: exitSignal,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          timedOut,
          aborted,
        });
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (outBytes >= maxOutputBytes) return;
        const take = chunk.subarray(0, Math.max(0, maxOutputBytes - outBytes));
        outBytes += take.length;
        outChunks.push(take);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (outBytes >= maxOutputBytes) return;
        const take = chunk.subarray(0, Math.max(0, maxOutputBytes - outBytes));
        outBytes += take.length;
        errChunks.push(take);
      });
      child.once('error', (error) => {
        errChunks.push(Buffer.from(`${error.message}\n`, 'utf8'));
        finish(127, null);
      });
      child.once('close', (code, exitSignal) => finish(code, exitSignal));
    });
  }

  private readArtifact(
    tempPath: string,
    ext: string,
  ): { artifact: { base64: string; bytes: number; ext: string } } | { refusal: HostedAgentRefusal } | null {
    if (!existsSync(tempPath)) return null;
    const maxBytes = this.options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
    try {
      const stat = statSync(tempPath);
      if (!stat.isFile()) return null;
      if (stat.size > maxBytes) {
        const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
        return {
          refusal: {
            code: 'STIM_ARTIFACT_TOO_LARGE',
            message: `The captured artifact (${stat.size} bytes) exceeds the ${limitMb} MiB RPC transfer limit.`,
            remedy: 'Capture a shorter recording or smaller screenshot.',
          },
        };
      }
      const bytes = readFileSync(tempPath);
      return { artifact: { base64: bytes.toString('base64'), bytes: bytes.length, ext } };
    } finally {
      rmSync(tempPath, { force: true });
    }
  }

  /** Validates and executes one `device-host.agent.exec` command on the verified hosted target. */
  async exec(input: HostedAgentExecInput): Promise<HostedAgentExecResult> {
    if (this.closed) {
      return refusedResult({
        code: 'STIM_HOSTING_REFUSED',
        message: 'stim-server is closing.',
        remedy: 'Retry once stim-server is running again.',
      });
    }

    const permissionRefusal = this.checkDriverPermission(input.driver);
    if (permissionRefusal) return refusedResult(permissionRefusal);

    const hostEnv = this.options.env();
    const timeoutMs = Math.min(
      Math.max(input.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, 1000),
      MAX_TIMEOUT_MS,
    );
    const area = this.area(input.target.session);
    const artifactsDir = join(area, 'agent-artifacts');
    const artifactPath = (kind: 'screenshot' | 'recording', ext: string): string => {
      mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
      return join(artifactsDir, `${kind}-${randomUUID()}${ext}`);
    };
    const existingRecording = this.recordings.get(input.target.session) ?? null;

    if (input.driver === 'agent-device') {
      const { planHostedAgentDevice, REOPENABLE_COMMANDS } = await import('@stim-cli/agent-driver-agent-device/plan');
      const planned = planHostedAgentDevice(input.target, input.args, {
        artifactPath,
        artifactExt: input.artifactExt,
        activeRecording: existingRecording?.driver === 'agent-device' ? existingRecording : null,
      });
      if ('refusal' in planned) return refusedResult(planned.refusal);

      const bin = await this.resolveAgentDevice(hostEnv);
      if (!bin) {
        return refusedResult({
          code: 'STIM_NO_DEVICE',
          message: 'agent-device (0.21.30 or later) is not installed on the hosting Mac.',
          remedy: 'Install it on the hosting Mac: npm install --global --prefix "$HOME/.local" agent-device',
        });
      }

      const stateDir = join(area, 'agent-device');
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const childEnv: NodeJS.ProcessEnv = {
        ...hostEnv,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_MACOS_APP_BACKEND: 'native',
      };
      delete childEnv.AGENT_DEVICE_DAEMON_BASE_URL;
      delete childEnv.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
      delete childEnv.AGENT_DEVICE_CONFIG;

      if (input.target.platform === 'ios' || input.target.platform === 'android') {
        const policyPath = join(stateDir, 'policy.json');
        writeFileSync(policyPath, `${JSON.stringify(devicePolicy(input.target))}\n`, { mode: 0o600 });
        childEnv.AGENT_DEVICE_DAEMON_POLICY = policyPath;
      }

      this.options.presence?.recordAction(input.target.session, planned.command, 'start');
      let exit: ChildExit;
      try {
        exit = await this.spawnTracked(
          input.target.session,
          bin.command,
          [...bin.args, ...planned.args],
          childEnv,
          timeoutMs,
          input.signal,
        );
        if (
          !exit.aborted &&
          !exit.timedOut &&
          exit.signal === null &&
          exit.code !== 0 &&
          input.target.bundleId &&
          REOPENABLE_COMMANDS.has(planned.command) &&
          SESSION_LOST.test(`${exit.stdout}${exit.stderr}`)
        ) {
          const openArgs =
            input.target.platform === 'ios'
              ? [
                  'open',
                  input.target.bundleId,
                  '--platform',
                  'ios',
                  '--udid',
                  input.target.udid,
                  '--session',
                  planned.sessionName,
                ]
              : input.target.platform === 'android'
                ? [
                    'open',
                    input.target.bundleId,
                    '--platform',
                    'android',
                    '--serial',
                    input.target.serial,
                    '--session',
                    planned.sessionName,
                  ]
                : [
                    'open',
                    input.target.bundleId,
                    '--platform',
                    'macos',
                    '--surface',
                    'app',
                    '--session',
                    planned.sessionName,
                  ];
          const reopened = await this.spawnTracked(
            input.target.session,
            bin.command,
            [...bin.args, ...openArgs],
            { ...childEnv, AGENT_DEVICE_RELAUNCH: 'false' },
            timeoutMs,
            input.signal,
          );
          if (reopened.code === 0 && reopened.signal === null) {
            exit = await this.spawnTracked(
              input.target.session,
              bin.command,
              [...bin.args, ...planned.args],
              childEnv,
              timeoutMs,
              input.signal,
            );
          }
        }
      } finally {
        this.options.presence?.recordAction(input.target.session, planned.command, 'end');
      }

      if (planned.command === 'snapshot' && exit.code === 0 && exit.stdout) {
        this.options.presence?.observeSnapshot(input.target.session, exit.stdout);
      }

      return this.finalizeResult(input.target.session, 'agent-device', exit, planned.artifactOp);
    }

    // driver === 'argent'
    const { planHostedArgent } = await import('@stim-cli/agent-driver-argent/plan');
    const planned = planHostedArgent(input.target, input.args, {
      artifactPath,
      artifactExt: input.artifactExt,
      activeRecording: existingRecording?.driver === 'argent' ? existingRecording : null,
    });
    if ('refusal' in planned) return refusedResult(planned.refusal);

    const bin = await this.resolveArgent(hostEnv);
    if (!bin) {
      return refusedResult({
        code: 'STIM_NO_DEVICE',
        message: 'Argent (`@swmansion/argent`) is not installed on the hosting Mac.',
        remedy: 'Install it on the hosting Mac: npm install --global @swmansion/argent',
      });
    }

    const argentHome = join(area, 'argent');
    mkdirSync(argentHome, { recursive: true, mode: 0o700 });
    const remoteFile = await argentHomeHasRemoteLink(argentHome);
    if (remoteFile) {
      return refusedResult({
        code: 'STIM_BAD_ARG',
        message: `Hosted argent cannot run while ${remoteFile} in the session Argent home points to a remote tool-server.`,
        remedy: 'Remove the remote Argent link on the hosting Mac and retry.',
      });
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...hostEnv,
      ARGENT_HOME_DIR: argentHome,
      ARGENT_UDID: planned.deviceId,
      ARGENT_ALLOWED_DEVICES: planned.deviceId,
    };
    delete childEnv.ARGENT_TOOLS_URL;
    if (input.target.platform === 'ios') {
      childEnv.ARGENT_SIMULATOR_WATCH_UDIDS = planned.deviceId;
    } else if (input.target.platform === 'android') {
      const adbPort = loopbackAdbPort(hostEnv);
      childEnv.ANDROID_ADB_SERVER_ADDRESS = '127.0.0.1';
      childEnv.ANDROID_ADB_SERVER_PORT = String(adbPort);
      delete childEnv.ADB_SERVER_SOCKET;
    }

    this.options.presence?.recordAction(input.target.session, planned.tool, 'start');
    let exit: ChildExit | undefined;
    try {
      exit = await this.spawnTracked(
        input.target.session,
        bin.command,
        [...bin.args, ...planned.args],
        childEnv,
        timeoutMs,
        input.signal,
      );
    } finally {
      const failed = !exit || exit.code !== 0 || exit.signal !== null;
      this.options.presence?.recordAction(
        input.target.session,
        planned.tool,
        'end',
        !failed && planned.gesture ? planned.gesture : undefined,
      );
    }

    return this.finalizeResult(input.target.session, 'argent', exit, planned.artifactOp);
  }

  private finalizeResult(
    session: string,
    driver: BuiltinAgentDriver,
    exit: ChildExit,
    artifactOp: { kind: 'screenshot' | 'record-start' | 'record-stop'; tempPath: string; ext: string } | null,
  ): HostedAgentExecResult {
    const base: HostedAgentExecResult = {
      code: exit.code,
      signal: exit.signal,
      stdout: exit.stdout,
      stderr: exit.timedOut
        ? `${exit.stderr}${exit.stderr && !exit.stderr.endsWith('\n') ? '\n' : ''}Hosted ${driver} command timed out.\n`
        : exit.stderr,
    };

    if (!artifactOp) return base;

    if (artifactOp.kind === 'screenshot') {
      if (exit.code === 0 && exit.signal === null) {
        const read = this.readArtifact(artifactOp.tempPath, artifactOp.ext);
        if (read && 'refusal' in read) return { ...base, code: 1, refusal: read.refusal };
        if (read && 'artifact' in read) return { ...base, artifact: read.artifact };
      } else {
        rmSync(artifactOp.tempPath, { force: true });
      }
      return base;
    }

    if (artifactOp.kind === 'record-start') {
      if (exit.code === 0 && exit.signal === null) {
        this.recordings.set(session, { driver, tempPath: artifactOp.tempPath, ext: artifactOp.ext });
      } else {
        rmSync(artifactOp.tempPath, { force: true });
      }
      return base;
    }

    // record-stop
    this.recordings.delete(session);
    if (exit.code === 0 && exit.signal === null) {
      const read = this.readArtifact(artifactOp.tempPath, artifactOp.ext);
      if (read && 'refusal' in read) return { ...base, code: 1, refusal: read.refusal };
      if (read && 'artifact' in read) return { ...base, artifact: read.artifact };
    } else {
      rmSync(artifactOp.tempPath, { force: true });
    }
    return base;
  }

  async close(): Promise<void> {
    this.closed = true;
    const sessions = new Set<string>([...this.sessions.keys(), ...this.active.keys(), ...this.recordings.keys()]);
    await Promise.allSettled([...sessions].map((session) => this.appStopped(session)));
  }
}
