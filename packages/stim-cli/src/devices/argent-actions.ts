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

/** The newest `tool_called` time in `lines` for each device id, keyed by the uppercased `udid` or `device_id`. */
export function argentLastCalls(lines: Iterable<string>): Map<string, number> {
  const last = new Map<string, number>();
  for (const line of lines) {
    if (!line.includes('"event":"tool_called"')) continue;
    const entry = parseEntry(line);
    const device = entry?.event === 'tool_called' ? deviceOf(entry.args)?.toUpperCase() : undefined;
    const at = typeof entry?.ts === 'string' ? Date.parse(entry.ts) : Number.NaN;
    if (device && Number.isFinite(at) && !((last.get(device) ?? -Infinity) >= at)) last.set(device, at);
  }
  return last;
}

export interface ArgentActionReaderOptions {
  targets: AgentTarget[] | (() => AgentTarget[]);
  sinceTs?: number;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Reads the tool calls Argent's MCP server logged for the workspace's simulators, incrementally. Each `tool_called`
 * record is one agent record at the call's start with the tool name, never its arguments. Results are not read: a
 * `tool_result` names no device or call id (`argent-mcp/src/mcp-server.ts`), so its outcome cannot be tied to a
 * device. Android calls are not read: the log names an emulator only by its serial, which another AVD, or an emulator
 * on the machine a linked tool-server runs on, can also hold.
 */
export function createArgentActionReader({
  targets,
  sinceTs = -Infinity,
  env = {},
  home = homedir(),
}: ArgentActionReaderOptions): (selection?: AgentRecordSelection) => Promise<NdjsonRecord[]> {
  const path = argentCallLogPath(env, home);
  let cursor: Cursor | null = null;

  return async (selection) => {
    const devices = (typeof targets === 'function' ? targets() : targets).filter((target) => target.platform === 'ios');
    if (!devices.length) return [];
    const texts: string[] = [];
    let chunk: Chunk | null;
    if (!cursor) {
      chunk = await readFrom(path, 0);
      const rotated = await readFrom(`${path}.1`, 0);
      if (rotated && rotated.identity !== chunk?.identity) texts.push(rotated.text);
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
        if (!line.includes('"event":"tool_called"')) continue;
        const entry = parseEntry(line);
        if (entry?.event !== 'tool_called' || typeof entry.name !== 'string') continue;
        const at = typeof entry.ts === 'string' ? Date.parse(entry.ts) : Number.NaN;
        const target = byId.get(deviceOf(entry.args)?.toUpperCase() ?? '');
        if (!target || !(at >= sinceTs)) continue;
        const record: NdjsonRecord = {
          ts: at,
          src: 'agent',
          level: 'info',
          msg: `argent ${entry.name}`,
          event: 'agent_action',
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
