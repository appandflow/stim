import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DeviceHostAgentExecResult } from '@stim-cli/core/protocol';
import {
  HOSTED_ARTIFACT_PATH_PLACEHOLDER,
  isJsonObject,
  parseHostedAgentGrant,
  type BuiltinAgentDriver,
  type DeviceHostMachineCredential,
  type HostedAgentAccess,
} from '@stim-cli/core/state';
import { hostedAgentLine } from '../hosted-names.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { call, connectHost, type HostConnection } from './hosted-client.ts';

const AGENT_EXEC_TIMEOUT_MS = 120_000;
/** Maximum raw artifact bytes a client accepts from a hosted RPC reply (base64 fits inside NoiseSocket 16 MiB cap). */
const MAX_HOSTED_ARTIFACT_BYTES = 12 * 1024 * 1024;

/**
 * Translates a host's `HostedAgentGrant` into the client-side `HostedAgentAccess` stored in workspace state.
 * Commands mirror directly over the authenticated `device-host` RPC channel (Tailscale or LAN), so no local
 * remote-config file or loopback relay is created.
 */
export function agentAccess(
  credential: Pick<DeviceHostMachineCredential, 'machine'>,
  grant: unknown,
  note: (line: string) => void,
  platform: 'macos' | 'ios' | 'android' = 'macos',
): HostedAgentAccess {
  const parsed = grant === undefined ? null : parseHostedAgentGrant(grant);
  if (!parsed || parsed.driver === 'none') {
    if (parsed?.driver === 'none')
      note(hostedAgentLine({ driver: 'none', setting: 'hosting.agentDriver' }, credential.machine));
    else if (grant !== undefined) note(`${credential.machine} offered agent control this Stim does not support.`);
    return { driver: 'none', setting: 'hosting.agentDriver' };
  }
  const drivers = 'drivers' in parsed ? parsed.drivers : undefined;
  const argentOnly =
    platform !== 'macos' && (parsed.driver === 'argent' || (drivers?.length === 1 && drivers[0] === 'argent'));
  const command = argentOnly ? 'stim argent <tool>' : 'stim agent-device <command>';
  return {
    driver: parsed.driver,
    ...(drivers ? { drivers } : {}),
    command,
  };
}

function parseExecResult(machine: string, raw: Record<string, unknown>): DeviceHostAgentExecResult {
  const code = typeof raw.code === 'number' || raw.code === null ? raw.code : null;
  const signal = typeof raw.signal === 'string' || raw.signal === null ? raw.signal : null;
  const stdout = typeof raw.stdout === 'string' ? raw.stdout : '';
  const stderr = typeof raw.stderr === 'string' ? raw.stderr : '';
  const result: DeviceHostAgentExecResult = { code, signal, stdout, stderr };
  if (isJsonObject(raw.artifact) && typeof raw.artifact.base64 === 'string' && typeof raw.artifact.bytes === 'number') {
    result.artifact = {
      base64: raw.artifact.base64,
      bytes: raw.artifact.bytes,
      ...(typeof raw.artifact.ext === 'string' ? { ext: raw.artifact.ext } : {}),
    };
  }
  if (
    isJsonObject(raw.refusal) &&
    typeof raw.refusal.code === 'string' &&
    typeof raw.refusal.message === 'string' &&
    typeof raw.refusal.remedy === 'string'
  ) {
    result.refusal = {
      code: raw.refusal.code,
      message: raw.refusal.message,
      remedy: raw.refusal.remedy,
    };
  }
  if (code === null && signal === null && !result.refusal && !stdout && !stderr) {
    throw new Error(`${machine} returned an incomplete device-host.agent.exec result.`);
  }
  return result;
}

/**
 * Executes a hosted `agent-device` or `argent` command over `device-host.agent.exec` on the authenticated
 * `device-host` connection (works identically over Tailscale and `local:` LAN).
 */
export async function runHostedAgentExec(input: {
  machine: string;
  session: string;
  driver: BuiltinAgentDriver;
  args: string[];
  timeoutMs?: number;
  artifactExt?: string;
  signal?: AbortSignal;
}): Promise<DeviceHostAgentExecResult> {
  const timeoutMs = input.timeoutMs ?? AGENT_EXEC_TIMEOUT_MS;
  let host: HostConnection | undefined;
  const onAbort = () => host?.connection.close();
  input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    host = await connectHost(input.machine, undefined, true, input.signal);
    const raw = await call(
      host,
      'device-host.agent.exec',
      {
        session: input.session,
        driver: input.driver,
        args: input.args,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.artifactExt !== undefined ? { artifactExt: input.artifactExt } : {}),
      },
      timeoutMs + 10_000,
    );
    return parseExecResult(host.machine, raw);
  } finally {
    input.signal?.removeEventListener('abort', onAbort);
    host?.connection.close();
  }
}

function recordingMapPath(root: string): string {
  return join(workspaceDir(root), 'hosted-recordings.json');
}

function readRecordingMap(root: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordingMapPath(root), 'utf8'));
    if (!isJsonObject(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  } catch {
    return {};
  }
}

function writeRecordingMap(root: string, map: Record<string, string>): void {
  const file = recordingMapPath(root);
  if (Object.keys(map).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export function rememberHostedRecordingDest(
  root: string,
  session: string,
  driver: BuiltinAgentDriver,
  destPath: string,
): void {
  const map = readRecordingMap(root);
  map[`${session}:${driver}`] = destPath;
  writeRecordingMap(root, map);
}

export function peekHostedRecordingDest(root: string, session: string, driver: BuiltinAgentDriver): string | null {
  const map = readRecordingMap(root);
  return map[`${session}:${driver}`] ?? null;
}

export function takeHostedRecordingDest(root: string, session: string, driver: BuiltinAgentDriver): string | null {
  const map = readRecordingMap(root);
  const key = `${session}:${driver}`;
  const dest = map[key] ?? null;
  if (dest !== null) {
    delete map[key];
    writeRecordingMap(root, map);
  }
  return dest;
}

export function clearHostedRecordingDest(root: string, session: string): void {
  const map = readRecordingMap(root);
  let changed = false;
  for (const key of Object.keys(map)) {
    if (key.startsWith(`${session}:`)) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) writeRecordingMap(root, map);
}

/** Rewrites the host temp artifact path placeholder in RPC output to the client's local destination path. */
export function rewriteHostedArtifactPath(text: string, destPath: string | null): string {
  if (!destPath || !text.includes(HOSTED_ARTIFACT_PATH_PLACEHOLDER)) return text;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      const escaped = JSON.stringify(destPath).slice(1, -1);
      return text.replaceAll(HOSTED_ARTIFACT_PATH_PLACEHOLDER, escaped);
    } catch {}
  }
  return text.replaceAll(HOSTED_ARTIFACT_PATH_PLACEHOLDER, destPath);
}

/**
 * Validates and atomically writes decoded artifact bytes to `destPath` using an exclusive temp file (`wx`, `0o600`),
 * creating parent directories as needed.
 */
export function writeArtifactFile(
  destPath: string,
  artifact: { base64: string; bytes: number },
  maxBytes: number = MAX_HOSTED_ARTIFACT_BYTES,
): number {
  if (!Number.isInteger(artifact.bytes) || artifact.bytes < 0 || artifact.bytes > maxBytes) {
    throw new Error(
      `Hosted artifact size (${String(artifact.bytes)} bytes) exceeds the ${maxBytes} byte client limit.`,
    );
  }
  const bytes = Buffer.from(artifact.base64, 'base64');
  if (bytes.length !== artifact.bytes) {
    throw new Error(
      `Hosted artifact byte length mismatch: expected ${artifact.bytes} bytes, decoded ${bytes.length} bytes.`,
    );
  }
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, destPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return bytes.length;
}
