import { open } from 'node:fs/promises';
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
  ambiguous: boolean;
}

/**
 * A `tool_result` carries no arguments or call id, only `ts` and `durationMs` measured from the same start as its
 * `tool_called` record's `ts` (`argent-mcp/src/mcp-server.ts`), so the two agree to a few milliseconds. Two calls of
 * one tool started within twice this tolerance can match the same result.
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

export interface ArgentActionReaderOptions {
  targets: AgentTarget[] | (() => AgentTarget[]);
  sinceTs?: number;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Reads the tool calls Argent's MCP server logged for the workspace's simulators, incrementally. Each completed call
 * is one agent record with the tool name, never its arguments, result or error text. A result that a call of the same
 * tool on another device could also own is dropped. Android calls are not read: the log names an emulator only by its
 * serial, which another AVD, or an emulator on the machine a linked tool-server runs on, can also hold.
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
    const devices = (typeof targets === 'function' ? targets() : targets).filter((target) => target.platform === 'ios');
    if (!devices.length) return [];
    const texts: string[] = [];
    let chunk: Chunk | null;
    if (!cursor) {
      const rotated = await readFrom(`${path}.1`, 0);
      if (rotated) texts.push(rotated.text);
      chunk = await readFrom(path, 0);
    } else {
      chunk = await readFrom(path, cursor.offset);
      if (chunk && chunk.identity !== cursor.identity) {
        // Argent moves a full log to mcp-calls.log.1 (argent-mcp/src/call-log.ts); finish the old file there.
        const rotated = await readFrom(`${path}.1`, cursor.offset);
        if (rotated?.identity === cursor.identity) texts.push(rotated.text);
        chunk = await readFrom(path, 0);
      }
    }
    if (chunk) {
      texts.push(chunk.text);
      cursor = { identity: chunk.identity, offset: chunk.next };
    } else cursor ??= { identity: '', offset: 0 };

    const byId = new Map(devices.map((target) => [target.id.toUpperCase(), target]));
    const records: NdjsonRecord[] = [];
    for (const text of texts)
      for (const line of text.split('\n')) {
        if (!line.includes('"event":"tool_')) continue;
        const entry = parseEntry(line);
        if (!entry) continue;
        const at = typeof entry.ts === 'string' ? Date.parse(entry.ts) : Number.NaN;
        if (!Number.isFinite(at) || typeof entry.name !== 'string') continue;
        if (entry.event === 'tool_called') {
          const call: PendingCall = {
            name: entry.name,
            at,
            device: deviceOf(entry.args)?.toUpperCase() ?? null,
            ambiguous: false,
          };
          for (const other of pending)
            if (
              other.name === call.name &&
              Math.abs(other.at - at) <= 2 * START_TOLERANCE_MS &&
              (other.device === null || other.device !== call.device)
            ) {
              other.ambiguous = true;
              call.ambiguous = true;
            }
          pending.push(call);
          if (pending.length > MAX_PENDING_CALLS) pending = pending.slice(-MAX_PENDING_CALLS);
          continue;
        }
        if (entry.event !== 'tool_result' || typeof entry.durationMs !== 'number') continue;
        const startedAt = at - entry.durationMs;
        let call: PendingCall | undefined;
        for (const candidate of pending)
          if (
            candidate.name === entry.name &&
            Math.abs(candidate.at - startedAt) <= START_TOLERANCE_MS &&
            (!call || Math.abs(candidate.at - startedAt) < Math.abs(call.at - startedAt))
          )
            call = candidate;
        if (!call) continue;
        pending = pending.filter((candidate) => candidate !== call);
        const target = call.device ? byId.get(call.device) : undefined;
        if (call.ambiguous || !target || at < sinceTs) continue;
        const failed = entry.isError === true;
        const record: NdjsonRecord = {
          ts: at,
          ...(call.at <= at ? { startedAt: call.at } : {}),
          src: 'agent',
          level: failed ? 'error' : 'info',
          msg: failed ? `argent ${entry.name} failed` : `argent ${entry.name}`,
          event: failed ? 'agent_failed' : 'agent_action',
          command: entry.name,
          platform: target.platform,
          deviceId: target.id,
          ...(target.slot === 'default' ? {} : { slot: target.slot }),
        };
        if (!selection || selection.matches(record)) records.push(record);
      }
    records.sort((a, b) => Number(a.ts) - Number(b.ts));
    return selection?.tail === undefined ? records : records.slice(Math.max(0, records.length - selection.tail));
  };
}
