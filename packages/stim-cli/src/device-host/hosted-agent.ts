import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  MAX_HOSTED_AGENT_ARTIFACT_BYTES,
  MAX_HOSTED_AGENT_ARTIFACT_CHUNK_BYTES,
  type DeviceHostAgentArtifact,
  type DeviceHostAgentExecResult,
} from '@stim-cli/core/protocol';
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
const ARTIFACT_CHUNK_TIMEOUT_MS = 60_000;
const ARTIFACT_ACK_TIMEOUT_MS = 10_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const OPEN_WRITE_EXCL = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;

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
  if (
    isJsonObject(raw.artifact) &&
    typeof raw.artifact.id === 'string' &&
    raw.artifact.id.length > 0 &&
    typeof raw.artifact.bytes === 'number' &&
    typeof raw.artifact.sha256 === 'string'
  ) {
    result.artifact = {
      id: raw.artifact.id,
      bytes: raw.artifact.bytes,
      sha256: raw.artifact.sha256,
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

export interface HostedAgentExecOutcome {
  result: DeviceHostAgentExecResult;
  writtenDest: string | null;
  artifactError?: { destPath: string; message: string };
}

/**
 * Executes a hosted `agent-device` or `argent` command over `device-host.agent.exec` on the authenticated
 * `device-host` connection (works identically over Tailscale and `local:` LAN), reusing the same connection
 * to stream-download and acknowledge any produced artifact.
 */
export async function runHostedAgentExec(input: {
  machine: string;
  session: string;
  driver: BuiltinAgentDriver;
  args: string[];
  timeoutMs?: number;
  artifactExt?: string;
  signal?: AbortSignal;
  resolveArtifactDest?: (artifact: DeviceHostAgentArtifact) => string | null;
  artifactChunkBytes?: number;
  maxArtifactBytes?: number;
}): Promise<HostedAgentExecOutcome> {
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
    const result = parseExecResult(host.machine, raw);
    let writtenDest: string | null = null;
    let artifactError: { destPath: string; message: string } | undefined;
    if (
      !result.refusal &&
      result.code === 0 &&
      result.signal === null &&
      result.artifact &&
      input.resolveArtifactDest
    ) {
      const destPath = input.resolveArtifactDest(result.artifact);
      if (destPath) {
        try {
          await downloadHostedArtifact(host, input.session, result.artifact, destPath, {
            chunkBytes: input.artifactChunkBytes,
            maxBytes: input.maxArtifactBytes,
            signal: input.signal,
          });
          writtenDest = destPath;
        } catch (error) {
          artifactError = {
            destPath,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
    return { result, writtenDest, ...(artifactError ? { artifactError } : {}) };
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

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);
    if (bytesWritten <= 0) throw new Error('Short write to local artifact temp file.');
    offset += bytesWritten;
  }
}

/** Inserts the hosted device's `--platform` and `--slot` selectors into `stim agent-device` / `stim argent` commands in a remedy. */
export function withHostedDeviceSelectors(remedy: string, device: { platform: string; slot: string }): string {
  const selectors = `--platform ${device.platform}${device.slot === 'default' ? '' : ` --slot ${device.slot}`}`;
  return remedy.replace(/`(stim (?:agent-device|argent))(\s[^`]+)`/g, (full, cmd: string, rest: string) => {
    if (rest.includes('--platform') || rest.includes('--slot')) return full;
    return `\`${cmd} ${selectors}${rest}\``;
  });
}

/** Unique timestamped default filename for a hosted screenshot or recording when the caller omits an output path. */
export function defaultHostedArtifactName(kind: 'screenshot' | 'recording', ext: string): string {
  return `${kind}-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
}

/**
 * Downloads a hosted artifact in bounded chunks over an open `device-host` connection into an exclusive
 * `0o600` temp file, verifies exact byte length and streaming SHA-256 before atomically renaming to `destPath`,
 * and acknowledges the host copy only after the atomic rename succeeds.
 */
export async function downloadHostedArtifact(
  host: { machine: string; connection: Pick<HostConnection['connection'], 'request'> },
  session: string,
  artifact: DeviceHostAgentArtifact,
  destPath: string,
  opts?: { chunkBytes?: number; maxBytes?: number; signal?: AbortSignal },
): Promise<number> {
  const maxBytes = opts?.maxBytes ?? MAX_HOSTED_AGENT_ARTIFACT_BYTES;
  const chunkBytes = Math.min(
    Math.max(opts?.chunkBytes ?? MAX_HOSTED_AGENT_ARTIFACT_CHUNK_BYTES, 1),
    MAX_HOSTED_AGENT_ARTIFACT_CHUNK_BYTES,
  );
  if (!Number.isInteger(artifact.bytes) || artifact.bytes < 0 || artifact.bytes > maxBytes) {
    throw new Error(
      `Hosted artifact size (${String(artifact.bytes)} bytes) exceeds the ${maxBytes} byte client limit.`,
    );
  }
  if (!SHA256_HEX.test(artifact.sha256)) {
    throw new Error('Hosted artifact reported an invalid SHA-256 digest.');
  }

  try {
    if (statSync(destPath).isDirectory()) {
      throw Object.assign(new Error(`EISDIR: destination path is a directory: ${destPath}`), { code: 'EISDIR' });
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EISDIR') throw error;
  }

  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tmp, OPEN_WRITE_EXCL, 0o600);
  let closed = false;
  let renamed = false;

  try {
    const hash = createHash('sha256');
    let offset = 0;
    while (true) {
      opts?.signal?.throwIfAborted();
      const remaining = artifact.bytes - offset;
      const requestLength = remaining > 0 ? Math.min(chunkBytes, remaining) : 1;
      const rawChunk = await call(
        host,
        'device-host.agent.artifact.chunk',
        { session, id: artifact.id, offset, length: requestLength },
        ARTIFACT_CHUNK_TIMEOUT_MS,
      );
      if (
        typeof rawChunk.base64 !== 'string' ||
        typeof rawChunk.bytes !== 'number' ||
        !Number.isInteger(rawChunk.bytes) ||
        rawChunk.bytes < 0 ||
        typeof rawChunk.eof !== 'boolean'
      ) {
        throw new Error(`${host.machine} returned an invalid artifact chunk.`);
      }
      const decoded = Buffer.from(rawChunk.base64, 'base64');
      if (decoded.length !== rawChunk.bytes) {
        throw new Error(
          `Hosted artifact chunk byte length mismatch at offset ${offset}: expected ${rawChunk.bytes} bytes, decoded ${decoded.length} bytes.`,
        );
      }
      if (offset + decoded.length > artifact.bytes) {
        throw new Error(`Hosted artifact exceeded declared size (${artifact.bytes} bytes) during transfer.`);
      }
      if (decoded.length > 0) {
        await writeAll(handle, decoded);
        hash.update(decoded);
        offset += decoded.length;
      }
      if (rawChunk.eof) break;
      if (decoded.length === 0) {
        throw new Error(`${host.machine} returned an empty non-EOF artifact chunk at offset ${offset}.`);
      }
      if (offset >= artifact.bytes) break;
    }

    if (offset !== artifact.bytes) {
      throw new Error(
        `Hosted artifact byte length mismatch: expected ${artifact.bytes} bytes, received ${offset} bytes.`,
      );
    }
    const actualSha256 = hash.digest('hex');
    if (actualSha256 !== artifact.sha256) {
      throw new Error(`Hosted artifact SHA-256 mismatch: expected ${artifact.sha256}, received ${actualSha256}.`);
    }

    await handle.close();
    closed = true;
    renameSync(tmp, destPath);
    renamed = true;
  } catch (error) {
    if (!closed) await handle.close().catch(() => {});
    if (!renamed) rmSync(tmp, { force: true });
    throw error;
  }

  try {
    await call(host, 'device-host.agent.artifact.ack', { session, id: artifact.id }, ARTIFACT_ACK_TIMEOUT_MS);
  } catch {
    // Best-effort: the local artifact is already atomically saved; host will prune on session stop.
  }

  return artifact.bytes;
}
