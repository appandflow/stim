import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type {
  HostedAgentArtifact,
  HostedAgentExecResult,
  HostedAgentPlatform,
  HostedAgentRefusal,
  HostedAgentTarget,
} from '@stim-cli/agent-driver';
import { MAX_SERVER_MESSAGE_BYTES } from '@stim-cli/core/noise-session';
import { captureProcessIdentity, inspectProcessIdentity, type ProcessRecord } from '@stim-cli/core/process-identity';
import {
  MAX_HOSTED_AGENT_ARTIFACT_BYTES,
  MAX_HOSTED_AGENT_ARTIFACT_CHUNK_BYTES,
  type DeviceHostAgentArtifactChunkResult,
} from '@stim-cli/core/protocol';
import {
  deviceHostArea,
  HOSTED_ARTIFACT_PATH_PLACEHOLDER,
  isJsonObject,
  type BuiltinAgentDriver,
  type HostedAgentGrant,
} from '@stim-cli/core/state';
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
  /** Maximum artifact bytes registered for chunked RPC transfer (default 512 MiB). */
  maxArtifactBytes?: number;
  /** Maximum UTF-8 bytes of the full serialized JSON RPC reply (default MAX_SERVER_MESSAGE_BYTES - 64 KiB). */
  maxReplyBytes?: number;
  /** Default command timeout in ms (default 60_000). */
  defaultTimeoutMs?: number;
  /** Timeout for `agent-device daemon stop` during teardown (defaults to AGENT_DEVICE_RETIRE_MS). */
  daemonStopTimeoutMs?: number;
  /** Maximum duration of a hosted recording before automatic stop (default 10 minutes). */
  recordingMaxDurationMs?: number;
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
  /** Re-proves session ownership and live device identity immediately before spawning a driver process. */
  verifyTarget?: () => HostedAgentTarget;
}

interface ActiveRun {
  kill: () => void;
  done: Promise<void>;
}

interface ActiveRecording {
  driver: BuiltinAgentDriver;
  agentSession: string;
  target: HostedAgentTarget;
  tempPath?: string;
  ext: string;
  inFlight: 'starting' | 'active' | 'stopping' | 'auto-stopped';
  timer?: ReturnType<typeof setTimeout>;
  autoStopPromise?: Promise<HostedAgentExecResult>;
  autoStoppedResult?: HostedAgentExecResult;
}

interface ChildExit {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

type FinalizeArtifactOp =
  | { kind: 'screenshot'; tempPath: string; ext: string }
  | { kind: 'record-start'; tempPath?: string; ext: string }
  | { kind: 'record-stop'; tempPath?: string; ext: string; allowedRoots?: string[] };

interface PendingRecordingMeta {
  driver: BuiltinAgentDriver;
  agentSession: string;
  ext: string;
  result: HostedAgentExecResult;
}

interface RegisteredArtifact {
  id: string;
  kind: 'screenshot' | 'recording';
  path: string;
  bytes: number;
  sha256: string;
  lastReadAt: number | null;
  eofRead: boolean;
  inFlightReads: number;
  recording?: PendingRecordingMeta;
}

interface ToolServerSnapshotEntry {
  pid: number;
  mtimeMs: number;
}

const DEFAULT_MAX_ARTIFACT_BYTES = MAX_HOSTED_AGENT_ARTIFACT_BYTES;
const MAX_ARTIFACT_CHUNK_BYTES = MAX_HOSTED_AGENT_ARTIFACT_CHUNK_BYTES;
const MAX_SCREENSHOT_ARTIFACTS_PER_SESSION = 4;
const MAX_RECORDING_ARTIFACTS_PER_SESSION = 4;
const MAX_PROTECTED_RECORDING_ARTIFACTS_PER_SESSION = 16;
const ACTIVE_TRANSFER_PROTECT_MS = 60_000;
const OPEN_READ_NOFOLLOW =
  fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
const DEFAULT_MAX_REPLY_BYTES = MAX_SERVER_MESSAGE_BYTES - 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_RECORDING_MAX_DURATION_MS = 10 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MIN_AGENT_DEVICE_VERSION = [0, 21, 30] as const;
const KILL_GRACE_MS = 2000;
const PID_POLL_MS = 25;
const TOOL_SERVER_FILE = /^tool-server(?:-.*)?\.json$/;
const SESSION_LOST =
  /Error \(SESSION_NOT_FOUND\)|"code":\s*"SESSION_NOT_FOUND"|requires an active app session on the target device/;
const ARGENT_RECORDING_PATH_KEYS = [
  'video',
  'filePath',
  'videoPath',
  'outputPath',
  'recordingPath',
  'path',
  'file',
  'output',
] as const;
const VIDEO_PATH_PATTERN =
  /(?:\/[^\s"'`<>|]+\.(?:mp4|mov|webm|mkv|m4v))|(?:[A-Za-z]:\\[^\s"'`<>|]+\.(?:mp4|mov|webm|mkv|m4v))/gi;

function stopAgentDeviceCmd(name: string): string {
  return name && name !== 'stim-hosted'
    ? `stim agent-device record stop --session ${name}`
    : 'stim agent-device record stop';
}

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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'EPERM');
  }
}

async function readProcessCommandLine(pid: number): Promise<string | null> {
  if (process.platform === 'win32') return null;
  return new Promise<string | null>((resolve) => {
    execFile(
      'ps',
      ['-p', String(pid), '-ww', '-o', 'args='],
      { timeout: 2000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const line = stdout.trim();
        resolve(line || null);
      },
    );
  });
}

function matchesArgentToolServerCommand(cmdLine: string, expectedBundlePath: string | null): boolean {
  const trimmed = cmdLine.trim();
  if (!trimmed) return false;
  if (expectedBundlePath) {
    if (trimmed.includes(expectedBundlePath)) return true;
    try {
      const realExpected = realpathSync(expectedBundlePath);
      if (trimmed.includes(realExpected)) return true;
    } catch {}
    return false;
  }
  return /\btool-server(?:\.[cm]?js)?\b/.test(trimmed) && /\bargent\b/i.test(trimmed);
}

async function waitForIdentityExit(record: ProcessRecord, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = inspectProcessIdentity(record);
    if (state === 'gone' || state === 'different') return true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, PID_POLL_MS);
      timer.unref();
    });
  }
  const finalState = inspectProcessIdentity(record);
  return finalState === 'gone' || finalState === 'different';
}

function parseLsofCwd(stdout: string, pid: number): string | null {
  let matchingPid = false;
  let sawCwd = false;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('p')) {
      matchingPid = line.slice(1) === String(pid);
      sawCwd = false;
    } else if (matchingPid && line === 'fcwd') {
      sawCwd = true;
    } else if (matchingPid && sawCwd && line.startsWith('n')) {
      const path = line.slice(1);
      return path || null;
    }
  }
  return null;
}

async function readProcessCwd(pid: number): Promise<string | null> {
  if (process.platform === 'win32') return null;
  if (process.platform === 'linux') {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  return new Promise<string | null>((resolve) => {
    execFile(
      'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      { timeout: 2000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(parseLsofCwd(stdout, pid));
      },
    );
  });
}

function isSameOrInsideDir(candidatePath: string, rootDir: string): boolean {
  if (!existsSync(rootDir) || !existsSync(candidatePath)) return false;
  try {
    const realRoot = realpathSync(rootDir);
    const realCandidate = realpathSync(candidatePath);
    if (realCandidate === realRoot) return true;
    const rel = relative(realRoot, realCandidate);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function snapshotToolServerFiles(argentHome: string): Map<string, ToolServerSnapshotEntry> {
  const snapshot = new Map<string, ToolServerSnapshotEntry>();
  let entries: string[];
  try {
    entries = readdirSync(argentHome);
  } catch {
    return snapshot;
  }
  for (const file of entries) {
    if (!TOOL_SERVER_FILE.test(file)) continue;
    const filePath = join(argentHome, file);
    try {
      const stat = statSync(filePath);
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
      if (
        isJsonObject(parsed) &&
        typeof parsed.pid === 'number' &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 1 &&
        parsed.pid !== process.pid
      ) {
        snapshot.set(file, { pid: parsed.pid, mtimeMs: stat.mtimeMs });
      }
    } catch {}
  }
  return snapshot;
}

async function stopVerifiedArgentToolServer(
  pid: number,
  expectedBundlePath: string | null,
  argentHome: string,
  capturedRecord: ProcessRecord | undefined,
): Promise<'stopped' | 'unverified' | 'failed'> {
  if (!isPidAlive(pid)) return 'stopped';

  let record: ProcessRecord;
  if (capturedRecord) {
    const state = inspectProcessIdentity(capturedRecord);
    if (state === 'gone' || state === 'different') return 'stopped';
    if (state !== 'same') return 'unverified';
    record = capturedRecord;
  } else {
    const captured = captureProcessIdentity(pid);
    if (!captured.ok) return captured.code === 'NOT_FOUND' ? 'stopped' : 'unverified';
    record = { pid, processToken: captured.token };
  }

  const cwd = await readProcessCwd(pid);
  const stateAfterCwd = inspectProcessIdentity(record);
  if (stateAfterCwd === 'gone' || stateAfterCwd === 'different') return 'stopped';
  if (stateAfterCwd !== 'same' || !cwd || !isSameOrInsideDir(cwd, argentHome)) return 'unverified';

  const confirmedCmd = await readProcessCommandLine(pid);
  if (!confirmedCmd || !matchesArgentToolServerCommand(confirmedCmd, expectedBundlePath)) {
    const state = inspectProcessIdentity(record);
    return state === 'gone' || state === 'different' ? 'stopped' : 'unverified';
  }

  // Synchronous identity re-check immediately before SIGTERM (zero awaits in between).
  if (inspectProcessIdentity(record) !== 'same') return 'stopped';
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return inspectProcessIdentity(record) === 'same' ? 'failed' : 'stopped';
  }
  if (await waitForIdentityExit(record, KILL_GRACE_MS)) return 'stopped';

  const beforeKillCmd = await readProcessCommandLine(pid);
  if (!beforeKillCmd || !matchesArgentToolServerCommand(beforeKillCmd, expectedBundlePath)) {
    const state = inspectProcessIdentity(record);
    return state === 'gone' || state === 'different' ? 'stopped' : 'unverified';
  }

  // Synchronous identity re-check immediately before SIGKILL (zero awaits in between).
  if (inspectProcessIdentity(record) !== 'same') return 'stopped';
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return inspectProcessIdentity(record) === 'same' ? 'failed' : 'stopped';
  }
  return (await waitForIdentityExit(record, 500)) ? 'stopped' : 'failed';
}

function isInsideDir(candidateReal: string, rootDir: string): boolean {
  if (!existsSync(rootDir)) return false;
  try {
    const realRoot = realpathSync(rootDir);
    const rel = relative(realRoot, candidateReal);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function matchVideoPathInText(text: string): string | null {
  const matches = text.match(VIDEO_PATH_PATTERN);
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1] ?? null;
}

function extractPathFromJson(value: unknown): string | null {
  if (typeof value === 'string') return matchVideoPathInText(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractPathFromJson(item);
      if (found) return found;
    }
    return null;
  }
  if (!isJsonObject(value)) return null;
  for (const key of ARGENT_RECORDING_PATH_KEYS) {
    const val = value[key];
    if (typeof val === 'string' && isAbsolute(val.trim())) return val.trim();
  }
  for (const nestedKey of ['result', 'data', 'recording', 'artifact', 'content', 'video'] as const) {
    if (Object.hasOwn(value, nestedKey)) {
      const found = extractPathFromJson(value[nestedKey]);
      if (found) return found;
    }
  }
  if (typeof value.text === 'string') return matchVideoPathInText(value.text);
  return null;
}

/** Extracts the recording file path printed by `argent run screen-recording-stop`. */
function extractArgentRecordingPath(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const fromJson = extractPathFromJson(parsed);
    if (fromJson) return fromJson;
  } catch {}
  return matchVideoPathInText(trimmed);
}

function scrubHostArtifactPath(text: string, hostPaths: readonly string[]): string {
  let out = text;
  for (const hostPath of hostPaths) {
    if (!hostPath) continue;
    out = out.replaceAll(hostPath, HOSTED_ARTIFACT_PATH_PLACEHOLDER);
    const jsonEscaped = JSON.stringify(hostPath).slice(1, -1);
    if (jsonEscaped !== hostPath) {
      out = out.replaceAll(jsonEscaped, HOSTED_ARTIFACT_PATH_PLACEHOLDER);
    }
  }
  return out;
}

function sameHostedTarget(a: HostedAgentTarget, b: HostedAgentTarget): boolean {
  if (a.platform !== b.platform || a.session !== b.session) return false;
  if (a.platform === 'ios' && b.platform === 'ios') return a.udid === b.udid;
  if (a.platform === 'android' && b.platform === 'android') return a.serial === b.serial && a.avdName === b.avdName;
  if (a.platform === 'macos' && b.platform === 'macos') return a.bundleId === b.bundleId && a.pid === b.pid;
  return false;
}

function writeFileAtomicIfChanged(filePath: string, content: string, mode = 0o600): void {
  try {
    if (readFileSync(filePath, 'utf8') === content) return;
  } catch {}
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode });
    renameSync(tmp, filePath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function writeArgentRecordingsConfig(configPath: string, recordingsDir: string): void {
  let existing: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    if (isJsonObject(parsed)) existing = parsed;
  } catch {}
  const recordings = isJsonObject(existing.recordings) ? existing.recordings : {};
  const next = {
    ...existing,
    recordings: { ...recordings, directory: recordingsDir },
  };
  writeFileAtomicIfChanged(configPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
}

function isolatedAgentDeviceEnv(hostEnv: NodeJS.ProcessEnv, stateDir: string): NodeJS.ProcessEnv {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const configPath = join(stateDir, 'config.json');
  writeFileAtomicIfChanged(configPath, '{}\n', 0o600);
  const childEnv: NodeJS.ProcessEnv = { ...hostEnv };
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase().startsWith('AGENT_DEVICE_')) delete childEnv[key];
  }
  childEnv.AGENT_DEVICE_STATE_DIR = stateDir;
  childEnv.AGENT_DEVICE_CONFIG = configPath;
  childEnv.AGENT_DEVICE_NO_UPDATE_NOTIFIER = '1';
  childEnv.AGENT_DEVICE_MACOS_APP_BACKEND = 'native';
  return childEnv;
}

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
 * exit status, and artifact descriptors downloadable in bounded chunks via `device-host.agent.artifact.chunk`.
 */
export class HostedAgentExecutor {
  private readonly options: HostedAgentExecutorOptions;
  private readonly sessions = new Map<string, AgentAccess>();
  private readonly active = new Map<string, Set<ActiveRun>>();
  private readonly recordings = new Map<string, ActiveRecording>();
  private readonly artifacts = new Map<string, Map<string, RegisteredArtifact>>();
  private readonly argentToolServers = new Map<string, Map<number, ProcessRecord>>();
  private readonly stopping = new Set<string>();
  private readonly stoppedSessions = new Set<string>();
  private readonly touchedSessions = new Set<string>();
  private closing = false;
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

  private async daemonStopTimeoutMs(): Promise<number> {
    if (this.options.daemonStopTimeoutMs !== undefined) return this.options.daemonStopTimeoutMs;
    const { AGENT_DEVICE_RETIRE_MS } = await import('@stim-cli/agent-driver-agent-device/agent-device-bin');
    return AGENT_DEVICE_RETIRE_MS;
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
    if (this.closing || this.closed || this.stopping.has(session)) return { grant: { driver: 'none' } };
    this.stoppedSessions.delete(session);
    const access = await this.grantFor(platform);
    if (!this.closing && !this.closed && !this.stopping.has(session)) {
      this.sessions.set(session, access);
    }
    return access;
  }

  /** What `app.launch` and `app.attach` report for `session`; undefined before the app is recorded running. */
  access(session: string): AgentAccess | undefined {
    return this.sessions.get(session);
  }

  /** Stops active child processes, cleans up temp artifacts and session agent daemons for `session`. */
  async appStopped(session: string): Promise<void> {
    this.stopping.add(session);
    this.stoppedSessions.add(session);
    this.sessions.delete(session);
    this.options.presence?.forget(session);

    try {
      const active = this.active.get(session);
      if (active) {
        const runs = [...active];
        for (const run of runs) run.kill();
        await Promise.allSettled(runs.map((run) => run.done));
        this.active.delete(session);
      }

      const recording = this.recordings.get(session);
      if (recording) {
        if (recording.timer) clearTimeout(recording.timer);
        this.recordings.delete(session);
        if (recording.tempPath) rmSync(recording.tempPath, { force: true });
      }

      const sessionArtifacts = this.artifacts.get(session);
      if (sessionArtifacts) {
        this.artifacts.delete(session);
        for (const artifact of sessionArtifacts.values()) {
          rmSync(artifact.path, { force: true });
        }
      }

      const area = this.area(session);
      rmSync(join(area, 'agent-artifacts'), { recursive: true, force: true });

      const errors: string[] = [];

      const stateDir = join(area, 'agent-device');
      const daemonJson = join(stateDir, 'daemon.json');
      const daemonLock = join(stateDir, 'daemon.lock');
      if (existsSync(daemonJson) || existsSync(daemonLock)) {
        const bin = await this.resolveAgentDevice(this.options.env());
        if (!bin) {
          errors.push(
            'agent-device daemon files exist for this session, but agent-device binary is unavailable to stop it.',
          );
        } else {
          const stopEnv = isolatedAgentDeviceEnv(this.options.env(), stateDir);
          const timeoutMs = await this.daemonStopTimeoutMs();
          const exit = await this.spawnTracked(
            session,
            bin.command,
            [...bin.args, 'daemon', 'stop', '--state-dir', stateDir],
            stopEnv,
            timeoutMs,
            undefined,
            { allowWhileClosing: true, trackInActive: false },
          );
          if (exit.code !== 0 || exit.signal !== null || exit.timedOut || exit.aborted) {
            errors.push(
              `Hosted agent-device daemon stop failed (code=${String(exit.code)}, signal=${String(exit.signal)}, timedOut=${String(exit.timedOut)}).`,
            );
          } else if (existsSync(daemonJson) || existsSync(daemonLock)) {
            errors.push('Hosted agent-device daemon files remain after daemon stop.');
          }
        }
      }

      const argentHome = join(area, 'argent');
      const capturedToolServers = this.argentToolServers.get(session);
      if (existsSync(argentHome)) {
        let entries: string[] = [];
        try {
          entries = readdirSync(argentHome);
        } catch {}
        for (const file of entries) {
          if (!TOOL_SERVER_FILE.test(file)) continue;
          const filePath = join(argentHome, file);
          let pid: number | null = null;
          let expectedBundlePath: string | null = null;
          try {
            const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
            if (
              isJsonObject(parsed) &&
              typeof parsed.pid === 'number' &&
              Number.isInteger(parsed.pid) &&
              parsed.pid > 1 &&
              parsed.pid !== process.pid
            ) {
              pid = parsed.pid;
              const rawBundle =
                typeof parsed.bundlePath === 'string'
                  ? parsed.bundlePath.trim()
                  : typeof parsed.bundle === 'string'
                    ? parsed.bundle.trim()
                    : '';
              if (rawBundle) expectedBundlePath = rawBundle;
            }
          } catch {}
          if (pid !== null) {
            const outcome = await stopVerifiedArgentToolServer(
              pid,
              expectedBundlePath,
              argentHome,
              capturedToolServers?.get(pid),
            );
            if (outcome === 'failed') {
              errors.push(`Hosted Argent tool-server process ${pid} (${file}) did not exit.`);
              continue;
            }
            capturedToolServers?.delete(pid);
          }
          rmSync(filePath, { force: true });
        }
      }
      if (!capturedToolServers || capturedToolServers.size === 0) {
        this.argentToolServers.delete(session);
      }

      if (errors.length > 0) {
        throw new Error(errors.join(' '));
      }
      this.touchedSessions.delete(session);
    } finally {
      this.stopping.delete(session);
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
    opts?: { allowWhileClosing?: boolean; trackInActive?: boolean; cwd?: string },
  ): Promise<ChildExit> {
    const maxOutputBytes = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const allowWhileClosing = opts?.allowWhileClosing === true;
    const trackInActive = opts?.trackInActive !== false;
    return new Promise<ChildExit>((resolve) => {
      if ((!allowWhileClosing && (this.closing || this.closed)) || signal?.aborted) {
        resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: false, aborted: true });
        return;
      }

      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          env,
          ...(opts?.cwd ? { cwd: opts.cwd } : {}),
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
      if (trackInActive) {
        let set = this.active.get(session);
        if (!set) {
          set = new Set();
          this.active.set(session, set);
        }
        set.add(entry);
      }

      const finish = (code: number | null, exitSignal: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(forceKillTimer);
        signal?.removeEventListener('abort', onAbort);
        if (trackInActive) {
          const current = this.active.get(session);
          current?.delete(entry);
          if (current && current.size === 0) this.active.delete(session);
        }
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

  private captureArgentToolServers(
    session: string,
    argentHome: string,
    before: Map<string, ToolServerSnapshotEntry>,
  ): void {
    const after = snapshotToolServerFiles(argentHome);
    if (after.size === 0) return;
    let map = this.argentToolServers.get(session);
    for (const [file, entry] of after) {
      const existing = map?.get(entry.pid);
      if (existing && inspectProcessIdentity(existing) === 'same') continue;
      const prev = before.get(file);
      if (prev && prev.pid === entry.pid && prev.mtimeMs === entry.mtimeMs) continue;
      const captured = captureProcessIdentity(entry.pid);
      if (!captured.ok) continue;
      if (!map) {
        map = new Map();
        this.argentToolServers.set(session, map);
      }
      map.set(entry.pid, { pid: entry.pid, processToken: captured.token });
    }
  }

  private async registerArtifact(
    session: string,
    tempPath: string,
    kind: 'screenshot' | 'recording',
  ): Promise<{ artifact: HostedAgentArtifact; realPath: string } | { refusal: HostedAgentRefusal } | null> {
    if (!existsSync(tempPath)) return null;
    const maxBytes = this.options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
    let handle;
    try {
      handle = await open(tempPath, OPEN_READ_NOFOLLOW);
    } catch {
      return null;
    }
    let realPath: string;
    try {
      realPath = realpathSync(tempPath);
    } catch {
      await handle.close();
      return null;
    }
    let totalBytes = 0;
    let sha256: string;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      if (stat.size > maxBytes) {
        const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
        return {
          refusal: {
            code: 'STIM_ARTIFACT_TOO_LARGE',
            message: `The captured artifact (${stat.size} bytes) exceeds the ${limitMb} MiB transfer limit.`,
            remedy: 'Capture a shorter recording or smaller screenshot.',
          },
        };
      }
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), 256 * 1024));
      let offset = 0;
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
        if (bytesRead === 0) break;
        totalBytes += bytesRead;
        if (totalBytes > maxBytes) {
          const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
          return {
            refusal: {
              code: 'STIM_ARTIFACT_TOO_LARGE',
              message: `The captured artifact (${totalBytes} bytes) exceeds the ${limitMb} MiB transfer limit.`,
              remedy: 'Capture a shorter recording or smaller screenshot.',
            },
          };
        }
        hash.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
      }
      sha256 = hash.digest('hex');
    } finally {
      await handle.close();
    }

    if (this.closing || this.closed || this.stopping.has(session) || this.stoppedSessions.has(session)) {
      rmSync(realPath, { force: true });
      return null;
    }

    let map = this.artifacts.get(session);
    if (!map) {
      map = new Map();
      this.artifacts.set(session, map);
    }
    const maxForKind =
      kind === 'screenshot' ? MAX_SCREENSHOT_ARTIFACTS_PER_SESSION : MAX_RECORDING_ARTIFACTS_PER_SESSION;
    const countKind = () => {
      let count = 0;
      for (const entry of map.values()) {
        if (entry.kind === kind) count += 1;
      }
      return count;
    };
    const now = Date.now();
    const autoStoppedId = this.recordings.get(session)?.autoStoppedResult?.artifact?.id;
    while (countKind() >= maxForKind) {
      let evictKey: string | undefined;
      for (const [key, entry] of map) {
        if (entry.kind !== kind) continue;
        if (kind === 'recording' && (entry.id === autoStoppedId || this.isActivelyTransferring(entry, now))) {
          continue;
        }
        evictKey = key;
        break;
      }
      if (evictKey === undefined) {
        if (kind === 'recording' && countKind() < MAX_PROTECTED_RECORDING_ARTIFACTS_PER_SESSION) {
          break;
        }
        for (const [key, entry] of map) {
          if (entry.kind === kind && entry.id !== autoStoppedId && entry.inFlightReads === 0) {
            evictKey = key;
            break;
          }
        }
        if (evictKey === undefined) break;
      }
      const evicted = map.get(evictKey);
      map.delete(evictKey);
      if (evicted) rmSync(evicted.path, { force: true });
    }
    const id = randomUUID();
    map.set(id, {
      id,
      kind,
      path: realPath,
      bytes: totalBytes,
      sha256,
      lastReadAt: null,
      eofRead: false,
      inFlightReads: 0,
    });
    return { artifact: { id, bytes: totalBytes, sha256 }, realPath };
  }

  private isActivelyTransferring(entry: RegisteredArtifact, now: number): boolean {
    if (entry.inFlightReads > 0) return true;
    return entry.lastReadAt !== null && !entry.eofRead && now - entry.lastReadAt < ACTIVE_TRANSFER_PROTECT_MS;
  }

  private attachRecordingResult(session: string, id: string, meta: PendingRecordingMeta): void {
    const entry = this.artifacts.get(session)?.get(id);
    if (entry && entry.kind === 'recording') {
      entry.recording = meta;
    }
  }

  private findPendingRecording(
    session: string,
    filter?: { driver?: BuiltinAgentDriver; agentSession?: string },
  ): PendingRecordingMeta | null {
    const map = this.artifacts.get(session);
    if (!map) return null;
    let match: PendingRecordingMeta | null = null;
    for (const [id, entry] of map) {
      if (entry.kind !== 'recording' || !entry.recording) continue;
      if (!existsSync(entry.path)) {
        map.delete(id);
        continue;
      }
      if (filter?.driver && entry.recording.driver !== filter.driver) continue;
      if (filter?.agentSession && entry.recording.agentSession !== filter.agentSession) continue;
      match = entry.recording;
    }
    if (map.size === 0) this.artifacts.delete(session);
    return match;
  }

  private pendingRecordingForPlan(
    session: string,
    driver: BuiltinAgentDriver,
  ): { driver: BuiltinAgentDriver; agentSession: string; ext: string } | null {
    const meta = this.findPendingRecording(session, { driver }) ?? this.findPendingRecording(session);
    if (!meta) return null;
    return { driver: meta.driver, agentSession: meta.agentSession, ext: meta.ext };
  }

  /** Reads one bounded chunk of a registered session artifact for `device-host.agent.artifact.chunk`. */
  async readArtifactChunk(
    session: string,
    id: string,
    offset: number,
    length: number,
  ): Promise<DeviceHostAgentArtifactChunkResult> {
    if (this.closing || this.closed || this.stopping.has(session) || this.stoppedSessions.has(session)) {
      throw Object.assign(new Error('This hosted session is stopped or stopping.'), { code: 'unknown-session' });
    }
    const entry = this.artifacts.get(session)?.get(id);
    if (!entry) {
      throw Object.assign(new Error('Unknown or already acknowledged hosted artifact.'), { code: 'bad-request' });
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > entry.bytes) {
      throw Object.assign(new Error('Artifact chunk offset is out of range.'), { code: 'bad-request' });
    }
    if (!Number.isInteger(length) || length < 1 || length > MAX_ARTIFACT_CHUNK_BYTES) {
      throw Object.assign(
        new Error(`Artifact chunk length must be an integer between 1 and ${MAX_ARTIFACT_CHUNK_BYTES}.`),
        { code: 'bad-request' },
      );
    }
    entry.inFlightReads += 1;
    entry.lastReadAt = Date.now();
    if (offset === 0) entry.eofRead = false;
    try {
      const handle = await open(entry.path, OPEN_READ_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw Object.assign(new Error('Registered hosted artifact is not a regular file.'), {
            code: 'action-failed',
          });
        }
        const readLen = Math.min(length, MAX_ARTIFACT_CHUNK_BYTES, Math.max(0, entry.bytes - offset));
        if (readLen === 0) {
          entry.eofRead = true;
          entry.lastReadAt = Date.now();
          return { base64: '', bytes: 0, eof: true };
        }
        const buf = Buffer.allocUnsafe(readLen);
        let totalRead = 0;
        while (totalRead < readLen) {
          const { bytesRead } = await handle.read(buf, totalRead, readLen - totalRead, offset + totalRead);
          if (bytesRead === 0) break;
          totalRead += bytesRead;
        }
        const slice = buf.subarray(0, totalRead);
        const eof = offset + totalRead >= entry.bytes || totalRead < readLen;
        if (eof) entry.eofRead = true;
        entry.lastReadAt = Date.now();
        return { base64: slice.toString('base64'), bytes: totalRead, eof };
      } finally {
        await handle.close();
      }
    } finally {
      entry.inFlightReads = Math.max(0, entry.inFlightReads - 1);
    }
  }

  /** Acknowledges and deletes a registered session artifact after the client has atomically saved it. */
  ackArtifact(session: string, id: string): void {
    const map = this.artifacts.get(session);
    const entry = map?.get(id);
    if (!map || !entry) return;
    map.delete(id);
    if (map.size === 0) this.artifacts.delete(session);
    rmSync(entry.path, { force: true });
  }

  private fitsNoiseBudget(result: HostedAgentExecResult): boolean {
    const maxReplyBytes = this.options.maxReplyBytes ?? DEFAULT_MAX_REPLY_BYTES;
    return Buffer.byteLength(JSON.stringify({ id: 0, result }), 'utf8') <= maxReplyBytes;
  }

  /** Validates and executes one `device-host.agent.exec` command on the verified hosted target. */
  async exec(input: HostedAgentExecInput): Promise<HostedAgentExecResult> {
    const session = input.target.session;

    // Synchronous lifecycle and permission checks BEFORE the first await.
    if (this.closing || this.closed) {
      return refusedResult({
        code: 'STIM_HOSTING_REFUSED',
        message: 'stim-server is closing.',
        remedy: 'Retry once stim-server is running again.',
      });
    }
    if (this.stopping.has(session) || this.stoppedSessions.has(session)) {
      return refusedResult({
        code: 'STIM_HOSTING_REFUSED',
        message: 'This hosted session is stopped or stopping.',
        remedy: 'Start the hosted session again before running agent commands.',
      });
    }
    if (input.signal?.aborted) {
      return { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
    }

    const permissionRefusal = this.checkDriverPermission(input.driver);
    if (permissionRefusal) return refusedResult(permissionRefusal);

    // Register request abort controller in `this.active` BEFORE the first await so `appStopped`/`close` drains it.
    const requestAbort = new AbortController();
    const onInputAbort = () => requestAbort.abort();
    input.signal?.addEventListener('abort', onInputAbort, { once: true });

    let resolveRequestDone: () => void = noop;
    const requestDone = new Promise<void>((r) => {
      resolveRequestDone = r;
    });
    const requestEntry: ActiveRun = { kill: () => requestAbort.abort(), done: requestDone };
    let activeSet = this.active.get(session);
    if (!activeSet) {
      activeSet = new Set();
      this.active.set(session, activeSet);
    }
    activeSet.add(requestEntry);
    this.touchedSessions.add(session);

    const revalidateBeforeSpawn = (): HostedAgentExecResult | null => {
      if (
        requestAbort.signal.aborted ||
        this.closing ||
        this.closed ||
        this.stopping.has(session) ||
        this.stoppedSessions.has(session)
      ) {
        return { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
      }
      if (input.verifyTarget) {
        const verified = input.verifyTarget();
        if (!sameHostedTarget(verified, input.target)) {
          throw new Error('The hosted device identity changed before execution.');
        }
      }
      return null;
    };

    try {
      const hostEnv = this.options.env();
      const timeoutMs = Math.min(
        Math.max(input.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, 1000),
        MAX_TIMEOUT_MS,
      );
      const area = this.area(session);
      const artifactsDir = join(area, 'agent-artifacts');
      const artifactPath = (kind: 'screenshot' | 'recording', ext: string): string => {
        mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
        return join(artifactsDir, `${kind}-${randomUUID()}${ext}`);
      };

      if (input.driver === 'agent-device') {
        const { planHostedAgentDevice, REOPENABLE_COMMANDS } = await import('@stim-cli/agent-driver-agent-device/plan');
        const existingRecording = this.recordings.get(session) ?? null;
        const pendingRecording = existingRecording ? null : this.pendingRecordingForPlan(session, 'agent-device');
        const planned = planHostedAgentDevice(input.target, input.args, {
          artifactPath,
          artifactExt: input.artifactExt,
          activeRecording: existingRecording
            ? {
                driver: existingRecording.driver,
                agentSession: existingRecording.agentSession,
                ...(existingRecording.tempPath ? { tempPath: existingRecording.tempPath } : {}),
                ext: existingRecording.ext,
              }
            : null,
          pendingRecording,
        });
        if ('refusal' in planned) return refusedResult(planned.refusal);

        const recordingCheck = this.reserveOrValidateRecording(
          session,
          'agent-device',
          planned.sessionName,
          input.target,
          planned.artifactOp,
        );
        if (recordingCheck) {
          if ('autoStop' in recordingCheck) {
            return await this.consumeAutoStoppedRecording(session, recordingCheck.autoStop);
          }
          if ('pendingResult' in recordingCheck) {
            return recordingCheck.pendingResult;
          }
          return refusedResult(recordingCheck);
        }

        let recordingFinalized = false;
        try {
          const bin = await this.resolveAgentDevice(hostEnv);
          if (!bin) {
            return refusedResult({
              code: 'STIM_NO_DEVICE',
              message: 'agent-device (0.21.30 or later) is not installed on the hosting Mac.',
              remedy: 'Install it on the hosting Mac: npm install --global --prefix "$HOME/.local" agent-device',
            });
          }

          const preSpawnAbort = revalidateBeforeSpawn();
          if (preSpawnAbort) return preSpawnAbort;

          const stateDir = join(area, 'agent-device');
          const childEnv = isolatedAgentDeviceEnv(hostEnv, stateDir);

          if (input.target.platform === 'ios' || input.target.platform === 'android') {
            const policyPath = join(stateDir, 'policy.json');
            writeFileAtomicIfChanged(policyPath, `${JSON.stringify(devicePolicy(input.target))}\n`, 0o600);
            childEnv.AGENT_DEVICE_DAEMON_POLICY = policyPath;
          }

          this.options.presence?.recordAction(session, planned.command, 'start');
          let exit: ChildExit;
          try {
            exit = await this.spawnTracked(
              session,
              bin.command,
              [...bin.args, ...planned.args],
              childEnv,
              timeoutMs,
              requestAbort.signal,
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
              const reopenAbort = revalidateBeforeSpawn();
              if (!reopenAbort) {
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
                  session,
                  bin.command,
                  [...bin.args, ...openArgs],
                  { ...childEnv, AGENT_DEVICE_RELAUNCH: 'false' },
                  timeoutMs,
                  requestAbort.signal,
                );
                if (reopened.code === 0 && reopened.signal === null && !revalidateBeforeSpawn()) {
                  exit = await this.spawnTracked(
                    session,
                    bin.command,
                    [...bin.args, ...planned.args],
                    childEnv,
                    timeoutMs,
                    requestAbort.signal,
                  );
                }
              }
            }
          } finally {
            this.options.presence?.recordAction(session, planned.command, 'end');
          }

          if (planned.command === 'snapshot' && exit.code === 0 && exit.stdout) {
            this.options.presence?.observeSnapshot(session, exit.stdout);
          }

          recordingFinalized = true;
          return await this.finalizeResult(session, 'agent-device', exit, planned.artifactOp);
        } finally {
          if (!recordingFinalized) {
            this.rollbackRecordingReservation(session, planned.artifactOp);
          }
        }
      }

      // driver === 'argent'
      const { planHostedArgent } = await import('@stim-cli/agent-driver-argent/plan');
      const existingRecording = this.recordings.get(session) ?? null;
      const pendingRecording = existingRecording ? null : this.pendingRecordingForPlan(session, 'argent');
      const planned = planHostedArgent(input.target, input.args, {
        artifactPath,
        artifactExt: input.artifactExt,
        activeRecording: existingRecording
          ? {
              driver: existingRecording.driver,
              agentSession: existingRecording.agentSession,
              ext: existingRecording.ext,
            }
          : null,
        pendingRecording,
      });
      if ('refusal' in planned) return refusedResult(planned.refusal);

      const recordingCheck = this.reserveOrValidateRecording(
        session,
        'argent',
        'argent',
        input.target,
        planned.artifactOp,
      );
      if (recordingCheck) {
        if ('autoStop' in recordingCheck) {
          return await this.consumeAutoStoppedRecording(session, recordingCheck.autoStop);
        }
        if ('pendingResult' in recordingCheck) {
          return recordingCheck.pendingResult;
        }
        return refusedResult(recordingCheck);
      }

      let recordingFinalized = false;
      try {
        const bin = await this.resolveArgent(hostEnv);
        if (!bin) {
          return refusedResult({
            code: 'STIM_NO_DEVICE',
            message: 'Argent (`@swmansion/argent`) is not installed on the hosting Mac.',
            remedy: 'Install it on the hosting Mac: npm install --global @swmansion/argent',
          });
        }

        const argentHome = join(area, 'argent');
        const argentWorkdir = join(argentHome, 'workdir');
        const argentRecordingsDir = join(argentHome, 'recordings');
        mkdirSync(argentHome, { recursive: true, mode: 0o700 });
        mkdirSync(join(argentWorkdir, '.argent'), { recursive: true, mode: 0o700 });
        mkdirSync(argentRecordingsDir, { recursive: true, mode: 0o700 });
        writeArgentRecordingsConfig(join(argentHome, 'config.json'), argentRecordingsDir);
        writeArgentRecordingsConfig(join(argentWorkdir, '.argent', 'config.json'), argentRecordingsDir);
        const remoteFile = await argentHomeHasRemoteLink(argentHome);
        if (remoteFile) {
          return refusedResult({
            code: 'STIM_BAD_ARG',
            message: `Hosted argent cannot run while ${remoteFile} in the session Argent home points to a remote tool-server.`,
            remedy: 'Remove the remote Argent link on the hosting Mac and retry.',
          });
        }

        const preSpawnAbort = revalidateBeforeSpawn();
        if (preSpawnAbort) return preSpawnAbort;

        const argentTmp = join(artifactsDir, 'argent-tmp');
        mkdirSync(argentTmp, { recursive: true, mode: 0o700 });
        const childEnv: NodeJS.ProcessEnv = {
          ...hostEnv,
          ARGENT_HOME_DIR: argentHome,
          ARGENT_ARTIFACTS_DIR: argentTmp,
          ARGENT_UDID: planned.deviceId,
          ARGENT_ALLOWED_DEVICES: planned.deviceId,
          TMPDIR: argentTmp,
          TEMP: argentTmp,
          TMP: argentTmp,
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

        this.options.presence?.recordAction(session, planned.tool, 'start');
        const toolServersBefore = snapshotToolServerFiles(argentHome);
        let exit: ChildExit | undefined;
        try {
          exit = await this.spawnTracked(
            session,
            bin.command,
            [...bin.args, ...planned.args],
            childEnv,
            timeoutMs,
            requestAbort.signal,
            { cwd: argentWorkdir },
          );
        } finally {
          this.captureArgentToolServers(session, argentHome, toolServersBefore);
          const failed = !exit || exit.code !== 0 || exit.signal !== null;
          this.options.presence?.recordAction(
            session,
            planned.tool,
            'end',
            !failed && planned.gesture ? planned.gesture : undefined,
          );
        }

        recordingFinalized = true;
        const finalizeOp: FinalizeArtifactOp | null =
          planned.artifactOp?.kind === 'record-stop'
            ? { ...planned.artifactOp, allowedRoots: [argentHome, argentTmp] }
            : planned.artifactOp;
        return await this.finalizeResult(session, 'argent', exit, finalizeOp);
      } finally {
        if (!recordingFinalized) {
          this.rollbackRecordingReservation(session, planned.artifactOp);
        }
      }
    } finally {
      input.signal?.removeEventListener('abort', onInputAbort);
      const current = this.active.get(session);
      current?.delete(requestEntry);
      if (current && current.size === 0) this.active.delete(session);
      resolveRequestDone();
    }
  }

  private reserveOrValidateRecording(
    session: string,
    driver: BuiltinAgentDriver,
    agentSession: string,
    target: HostedAgentTarget,
    artifactOp: FinalizeArtifactOp | null,
  ): HostedAgentRefusal | { autoStop: ActiveRecording } | { pendingResult: HostedAgentExecResult } | null {
    if (!artifactOp || artifactOp.kind === 'screenshot') return null;

    if (artifactOp.kind === 'record-start') {
      const existing = this.recordings.get(session);
      if (existing) {
        return {
          code: 'STIM_BAD_ARG',
          message: `A hosted recording is already ${existing.inFlight === 'starting' ? 'starting' : existing.inFlight === 'auto-stopped' ? 'finished and awaiting retrieval' : 'running'} for this session (via ${existing.driver}).`,
          remedy:
            existing.driver === 'argent'
              ? 'Run `stim argent screen-recording-stop` before starting a new recording.'
              : `Run \`${stopAgentDeviceCmd(existing.agentSession)}\` before starting a new recording.`,
        };
      }
      this.recordings.set(session, {
        driver,
        agentSession,
        target,
        ...(artifactOp.tempPath ? { tempPath: artifactOp.tempPath } : {}),
        ext: artifactOp.ext,
        inFlight: 'starting',
      });
      return null;
    }

    // record-stop
    const existing = this.recordings.get(session);
    if (!existing) {
      const pending = this.findPendingRecording(session, { driver, agentSession });
      if (pending) {
        return { pendingResult: pending.result };
      }
      const otherPending = this.findPendingRecording(session);
      if (otherPending) {
        if (otherPending.driver !== driver) {
          return {
            code: 'STIM_BAD_ARG',
            message: `An unacknowledged hosted recording awaits download from ${otherPending.driver}, not ${driver}.`,
            remedy:
              otherPending.driver === 'argent'
                ? 'Retry `stim argent screen-recording-stop` to download it.'
                : `Retry \`${stopAgentDeviceCmd(otherPending.agentSession)}\` to download it.`,
          };
        }
        return {
          code: 'STIM_BAD_ARG',
          message: `An unacknowledged hosted recording belongs to session ${JSON.stringify(otherPending.agentSession)}, not ${JSON.stringify(agentSession)}.`,
          remedy: `Retry \`${stopAgentDeviceCmd(otherPending.agentSession)}\` to download it.`,
        };
      }
      return {
        code: 'STIM_BAD_ARG',
        message: 'No recording is currently running for this hosted session.',
        remedy:
          driver === 'argent'
            ? 'Start one first with `stim argent screen-recording-start --output <local-path>`.'
            : 'Start one first with `stim agent-device record start <local-path>`.',
      };
    }
    if (existing.driver !== driver) {
      return {
        code: 'STIM_BAD_ARG',
        message: `The active hosted recording was started with ${existing.driver}, not ${driver}.`,
        remedy:
          existing.driver === 'argent'
            ? 'Stop it with `stim argent screen-recording-stop`.'
            : `Stop it with \`${stopAgentDeviceCmd(existing.agentSession)}\`.`,
      };
    }
    if (existing.agentSession !== agentSession) {
      return {
        code: 'STIM_BAD_ARG',
        message: `The active hosted recording belongs to session ${JSON.stringify(existing.agentSession)}, not ${JSON.stringify(agentSession)}.`,
        remedy: `Run \`stim agent-device record stop --session ${existing.agentSession}\`.`,
      };
    }
    if (existing.inFlight === 'auto-stopped' || existing.autoStopPromise) {
      return { autoStop: existing };
    }
    if (existing.inFlight !== 'active') {
      return {
        code: 'STIM_BAD_ARG',
        message: `The hosted recording is currently ${existing.inFlight}; wait for it to finish before retrying.`,
        remedy: 'Retry once the in-flight recording command completes.',
      };
    }
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }
    existing.inFlight = 'stopping';
    return null;
  }

  private async consumeAutoStoppedRecording(
    session: string,
    recording: ActiveRecording,
  ): Promise<HostedAgentExecResult> {
    const result = recording.autoStopPromise ? await recording.autoStopPromise : recording.autoStoppedResult;
    const retryable = Boolean(result && !result.refusal && (result.code !== 0 || result.signal !== null));
    if (this.recordings.get(session) === recording && !retryable) {
      if (recording.timer) clearTimeout(recording.timer);
      this.recordings.delete(session);
    }
    return (
      result ??
      refusedResult({
        code: 'STIM_IO_ERROR',
        message: 'Hosted recording stopped automatically without producing a transferable file.',
        remedy: 'Start a new recording if needed.',
      })
    );
  }

  private armRecordingAutoStop(session: string, reservation: ActiveRecording): void {
    const maxDurationMs = this.options.recordingMaxDurationMs ?? DEFAULT_RECORDING_MAX_DURATION_MS;
    if (maxDurationMs <= 0) return;
    if (reservation.timer) clearTimeout(reservation.timer);
    reservation.timer = setTimeout(() => {
      reservation.timer = undefined;
      if (
        this.recordings.get(session) !== reservation ||
        reservation.inFlight !== 'active' ||
        this.closing ||
        this.closed ||
        this.stopping.has(session) ||
        this.stoppedSessions.has(session)
      ) {
        return;
      }
      reservation.inFlight = 'stopping';
      reservation.autoStopPromise = this.runAutoStopRecording(session, reservation).finally(() => {
        reservation.autoStopPromise = undefined;
      });
    }, maxDurationMs);
    reservation.timer.unref();
  }

  private async runAutoStopRecording(session: string, reservation: ActiveRecording): Promise<HostedAgentExecResult> {
    const hostEnv = this.options.env();
    const area = this.area(session);
    const artifactsDir = join(area, 'agent-artifacts');
    let result: HostedAgentExecResult;

    const isCancelled = () =>
      this.recordings.get(session) !== reservation ||
      this.closing ||
      this.closed ||
      this.stopping.has(session) ||
      this.stoppedSessions.has(session);

    try {
      if (reservation.driver === 'agent-device') {
        const bin = await this.resolveAgentDevice(hostEnv);
        if (isCancelled()) return { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
        if (!bin) {
          result = refusedResult({
            code: 'STIM_NO_DEVICE',
            message: 'agent-device is unavailable on the hosting Mac to auto-stop the recording.',
            remedy: 'Stop the hosted session with `stim stop`.',
          });
        } else {
          const { planHostedAgentDevice } = await import('@stim-cli/agent-driver-agent-device/plan');
          if (isCancelled()) return { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
          const planned = planHostedAgentDevice(
            reservation.target,
            ['record', 'stop', '--session', reservation.agentSession],
            {
              artifactPath: () =>
                reservation.tempPath ?? join(artifactsDir, `recording-${randomUUID()}${reservation.ext}`),
              activeRecording: {
                driver: reservation.driver,
                agentSession: reservation.agentSession,
                ...(reservation.tempPath ? { tempPath: reservation.tempPath } : {}),
                ext: reservation.ext,
              },
            },
          );
          if ('refusal' in planned) {
            result = refusedResult(planned.refusal);
          } else {
            const stateDir = join(area, 'agent-device');
            const childEnv = isolatedAgentDeviceEnv(hostEnv, stateDir);
            if (reservation.target.platform === 'ios' || reservation.target.platform === 'android') {
              const policyPath = join(stateDir, 'policy.json');
              writeFileAtomicIfChanged(policyPath, `${JSON.stringify(devicePolicy(reservation.target))}\n`, 0o600);
              childEnv.AGENT_DEVICE_DAEMON_POLICY = policyPath;
            }
            const exit = await this.spawnTracked(
              session,
              bin.command,
              [...bin.args, ...planned.args],
              childEnv,
              this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
            );
            result = await this.finalizeResult(session, 'agent-device', exit, planned.artifactOp, {
              preserveOnAutoStop: reservation,
            });
          }
        }
      } else {
        const bin = await this.resolveArgent(hostEnv);
        if (isCancelled()) return { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
        if (!bin) {
          result = refusedResult({
            code: 'STIM_NO_DEVICE',
            message: 'Argent is unavailable on the hosting Mac to auto-stop the recording.',
            remedy: 'Stop the hosted session with `stim stop`.',
          });
        } else {
          const { planHostedArgent } = await import('@stim-cli/agent-driver-argent/plan');
          if (isCancelled()) return { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
          const planned = planHostedArgent(reservation.target, ['screen-recording-stop'], {
            artifactPath: () => join(artifactsDir, `recording-${randomUUID()}${reservation.ext}`),
            activeRecording: {
              driver: reservation.driver,
              agentSession: reservation.agentSession,
              ext: reservation.ext,
            },
          });
          if ('refusal' in planned) {
            result = refusedResult(planned.refusal);
          } else {
            const argentHome = join(area, 'argent');
            const argentWorkdir = join(argentHome, 'workdir');
            const argentTmp = join(artifactsDir, 'argent-tmp');
            const childEnv: NodeJS.ProcessEnv = {
              ...hostEnv,
              ARGENT_HOME_DIR: argentHome,
              ARGENT_ARTIFACTS_DIR: argentTmp,
              ARGENT_UDID: planned.deviceId,
              ARGENT_ALLOWED_DEVICES: planned.deviceId,
              TMPDIR: argentTmp,
              TEMP: argentTmp,
              TMP: argentTmp,
            };
            delete childEnv.ARGENT_TOOLS_URL;
            if (reservation.target.platform === 'ios') {
              childEnv.ARGENT_SIMULATOR_WATCH_UDIDS = planned.deviceId;
            } else if (reservation.target.platform === 'android') {
              const adbPort = loopbackAdbPort(hostEnv);
              childEnv.ANDROID_ADB_SERVER_ADDRESS = '127.0.0.1';
              childEnv.ANDROID_ADB_SERVER_PORT = String(adbPort);
              delete childEnv.ADB_SERVER_SOCKET;
            }
            const toolServersBefore = snapshotToolServerFiles(argentHome);
            let exit: ChildExit;
            try {
              exit = await this.spawnTracked(
                session,
                bin.command,
                [...bin.args, ...planned.args],
                childEnv,
                this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
                undefined,
                { cwd: argentWorkdir },
              );
            } finally {
              this.captureArgentToolServers(session, argentHome, toolServersBefore);
            }
            const finalizeOp: FinalizeArtifactOp | null =
              planned.artifactOp?.kind === 'record-stop'
                ? { ...planned.artifactOp, allowedRoots: [argentHome, argentTmp] }
                : planned.artifactOp;
            result = await this.finalizeResult(session, 'argent', exit, finalizeOp, {
              preserveOnAutoStop: reservation,
            });
          }
        }
      }
    } catch (error) {
      result = refusedResult({
        code: 'STIM_IO_ERROR',
        message: error instanceof Error ? error.message : String(error),
        remedy: 'Start a new recording if needed.',
      });
    }

    if (this.recordings.get(session) === reservation) {
      if (result.artifact && !result.refusal && result.code === 0 && result.signal === null) {
        reservation.inFlight = 'auto-stopped';
        reservation.autoStoppedResult = result;
      } else if (!result.refusal && (result.code !== 0 || result.signal !== null)) {
        // Transient driver failure during auto-stop: keep reservation active so an explicit stop can recover it.
        reservation.inFlight = 'active';
      } else {
        this.recordings.delete(session);
      }
    } else if (result.artifact) {
      this.ackArtifact(session, result.artifact.id);
    }
    return result;
  }

  private rollbackRecordingReservation(session: string, artifactOp: FinalizeArtifactOp | null): void {
    if (!artifactOp || artifactOp.kind === 'screenshot') return;
    const existing = this.recordings.get(session);
    if (!existing) return;
    if (artifactOp.kind === 'record-start' && existing.inFlight === 'starting') {
      if (existing.timer) clearTimeout(existing.timer);
      this.recordings.delete(session);
      if (artifactOp.tempPath) rmSync(artifactOp.tempPath, { force: true });
    } else if (artifactOp.kind === 'record-stop' && existing.inFlight === 'stopping' && !existing.autoStopPromise) {
      existing.inFlight = 'active';
      this.armRecordingAutoStop(session, existing);
    }
  }

  private async finalizeResult(
    session: string,
    driver: BuiltinAgentDriver,
    exit: ChildExit,
    artifactOp: FinalizeArtifactOp | null,
    options?: { preserveOnAutoStop?: ActiveRecording },
  ): Promise<HostedAgentExecResult> {
    const base: HostedAgentExecResult = {
      code: exit.code,
      signal: exit.signal,
      stdout: exit.stdout,
      stderr: exit.timedOut
        ? `${exit.stderr}${exit.stderr && !exit.stderr.endsWith('\n') ? '\n' : ''}Hosted ${driver} command timed out.\n`
        : exit.stderr,
    };

    const budgetCheck = (candidate: HostedAgentExecResult): HostedAgentExecResult => {
      if (this.fitsNoiseBudget(candidate)) return candidate;
      return refusedResult({
        code: 'STIM_OUTPUT_TOO_LARGE',
        message: 'The hosted command output exceeds the RPC message size limit.',
        remedy: 'Narrow the command output (for example pass `-i` or `--depth` to snapshot) and retry.',
      });
    };

    if (!artifactOp) {
      return budgetCheck(base);
    }

    if (artifactOp.kind === 'screenshot') {
      if (exit.code === 0 && exit.signal === null) {
        const registered = await this.registerArtifact(session, artifactOp.tempPath, 'screenshot');
        if (registered && 'refusal' in registered) {
          rmSync(artifactOp.tempPath, { force: true });
          return refusedResult(registered.refusal);
        }
        if (registered && 'artifact' in registered) {
          const scrubbed: HostedAgentExecResult = {
            ...base,
            stdout: scrubHostArtifactPath(base.stdout, [artifactOp.tempPath, registered.realPath]),
            stderr: scrubHostArtifactPath(base.stderr, [artifactOp.tempPath, registered.realPath]),
            artifact: registered.artifact,
          };
          if (!this.fitsNoiseBudget(scrubbed)) {
            this.ackArtifact(session, registered.artifact.id);
            return refusedResult({
              code: 'STIM_OUTPUT_TOO_LARGE',
              message: 'The hosted command output exceeds the RPC message size limit.',
              remedy: 'Narrow the command output and retry.',
            });
          }
          return scrubbed;
        }
      }
      rmSync(artifactOp.tempPath, { force: true });
      return budgetCheck({
        ...base,
        stdout: scrubHostArtifactPath(base.stdout, [artifactOp.tempPath]),
        stderr: scrubHostArtifactPath(base.stderr, [artifactOp.tempPath]),
      });
    }

    if (artifactOp.kind === 'record-start') {
      const reservation = this.recordings.get(session);
      if (exit.code === 0 && exit.signal === null) {
        if (reservation) {
          reservation.inFlight = 'active';
          this.armRecordingAutoStop(session, reservation);
        }
      } else {
        if (reservation?.timer) clearTimeout(reservation.timer);
        this.recordings.delete(session);
        if (artifactOp.tempPath) rmSync(artifactOp.tempPath, { force: true });
      }
      const scrubPaths = artifactOp.tempPath ? [artifactOp.tempPath] : [];
      return budgetCheck(
        scrubPaths.length > 0
          ? {
              ...base,
              stdout: scrubHostArtifactPath(base.stdout, scrubPaths),
              stderr: scrubHostArtifactPath(base.stderr, scrubPaths),
            }
          : base,
      );
    }

    // record-stop
    const reservation = this.recordings.get(session);
    const agentSession = reservation?.agentSession ?? (driver === 'argent' ? 'argent' : 'stim-hosted');
    if (exit.code !== 0 || exit.signal !== null || exit.timedOut || exit.aborted) {
      // Retain reservation so the caller can retry `record stop` / `screen-recording-stop`.
      if (reservation && !options?.preserveOnAutoStop) {
        reservation.inFlight = 'active';
        this.armRecordingAutoStop(session, reservation);
      }
      const scrubPaths = artifactOp.tempPath ? [artifactOp.tempPath] : [];
      return budgetCheck(
        scrubPaths.length > 0
          ? {
              ...base,
              stdout: scrubHostArtifactPath(base.stdout, scrubPaths),
              stderr: scrubHostArtifactPath(base.stderr, scrubPaths),
            }
          : base,
      );
    }

    // The driver exited 0, so it has already stopped recording and cleared its own state.
    if (!options?.preserveOnAutoStop) {
      if (reservation?.timer) clearTimeout(reservation.timer);
      this.recordings.delete(session);
    }

    let sourcePath = artifactOp.tempPath;
    if (driver === 'argent') {
      const parsedPath = extractArgentRecordingPath(exit.stdout);
      if (!parsedPath || !existsSync(parsedPath)) {
        return refusedResult({
          code: 'STIM_IO_ERROR',
          message: 'Hosted Argent screen-recording-stop succeeded without returning a transferable recording file.',
          remedy: 'Start a new recording if needed, or stop the hosted session with `stim stop`.',
        });
      }
      let realCandidate: string;
      try {
        realCandidate = realpathSync(parsedPath);
      } catch {
        return refusedResult({
          code: 'STIM_IO_ERROR',
          message: 'Hosted Argent recording file could not be resolved on the hosting Mac.',
          remedy: 'Start a new recording if needed, or stop the hosted session with `stim stop`.',
        });
      }
      const allowed = (artifactOp.allowedRoots ?? []).some((root) => isInsideDir(realCandidate, root));
      if (!allowed) {
        return refusedResult({
          code: 'STIM_BAD_ARG',
          message: 'Refused Argent recording path outside the hosted session directory.',
          remedy: 'Ensure hosted Argent writes recordings under its session ARGENT_HOME_DIR or TMPDIR.',
        });
      }
      sourcePath = parsedPath;
    }

    if (!sourcePath) {
      return refusedResult({
        code: 'STIM_IO_ERROR',
        message: 'Hosted recording stop completed without a transferable recording file.',
        remedy: 'Start a new recording if needed, or stop the hosted session with `stim stop`.',
      });
    }

    const registered = await this.registerArtifact(session, sourcePath, 'recording');
    if (!registered) {
      if (artifactOp.tempPath) rmSync(artifactOp.tempPath, { force: true });
      return refusedResult({
        code: 'STIM_IO_ERROR',
        message: `Hosted ${driver} recording stop succeeded without writing a transferable video file.`,
        remedy: 'Start a new recording if needed, or stop the hosted session with `stim stop`.',
      });
    }
    if ('refusal' in registered) {
      rmSync(sourcePath, { force: true });
      return refusedResult(registered.refusal);
    }

    const scrubbed: HostedAgentExecResult = {
      ...base,
      stdout: scrubHostArtifactPath(base.stdout, [sourcePath, registered.realPath]),
      stderr: scrubHostArtifactPath(base.stderr, [sourcePath, registered.realPath]),
      artifact: registered.artifact,
    };
    if (!this.fitsNoiseBudget(scrubbed)) {
      this.ackArtifact(session, registered.artifact.id);
      return refusedResult({
        code: 'STIM_OUTPUT_TOO_LARGE',
        message: 'The hosted recording reply output exceeds the RPC message size limit.',
        remedy: 'Capture a shorter recording or narrow command output.',
      });
    }

    this.attachRecordingResult(session, registered.artifact.id, {
      driver,
      agentSession,
      ext: artifactOp.ext,
      result: scrubbed,
    });
    return scrubbed;
  }

  async close(): Promise<void> {
    this.closing = true;
    const sessions = [
      ...new Set<string>([
        ...this.sessions.keys(),
        ...this.active.keys(),
        ...this.recordings.keys(),
        ...this.artifacts.keys(),
        ...this.argentToolServers.keys(),
        ...this.touchedSessions,
      ]),
    ];
    const results = await Promise.allSettled(sessions.map((session) => this.appStopped(session)));
    this.closed = true;
    const failures: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result?.status === 'rejected') {
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        failures.push(`${sessions[i]}: ${message}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `Hosted agent executor close failed to retire ${failures.length} session(s): ${failures.join('; ')}`,
      );
    }
  }
}
