import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentRecordSelection, AgentTarget, NdjsonRecord } from '@stim-cli/core/state';

/**
 * Argent's MCP call log: `ARGENT_MCP_LOG`, else `mcp-calls.log` in `ARGENT_HOME_DIR`, else in `~/.argent`
 * (software-mansion/argent `packages/argent-mcp/src/mcp-server.ts`, `configuration-core/src/home.ts`). The MCP
 * server reads these from its own environment, which its editor config sets; Stim can only read its own.
 */
export function argentCallLogPath(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  const log = env.ARGENT_MCP_LOG?.trim();
  if (log) return resolve(log);
  const argentHome = env.ARGENT_HOME_DIR?.trim();
  return join(argentHome ? resolve(argentHome) : join(home, '.argent'), 'mcp-calls.log');
}

interface PendingCall {
  name: string;
  at: number;
  device: string | null;
}

/**
 * A `tool_result` carries no arguments or call id, only `ts` and `durationMs` measured from the same start as its
 * `tool_called` record's `ts` (`argent-mcp/src/mcp-server.ts`), so the two agree to a few milliseconds.
 */
const START_TOLERANCE_MS = 5;
const MAX_PENDING_CALLS = 256;

interface Cursor {
  identity: string;
  offset: number;
}

interface Chunk {
  text: string;
  next: number;
  identity: string;
}

async function readFrom(path: string, start: number): Promise<Chunk | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    const size = Number(stats.size);
    const identity = `${stats.dev}:${stats.ino}`;
    if (size <= start) return { text: '', next: size < start ? 0 : start, identity };
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    return { text: end < 0 ? '' : buffer.toString('utf8', 0, end + 1), next: start + end + 1, identity };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

interface CallLogEntry {
  ts?: unknown;
  event?: unknown;
  name?: unknown;
  args?: unknown;
  durationMs?: unknown;
  isError?: unknown;
  error?: unknown;
}

function parseEntry(line: string): CallLogEntry | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function deviceOf(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const { udid, device_id: deviceId }: { udid?: unknown; device_id?: unknown } = args;
  return typeof udid === 'string' ? udid : typeof deviceId === 'string' ? deviceId : null;
}

function firstLine(text: unknown): string {
  return typeof text === 'string' ? (text.split('\n')[0] ?? '') : '';
}

export interface ArgentActionReaderOptions {
  targets: AgentTarget[] | (() => AgentTarget[]);
  sinceTs?: number;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Reads the tool calls Argent's MCP server logged for the workspace's simulators and emulators, incrementally. Each
 * completed call is one agent record with the tool name, never its arguments or result. Calls of one tool started on
 * different devices within the matching tolerance cannot be told apart, so their results are dropped.
 */
export function createArgentActionReader({
  targets,
  sinceTs = -Infinity,
  env = {},
  home = homedir(),
}: ArgentActionReaderOptions): (selection?: AgentRecordSelection) => Promise<NdjsonRecord[]> {
  const path = argentCallLogPath(env, home);
  let cursor: Cursor | null = null;
  let pending: PendingCall[] = [];

  return async (selection) => {
    const devices = (typeof targets === 'function' ? targets() : targets).filter(
      (target) => target.platform === 'ios' || target.platform === 'android',
    );
    const lines: string[] = [];
    let chunk: Chunk | null;
    if (!cursor) {
      const rotated = `${path}.1`;
      const mtime = await stat(rotated).then(
        (info) => info.mtimeMs,
        () => -Infinity,
      );
      if (mtime >= sinceTs) lines.push(...((await readFrom(rotated, 0))?.text.split('\n') ?? []));
      chunk = await readFrom(path, 0);
    } else {
      chunk = await readFrom(path, cursor.offset);
      if (chunk && chunk.identity !== cursor.identity) {
        // Argent moves a full log to mcp-calls.log.1 (argent-mcp/src/call-log.ts); finish the old file there.
        const rotated = await readFrom(`${path}.1`, cursor.offset);
        if (rotated?.identity === cursor.identity) lines.push(...rotated.text.split('\n'));
        chunk = await readFrom(path, 0);
      }
    }
    if (chunk) {
      lines.push(...chunk.text.split('\n'));
      cursor = { identity: chunk.identity, offset: chunk.next };
    } else cursor ??= { identity: '', offset: 0 };

    const byId = new Map(devices.map((target) => [target.id.toUpperCase(), target]));
    const records: NdjsonRecord[] = [];
    for (const line of lines) {
      if (!line.includes('"event":"tool_')) continue;
      const entry = parseEntry(line);
      if (!entry) continue;
      const at = typeof entry.ts === 'string' ? Date.parse(entry.ts) : Number.NaN;
      if (!Number.isFinite(at) || typeof entry.name !== 'string') continue;
      if (entry.event === 'tool_called') {
        pending.push({ name: entry.name, at, device: deviceOf(entry.args) });
        if (pending.length > MAX_PENDING_CALLS) pending = pending.slice(-MAX_PENDING_CALLS);
        continue;
      }
      if (entry.event !== 'tool_result' || typeof entry.durationMs !== 'number') continue;
      const startedAt = at - entry.durationMs;
      const owners = pending.filter(
        (call) => call.name === entry.name && Math.abs(call.at - startedAt) <= START_TOLERANCE_MS,
      );
      const [call] = owners;
      if (!call) continue;
      if (owners.some((owner) => owner.device?.toUpperCase() !== call.device?.toUpperCase())) {
        pending = pending.filter((candidate) => !owners.includes(candidate));
        continue;
      }
      pending = pending.filter((candidate) => candidate !== call);
      const target = call.device ? byId.get(call.device.toUpperCase()) : undefined;
      if (!target || at < sinceTs) continue;
      const failed = entry.isError === true;
      const record: NdjsonRecord = {
        ts: at,
        ...(call.at <= at ? { startedAt: call.at } : {}),
        src: 'agent',
        level: failed ? 'error' : 'info',
        msg: failed ? `argent ${entry.name} failed: ${firstLine(entry.error)}` : `argent ${entry.name}`,
        event: failed ? 'agent_failed' : 'agent_action',
        command: entry.name,
        platform: target.platform,
        deviceId: target.id,
        ...(target.slot === 'default' ? {} : { slot: target.slot }),
      };
      if (!selection || selection.matches(record)) records.push(record);
    }
    return selection?.tail === undefined ? records : records.slice(-selection.tail);
  };
}
