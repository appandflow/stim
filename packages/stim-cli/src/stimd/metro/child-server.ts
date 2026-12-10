import type { ChildProcess } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { rotatedLogPath } from '@stim-cli/core';
import type { NdjsonRecord, NdjsonWriter } from '../../ndjson.ts';
import { createLineReader } from '../../process-output.ts';
import { cancellableSleep } from '../../cancellation.ts';
import { stopProcessGroup } from './group-stop.ts';
import { captureProcessToken } from '../../process-identity.ts';

interface ChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface ChildServerHandle {
  mode: string;
  serverPid: number | null;
  processToken: string | null;
  child: ChildProcess;
  onExit(cb: (info: ChildExitInfo | null) => void): void;
  close(): Promise<void>;
}

/** Where a dev server's raw output goes: one file per stream in its workspace's logs directory. */
export interface ChildOutput {
  stdout: string;
  stderr: string;
}

/** The fixed invocation stimd builds for a dev server, which the helper runs as its child. */
export interface ServerLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  observesRequests: boolean;
}

/** What the helper tells stimd over the IPC channel stimd opens, before stimd accepts its dev server. */
export type MetroRunMessage =
  | { type: 'registered'; pid: number; processToken: string }
  | { type: 'failed'; message: string };
export const METRO_RUN_ACCEPT = 'metro-run-accept';

const TAIL_MS = 200;
const OUTPUT_TAIL_BYTES = 64 * 1024;
const OUTPUT_TAIL_MAX_BYTES = 8 * 1024 * 1024;
export const OUTPUT_LINE_MAX_CHARS = 2000;
const STREAMS: ('stdout' | 'stderr')[] = ['stdout', 'stderr'];

export function truncateOutputLine(line: string): string {
  if (line.length <= OUTPUT_LINE_MAX_CHARS) return line;
  const last = line.charCodeAt(OUTPUT_LINE_MAX_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? OUTPUT_LINE_MAX_CHARS - 1 : OUTPUT_LINE_MAX_CHARS;
  return `${line.slice(0, end)} ... [truncated, ${line.length} characters]`;
}

interface TailChunk {
  bytes: Buffer;
  truncated: boolean;
  partialFirst: boolean;
}

function completeTailLines(bytes: Buffer, partialFirst: boolean): string[] {
  if (bytes.length === 0) return [];
  const raw = bytes.toString('utf8').split('\n');
  return (partialFirst ? raw.slice(1) : raw).filter((line) => line.trim() !== '');
}

function readTailAt(fd: number, fileSize: number, maxBytes: number): TailChunk {
  const length = Math.min(fileSize, maxBytes);
  const start = fileSize - length;
  const prefix = start > 0 ? 1 : 0;
  const buffer = Buffer.alloc(length + prefix);
  let filled = 0;
  while (filled < buffer.length) {
    const n = readSync(fd, buffer, filled, buffer.length - filled, start - prefix + filled);
    if (n <= 0) break;
    filled += n;
  }
  if (filled <= prefix) return { bytes: Buffer.alloc(0), truncated: start > 0, partialFirst: false };
  return {
    bytes: buffer.subarray(prefix, filled),
    truncated: start > 0,
    partialFirst: prefix > 0 && buffer[0] !== 0x0a,
  };
}

function readTailChunk(file: string, minLines: number): TailChunk {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const fileSize = fstatSync(fd).size;
    if (fileSize <= 0) return { bytes: Buffer.alloc(0), truncated: false, partialFirst: false };
    let maxBytes = OUTPUT_TAIL_BYTES;
    for (;;) {
      const chunk = readTailAt(fd, fileSize, maxBytes);
      if (
        !chunk.truncated ||
        maxBytes >= OUTPUT_TAIL_MAX_BYTES ||
        completeTailLines(chunk.bytes, chunk.partialFirst).length >= minLines
      ) {
        return chunk;
      }
      maxBytes = Math.min(maxBytes * 2, OUTPUT_TAIL_MAX_BYTES);
    }
  } catch {
    return { bytes: Buffer.alloc(0), truncated: false, partialFirst: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function splitTailLines(bytes: Buffer, partialFirst: boolean, count: number): string[] {
  if (bytes.length === 0) return [];
  const raw = bytes.toString('utf8').split('\n');
  const lines = (partialFirst ? raw.slice(1) : raw).filter((line) => line.trim() !== '');
  if (lines.length > 0) return lines.slice(-count);
  const first = raw[0];
  return partialFirst && first && first.trim() !== '' ? [first] : [];
}

/** Reads the last `count` non-empty lines of `file`, falling back to its `.1` generation when `file` holds fewer. */
export function readOutputTail(file: string, count: number): string[] {
  if (count <= 0) return [];
  const current = readTailChunk(file, count);
  if (current.truncated) return splitTailLines(current.bytes, current.partialFirst, count);
  const currentLines = splitTailLines(current.bytes, false, count + 1);
  if (currentLines.length > count || (currentLines.length === count && current.bytes[0] === 0x0a))
    return currentLines.slice(-count);
  const needed = count - currentLines.length + (current.bytes.length > 0 && current.bytes[0] !== 0x0a ? 1 : 0);
  const previous = readTailChunk(rotatedLogPath(file), needed);
  if (previous.bytes.length === 0) return currentLines.slice(-count);
  return splitTailLines(Buffer.concat([previous.bytes, current.bytes]), previous.partialFirst, count);
}

function size(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

export interface OutputTail {
  stop(): void;
  /** How far each file has been read, for a successor to go on from. */
  offsets(): Record<'stdout' | 'stderr', number>;
}

/** Feeds what the child appends to its output files after `from` (by default their current ends) to `onChunk`. */
export function tailChildOutput(
  files: ChildOutput,
  onChunk: (chunk: string, stream: 'stdout' | 'stderr') => void,
  from: Record<'stdout' | 'stderr', number> = { stdout: size(files.stdout), stderr: size(files.stderr) },
): OutputTail {
  const offsets = { ...from };
  const read = () => {
    for (const stream of STREAMS) {
      const end = size(files[stream]);
      if (end < offsets[stream]) offsets[stream] = 0;
      if (end === offsets[stream]) continue;
      const buffer = Buffer.alloc(end - offsets[stream]);
      const fd = openSync(files[stream], 'r');
      try {
        readSync(fd, buffer, 0, buffer.length, offsets[stream]);
      } finally {
        closeSync(fd);
      }
      offsets[stream] = end;
      onChunk(buffer.toString('utf8'), stream);
    }
  };
  const timer = setInterval(() => {
    try {
      read();
    } catch {}
  }, TAIL_MS);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      try {
        read();
      } catch {}
    },
    offsets: () => ({ ...offsets }),
  };
}

/** Turns a child's output into `metro.ndjson` records, dropping a repeat of the same line within a second. */
export function childRecords({
  log,
  toRecord,
  onRecord = null,
}: {
  log: NdjsonWriter;
  toRecord: (chunk: unknown, stream: 'stdout' | 'stderr') => NdjsonRecord | null;
  onRecord?: ((record: NdjsonRecord) => void) | null;
}): { push(chunk: unknown, stream: 'stdout' | 'stderr'): void; flush(): void } {
  let lastMsg: string | null = null;
  let lastAt = 0;
  const emit = (stream: 'stdout' | 'stderr') => (chunk: unknown) => {
    const record = toRecord(chunk, stream);
    if (!record) return;
    if (typeof record.requestId !== 'string') {
      const now = Date.now();
      if (record.msg === lastMsg && now - lastAt < 1000) return;
      lastMsg = typeof record.msg === 'string' ? record.msg : null;
      lastAt = now;
    }
    log.write(record);
    onRecord?.(record);
  };
  const readers = { stdout: createLineReader(emit('stdout')), stderr: createLineReader(emit('stderr')) };
  return {
    push: (chunk, stream) => readers[stream].push(chunk),
    flush: () => {
      readers.stdout.flush();
      readers.stderr.flush();
    },
  };
}

export function superviseChildServer({
  mode,
  child,
  log,
  toRecord,
  signal,
  alive = null,
  killTimeoutMs,
  onRecord = null,
}: {
  mode: string;
  child: ChildProcess;
  log: NdjsonWriter;
  toRecord: (chunk: unknown, stream: 'stdout' | 'stderr') => NdjsonRecord | null;
  signal: (sig: NodeJS.Signals) => boolean;
  alive?: (() => boolean) | null;
  killTimeoutMs: number;
  onRecord?: ((record: NdjsonRecord) => void) | null;
}): ChildServerHandle {
  const records = childRecords({ log, toRecord, onRecord });
  const processToken = child.pid ? captureProcessToken(child.pid) : null;
  child.stdout?.setEncoding?.('utf-8');
  child.stderr?.setEncoding?.('utf-8');
  child.stdout?.on('data', (chunk) => records.push(chunk, 'stdout'));
  child.stderr?.on('data', (chunk) => records.push(chunk, 'stderr'));
  child.on('close', () => records.flush());

  let exited = false;
  let exitInfo: ChildExitInfo | null = null;
  const listeners: ((info: ChildExitInfo | null) => void)[] = [];
  child.on('exit', (code, sig) => {
    exited = true;
    exitInfo = { code, signal: sig };
    records.flush();
    for (const cb of listeners) cb(exitInfo);
  });
  child.on('error', (err) => {
    if (exited) return;
    exited = true;
    exitInfo = { code: null, signal: null, error: err };
    for (const cb of listeners) cb(exitInfo);
  });

  return {
    mode,
    serverPid: child.pid ?? null,
    processToken,
    child,
    onExit(cb) {
      if (exited) {
        cb(exitInfo);
        return;
      }
      listeners.push(cb);
    },
    async close() {
      if (alive) {
        if (!alive()) return;
        if (!child.pid || !processToken)
          throw new Error(`Could not verify the dev-server process group for pid ${child.pid ?? 'unknown'}.`);
        await stopProcessGroup(
          { pid: child.pid, processToken },
          {
            termMs: killTimeoutMs,
            killMs: Math.min(1000, killTimeoutMs),
            groupAlive: () => alive(),
            signalGroup: () => signal('SIGTERM'),
          },
        );
        return;
      }
      const running = () => !exited && Boolean(child.pid);
      const gone = async () => {
        const deadline = Date.now() + killTimeoutMs;
        while (running() && Date.now() < deadline) await cancellableSleep(25, { ref: false });
        return !running();
      };
      if (!running()) return;
      signal('SIGTERM');
      if (!(await gone())) {
        signal('SIGKILL');
        if (!(await gone())) throw new Error(`Could not confirm shutdown of dev-server pid ${child.pid ?? 'unknown'}.`);
      }
    },
  };
}
