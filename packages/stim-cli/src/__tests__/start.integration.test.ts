import { CliExit } from '../cli-operation.ts';
import * as portProbes from '../ports.ts';
import * as listeningPorts from '../listening-ports.ts';
import assert from 'node:assert';
import { rotatedLogPath, workspaceId } from '@stim-cli/core';
import { parseWorkspaceLink } from '@stim-cli/core/workspace-link';
import { captureProcessToken, inspectProcessIdentity } from '../process-identity.ts';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn as spawnChild, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Op } from '../cli/define-op.ts';
import { getProject, upsertProject } from '../workspace/config.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { workspaceLinks } from '../devices/stim-desktop.ts';
import { withManagedRemoteWorktreeLock, withManagedTunnelLock, type TunnelRecord } from '../engine/tunnel.ts';
import { withWorkspaceProcessLock, workspaceProcessLockPath } from '../engine/workspace-process-lock.ts';
import { workspaceAgentDeviceDir, workspaceLogsDir } from '../workspace/paths.ts';

const metroOutputFile = (workspace: string) => join(workspaceLogsDir(workspace), 'metro.stderr.log');
import { workspaceMetadataFile } from '@stim-cli/core/state';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';
import { readMetroTunnel } from '../stimd/metro/state.ts';
import * as supervisorState from '../stimd/metro/state.ts';
import { resolveSupervisorTarget } from '../stimd/metro/ownership.ts';
import { OUTPUT_LINE_MAX_CHARS, readOutputTail, truncateOutputLine } from '../stimd/metro/child-server.ts';
import { liveSupervisor, failureEvidence, startDevServer, startOp } from '../commands/start.ts';
import { closeMetroChildren, ensureMetro, openMetroChildren } from '../stimd/metro/children.ts';
import { resolveProjectSettingsAsync } from '../workspace/settings.ts';
import { asProcessExit } from './_factories.ts';

vi.mock('../devices/stim-desktop.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../devices/stim-desktop.ts')>();
  return {
    ...actual,
    workspaceLinks: vi.fn<typeof actual.workspaceLinks>(actual.workspaceLinks),
  };
});

let tmpHome: string;
let root: string;
const originalCwd = process.cwd();

function stimdTunnel(provider: 'ngrok' | 'cloudflared' | 'tailscale', url: string, pid = 4242, reused = false) {
  return async (params: { port: number }) => {
    const record = {
      provider,
      pid,
      url,
      port: params.port,
      startedAt: 'T',
      processToken: 'linux:100',
    };
    const running = readMetroTunnel(root)?.kind === 'managed';
    writeWorkspaceState(root, { metroTunnel: { kind: 'managed', ...record } });
    return { op: 'tunnel', reused: reused || running, ...record };
  };
}

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'stim-test-'));
  process.env.STIM_HOME = tmpHome;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-ws-')));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ws', dependencies: { 'react-native': '0.81.0' } }));
});

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  resetExecutor();
  rmSync(tmpHome, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

type StartOverrides = NonNullable<Parameters<typeof startOp>[0]>;

/** stimd's `metro.ensure`, run through the executor: the spawned stand-in is the Metro stimd starts, and its exit is stimd's `metro-exited`. */
const stimdMetro: NonNullable<StartOverrides['ensureMetro']> = (params, _timeoutMs, _operation, signal) => {
  const recorded = readWorkspaceState(params.root)?.supervisor;
  if (recorded?.port === params.port && inspectProcessIdentity(recorded) === 'same')
    return Promise.resolve({
      op: 'metro',
      state: 'running',
      pid: recorded.pid,
      port: params.port,
    });
  if (params.attachOnly)
    return Promise.resolve({
      op: 'error',
      code: 'metro-exited',
      message: 'the dev server exited before it answered',
    });
  return new Promise((resolve) => {
    signal?.addEventListener('abort', () => resolve(null), { once: true });
    const args = [
      'metro.ensure',
      '--root',
      params.root,
      '--port',
      String(params.port),
      ...(params.tunnel ? ['--tunnel'] : []),
      ...(params.resetCache ? ['--reset-cache'] : []),
      ...(params.publicOrigin ? ['--public-origin', params.publicOrigin] : []),
    ];
    try {
      const child = getExecutor().spawn('stimd', args, {});
      child.on?.('exit', (code: unknown, sig: unknown) =>
        resolve({
          op: 'error',
          code: 'metro-exited',
          message: `exited (${String(sig ?? code)})`,
        }),
      );
      child.on?.('error', (error: Error) => resolve({ op: 'error', code: 'metro-start', message: error.message }));
    } catch (error) {
      resolve({ op: 'error', code: 'metro-start', message: String(error) });
    }
  });
};

const registerPosixStart = (overrides: StartOverrides = {}) =>
  startOp({
    ensureMetro: stimdMetro,
    ...overrides,
    platform: process.platform === 'win32' ? 'linux' : process.platform,
  });

function captureAction(register: () => Op) {
  const op = register();
  return (opts: Record<string, unknown> = {}) => op.run?.({ args: [], options: opts, parent: {}, version: '0.0.0' });
}

interface ChildStub {
  pid?: number | undefined;
  unref(): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
}

interface SpawnCall {
  cmd: string;
  args: readonly string[];
  opts: SpawnOptions;
}

interface MetroExecutorMock {
  calls: { run: string[]; spawn: SpawnCall[] };
  listening: boolean;
  runFile(): string;
  runFileAsync(file: string, args?: readonly string[]): Promise<string>;
  runFileQuiet(file: string, args?: readonly string[]): string;
  spawn(cmd: string, args: readonly string[], opts: SpawnOptions): ChildStub;
}

const DEAD_LISTENER_PID = 999999901;

function metroExecutor({
  listeners = {},
  cwd = root,
  spawnResult = null,
}: {
  listeners?: Record<string, number>;
  cwd?: string;
  spawnResult?: ChildStub | null;
} = {}): MetroExecutorMock {
  const calls: { run: string[]; spawn: SpawnCall[] } = { run: [], spawn: [] };
  return {
    calls,
    listening: false,
    runFile() {
      return '';
    },
    async runFileAsync(file, args = []) {
      return file === 'lsof' ? this.runFileQuiet(file, args) : '';
    },
    runFileQuiet(file, args = []) {
      if (file !== 'lsof') return '';
      const cmd = [file, ...args].join(' ');
      calls.run.push(cmd);
      const listening = /lsof -nP -iTCP:(\d+)/.exec(cmd);
      if (listening) return listeners[listening[1] ?? ''] ? String(listeners[listening[1] ?? '']) : '';
      const cwdPid = /lsof -a -p (\d+) -d cwd/.exec(cmd);
      if (cwdPid) return `p${cwdPid[1]}\nfcwd\nn${cwd}`;
      return '';
    },
    spawn(cmd, args, opts) {
      calls.spawn.push({ cmd, args, opts });
      return spawnResult || { pid: 4242, unref() {}, on() {} };
    },
  };
}

const openServers: Server[] = [];

async function metroListener() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('packager-status:running');
  });
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return { server, port: address.port };
}

async function managedStartExecutor() {
  const { port } = await metroListener();
  const exec = metroExecutor();
  const base = exec.runFileQuiet.bind(exec);
  exec.runFileQuiet = (file, args = []) => {
    if ([file, ...args].join(' ') === `lsof -nP -iTCP:${port} -sTCP:LISTEN -t`)
      return exec.listening ? String(process.pid) : '';
    return base(file, args);
  };
  exec.spawn = (cmd, args, opts) => {
    exec.calls.spawn.push({ cmd, args, opts });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'bare-inproc',
      },
    });
    exec.listening = true;
    return { pid: process.pid, unref() {}, on() {} };
  };
  setExecutor(exec);
  upsertProject(root, {
    metroPort: port,
    settings: { metro: { tunnel: 'ngrok' } },
  });
  return { exec, port };
}

function contendedRemoteStart() {
  let markContended!: () => void;
  let markReleased!: () => void;
  const contended = new Promise<void>((resolve) => {
    markContended = resolve;
  });
  const released = new Promise<void>((resolve) => {
    markReleased = resolve;
  });
  const withWorktreeLock: typeof withManagedRemoteWorktreeLock = (workspaceRoot, fn) =>
    withManagedRemoteWorktreeLock(workspaceRoot, fn, {
      sleep: () => {
        markContended();
        return released;
      },
    }).finally(markReleased);
  return { contended, withWorktreeLock };
}

async function runAction(
  opts: Record<string, unknown>,
  register: () => Op = registerPosixStart,
  onStderr?: (line: string) => void,
) {
  const run = captureAction(register);
  const logs: string[] = [];
  const errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  let exitCode = null;
  const immediateExits: unknown[] = [];
  console.log = (l) => logs.push(String(l));
  console.error = (l) => {
    errs.push(String(l));
    onStderr?.(String(l));
  };
  process.exit = asProcessExit((c) => {
    immediateExits.push(c);
    exitCode = c;
  });
  process.chdir(root);
  try {
    try {
      await run(opts);
    } catch (error) {
      if (!(error instanceof CliExit)) throw error;
      exitCode = error.exitCode;
    }
  } finally {
    process.chdir(originalCwd);
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
  }
  return { logs, errs, exitCode, immediateExits };
}

async function runConcurrentActions(opts: Record<string, unknown>, register: () => Op) {
  const run = captureAction(register);
  const logs: string[] = [];
  const errs: string[] = [];
  const exits: Array<string | number | null | undefined> = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  console.log = (line) => logs.push(String(line));
  console.error = (line) => errs.push(String(line));
  process.exit = asProcessExit((code) => exits.push(code));
  process.chdir(root);
  try {
    await Promise.all(
      [run(opts), run(opts)].map((task) =>
        Promise.resolve(task).catch((error: unknown) => {
          if (!(error instanceof CliExit)) throw error;
          exits.push(error.exitCode);
        }),
      ),
    );
  } finally {
    process.chdir(originalCwd);
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
  }
  return { logs, errs, exits };
}

async function runSpawnedExpoStart({
  options = {},
  settings,
  tunnelDelayMs,
  exitAfterTunnel = false,
}: {
  options?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  tunnelDelayMs?: number;
  exitAfterTunnel?: boolean;
}) {
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'ws',
      dependencies: { expo: '54.0.0' },
      scripts: { ios: 'expo run:ios' },
    }),
  );
  const { server, port } = await metroListener();
  const exec = metroExecutor({ listeners: {} });
  const childHandlers: Record<string, (...args: unknown[]) => void> = {};
  let tunnelWritten: Promise<number | null> = Promise.resolve(null);
  exec.spawn = (cmd, args, opts) => {
    exec.calls.spawn.push({ cmd, args, opts });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });
    exec.listening = true;
    if (tunnelDelayMs !== undefined) {
      tunnelWritten = new Promise((resolve) => {
        setTimeout(() => {
          writeWorkspaceState(root, {
            metroTunnel: { kind: 'expo', url: 'exp://remote.exp.direct' },
          });
          if (exitAfterTunnel) childHandlers.exit?.(1, null);
          resolve(Date.now());
        }, tunnelDelayMs);
      });
    }
    return {
      pid: process.pid,
      unref() {},
      on(event, cb) {
        childHandlers[event] = cb;
      },
    };
  };
  const base = exec.runFileQuiet.bind(exec);
  exec.runFileQuiet = (file, args = []) => {
    if (new RegExp(`lsof -nP -iTCP:${port}`).test([file, ...args].join(' ')))
      return exec.listening ? String(DEAD_LISTENER_PID) : '';
    return base(file, args);
  };
  setExecutor(exec);
  upsertProject(root, { metroPort: port, ...(settings ? { settings } : {}) });

  try {
    const result = await runAction(options);
    const completedAt = Date.now();
    return {
      result,
      exec,
      port,
      completedAt,
      tunnelWrittenAt: await tunnelWritten,
    };
  } finally {
    server.close();
  }
}

describe('liveSupervisor', () => {
  const alive = () => true;

  test('a supervisor recorded on another port is not the one that would answer here', () => {
    expect(
      liveSupervisor({
        state: { supervisor: { pid: 13, port: 8099 } },
        project: null,
        port: 8082,
        isAlive: alive,
        inspectIdentity: () => 'same',
      }),
    ).toBe(null);
  });
});

describe('failureEvidence (issue #24)', () => {
  test('falls back to any-level records from this attempt when nothing reached error level (#30)', () => {
    const logsDir = join(root, '.stim', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logFile = join(logsDir, 'supervisor.log');
    writeFileSync(logFile, '');
    const rec = (ts: number, msg: string) => JSON.stringify({ ts, level: 'info', src: 'metro', msg });
    writeFileSync(
      join(logsDir, 'metro.ndjson'),
      [rec(1000, 'old noise'), rec(5000, 'PluginError: Failed to resolve plugin'), rec(5001, 'at loadConfig')].join(
        '\n',
      ) + '\n',
    );
    const lines = failureEvidence({ logFile, logsDir, sinceTs: 2000 });
    expect(lines).toContain('metro: PluginError: Failed to resolve plugin');
    expect(lines).toContain('metro: at loadConfig');
    expect(lines.some((l) => l.includes('old noise'))).toBe(false);
    expect(lines.at(-1)).toBe('Full records: `stim logs`');
  });

  test('falls back to rotated stderr .1 when the current file holds fewer than five lines', () => {
    const logsDir = join(root, '.stim', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logFile = join(logsDir, 'metro.stderr.log');
    const rotated = rotatedLogPath(logFile);
    writeFileSync(rotated, 'old-1\nold-2\nold-3\nold-4\nold-5\nold-6\n');
    writeFileSync(logFile, '');
    expect(failureEvidence({ logFile, logsDir, sinceTs: 2000 })).toEqual([
      'old-2',
      'old-3',
      'old-4',
      'old-5',
      'old-6',
      `Metro output: ${rotated}, ${logFile}`,
    ]);
    writeFileSync(logFile, 'cur-1\ncur-2\n');
    expect(failureEvidence({ logFile, logsDir, sinceTs: 2000 })).toEqual([
      'old-4',
      'old-5',
      'old-6',
      'cur-1',
      'cur-2',
      `Metro output: ${rotated}, ${logFile}`,
    ]);
  });

  test('joins a line split across rotated .1 and the current stderr file', () => {
    const logsDir = join(root, '.stim', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logFile = join(logsDir, 'metro.stderr.log');
    const rotated = rotatedLogPath(logFile);
    writeFileSync(rotated, 'old-1\nold-2\nError: cannot ');
    writeFileSync(logFile, 'resolve module\ncur-2\n');
    expect(failureEvidence({ logFile, logsDir, sinceTs: 2000 })).toEqual([
      'old-1',
      'old-2',
      'Error: cannot resolve module',
      'cur-2',
      `Metro output: ${rotated}, ${logFile}`,
    ]);
    writeFileSync(logFile, 'resolve module\n');
    expect(readOutputTail(logFile, 1)).toEqual(['Error: cannot resolve module']);
  });

  test('preserves complete lines at the 8 MiB tail window cap and drops only partial first segments', () => {
    const logsDir = join(root, '.stim', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logFile = join(logsDir, 'metro.stderr.log');
    const windowBytes = 8 * 1024 * 1024;

    const afterNewline = 'first-complete';
    const fillerOnNewline = 'y'.repeat(windowBytes - afterNewline.length - 3);
    writeFileSync(logFile, `prefix-before-window\n${afterNewline}\n${fillerOnNewline}\n`);
    expect(readOutputTail(logFile, 5)).toEqual([afterNewline, fillerOnNewline]);

    const atBoundary = 'at-boundary';
    const fillerAfterNewline = 'z'.repeat(windowBytes - atBoundary.length - 2);
    writeFileSync(logFile, `prefix\n${atBoundary}\n${fillerAfterNewline}\n`);
    expect(readOutputTail(logFile, 5)).toEqual([atBoundary, fillerAfterNewline]);

    const partial = 'mid-line';
    const fillerMidLine = 'w'.repeat(windowBytes - partial.length - 2);
    writeFileSync(logFile, `prefix${partial}\n${fillerMidLine}\n`);
    expect(readOutputTail(logFile, 5)).toEqual([fillerMidLine]);
  });

  test('widens the tail window past 64 KiB so a long error line before a short shutdown line is kept', () => {
    const logsDir = join(root, '.stim', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logFile = join(logsDir, 'metro.stderr.log');
    const longError = `Error: ${'e'.repeat(70 * 1024)}`;

    writeFileSync(logFile, `${longError}\nshutdown\n`);
    expect(readOutputTail(logFile, 5)).toEqual([longError, 'shutdown']);
    expect(failureEvidence({ logFile, logsDir, sinceTs: 2000 })).toEqual([
      truncateOutputLine(longError),
      'shutdown',
      `Metro output: ${logFile}`,
    ]);

    writeFileSync(logFile, `${'p'.repeat(128 * 1024)}\n${longError}\nshutdown\n`);
    expect(readOutputTail(logFile, 2)).toEqual([longError, 'shutdown']);
  });

  test('keeps a >1 MiB stderr line in readOutputTail and truncates it and log records in failureEvidence', () => {
    const logsDir = join(root, '.stim', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logFile = join(logsDir, 'metro.stderr.log');
    const longError = `Error: ${'e'.repeat(1536 * 1024)}`;
    const exactLine = 'x'.repeat(OUTPUT_LINE_MAX_CHARS);
    const longRecord = `BundlerError: ${'m'.repeat(OUTPUT_LINE_MAX_CHARS + 500)}`;

    writeFileSync(logFile, `${longError}\n${exactLine}\nshutdown\n`);
    writeFileSync(
      join(logsDir, 'metro.ndjson'),
      `${JSON.stringify({ ts: 5000, level: 'error', src: 'metro', msg: `${longRecord}\nsecond line` })}\n`,
    );

    expect(readOutputTail(logFile, 5)).toEqual([longError, exactLine, 'shutdown']);
    const tailPrefix = longError.slice(0, OUTPUT_LINE_MAX_CHARS);
    const recordPrefix = longRecord.slice(0, OUTPUT_LINE_MAX_CHARS);
    expect(failureEvidence({ logFile, logsDir, sinceTs: 2000 })).toEqual([
      `${tailPrefix} ... [truncated, ${longError.length} characters]`,
      exactLine,
      'shutdown',
      `Metro output: ${logFile}`,
      `metro: ${recordPrefix} ... [truncated, ${longRecord.length} characters]`,
      'Full records: `stim logs --errors`',
    ]);
  });

  test('truncation does not split a surrogate pair', () => {
    const line = `${'a'.repeat(OUTPUT_LINE_MAX_CHARS - 1)}\u{1F600}tail`;
    const out = truncateOutputLine(line);
    expect(out.startsWith('a'.repeat(OUTPUT_LINE_MAX_CHARS - 1))).toBe(true);
    expect(out.charCodeAt(OUTPUT_LINE_MAX_CHARS - 1)).toBe(0x20);
  });
});

describe('action: already running', { timeout: 30_000 }, () => {
  test('cache reset refuses an external Metro without changing its cache state or device', async () => {
    const { port } = await metroListener();
    setExecutor(metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } }));
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, { lastBuild: { device: 'owned-device' } });
    const before = readWorkspaceState(root);
    const result = await runAction({ json: true, resetCache: true });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '').message).toContain('externally started');
    expect(readWorkspaceState(root)).toEqual({
      ...before,
      lastUsedAt: expect.any(String),
    });
    expect(getProject(root)?.metroPort).toBe(port);
  });

  test('cache reset without a pin leaves the reservation when a foreign process holds it', async () => {
    const { server, port } = await metroListener();
    setExecutor(
      metroExecutor({
        listeners: { [port]: DEAD_LISTENER_PID },
        cwd: '/somewhere/else',
      }),
    );
    upsertProject(root, { metroPort: port });
    let result;
    try {
      result = await runAction({ json: true, resetCache: true });
    } finally {
      server.close();
    }
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '').message).toContain('externally started');
    expect(getProject(root)?.metroPort).toBe(port);
  });

  test('cache reset refuses an unverifiable live supervisor without spawning anything', async () => {
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, { metroPort: 8148 });
    writeWorkspaceState(root, { supervisor: { pid: process.pid, port: 8148 } });
    const result = await runAction({ json: true, resetCache: true });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '').message).toContain('identity');
    expect(exec.calls.spawn).toHaveLength(0);
  });

  test('a healthy dev server with a live supervisor record is a no-op exit 0', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'bare-inproc',
        startedAt: 'T',
      },
    });

    let result;
    try {
      result = await runAction({ json: true });
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(null);
    expect(result.logs.length).toBe(1);
    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts).toEqual({
      port,
      supervisorPid: process.pid,
      mode: 'bare-inproc',
      logsDir: workspaceLogsDir(root),
      agentDevice: { stateDir: workspaceAgentDeviceDir(root) },
      alreadyRunning: true,
    });
    expect(exec.calls.spawn).toEqual([]);
  });

  test('a healthy dev server the agent started itself is reported, not fought, and clears an idle stop', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      devServerStop: {
        reason: 'idle',
        at: new Date().toISOString(),
        idleMinutes: 60,
      },
    });

    let result;
    try {
      result = await runAction({ json: true });
    } finally {
      server.close();
    }

    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts.supervisorPid).toBe(null);
    expect(facts.alreadyRunning).toBe(true);
    expect(result.exitCode).toBe(null);
    expect(exec.calls.spawn).toEqual([]);
    expect(result.errs.join('\n')).toMatch(/started outside Stim/);
    expect(readWorkspaceState(root)?.devServerStop).toBeUndefined();
  });

  test.skipIf(process.platform !== 'darwin')(
    'start links the canonical workspace when LaunchServices finds a stim-desktop handler',
    async () => {
      const { server, port } = await metroListener();
      const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
      const runFileAsync = exec.runFileAsync.bind(exec);
      const runFileQuiet = exec.runFileQuiet.bind(exec);
      exec.runFileAsync = async (file, args) =>
        file === 'osascript' ? '/Applications/Stim.app' : runFileAsync(file, args);
      exec.runFileQuiet = (file: string, args: readonly string[] = []) =>
        file === 'osascript' ? '/Applications/Stim.app' : runFileQuiet(file, args);
      setExecutor(exec);
      upsertProject(root, { metroPort: port });

      let result;
      try {
        result = await runAction({ json: true });
      } finally {
        server.close();
      }

      const link = JSON.parse(result.logs[0] ?? '').links?.desktop;
      expect(link).toContain('https://stim.appandflow.com/open?');
      expect(link).not.toContain(realpathSync(root));
      expect(parseWorkspaceLink(link ?? '')?.workspace).toBe(workspaceId(realpathSync(root)));
    },
  );

  test('the JSON payload carries links and plain output puts the link on stderr only', async () => {
    const { server, port } = await metroListener();
    setExecutor(metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } }));
    upsertProject(root, { metroPort: port });
    const link = 'stim-desktop://workspace?path=/w';
    vi.mocked(workspaceLinks).mockResolvedValue({ desktop: link });

    let json;
    let plain;
    try {
      json = await runAction({ json: true });
      plain = await runAction({});
    } finally {
      server.close();
      vi.mocked(workspaceLinks).mockReset();
    }

    expect(json.logs.length).toBe(1);
    expect(JSON.parse(json.logs[0] ?? '').links).toEqual({ desktop: link });
    expect(json.errs.join('\n')).not.toContain(link);
    expect(plain.logs.join('\n')).not.toContain(link);
    expect(plain.errs.join('\n')).toContain(`Open in Stim: ${link}`);
  });

  test('start --remote refuses an external Expo server that has no public URL', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'ws',
        dependencies: { expo: '54.0.0' },
        scripts: { ios: 'expo run:ios' },
      }),
    );
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'expo' } },
    });

    let result;
    try {
      result = await runAction({ json: true, remote: true });
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '').code).toBe('STIM_REMOTE_START_REQUIRED');
  });

  test('start --remote refuses a Re.Pack app, whose bundle URLs name localhost, before starting anything', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ws', dependencies: { expo: '54.0.0' } }));
    writeFileSync(join(root, 'rock.config.mjs'), "import { pluginRepack } from '@rock-js/plugin-repack';\n");
    const exec = metroExecutor({});
    setExecutor(exec);

    const result = await runAction({ json: true, remote: true });

    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '')).toMatchObject({
      code: 'STIM_REMOTE_METRO_UNREACHABLE',
      remedy: expect.stringContaining('metro.command'),
    });
  });

  test('start --remote accepts an external Expo server with an operator public URL', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'ws',
        dependencies: { expo: '54.0.0' },
        scripts: { ios: 'expo run:ios' },
      }),
    );
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { publicUrl: 'https://metro.example.test' } },
    });

    let result;
    try {
      result = await runAction({ json: true, remote: true });
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(null);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '').alreadyRunning).toBe(true);
  });

  test.each([
    ['owned', true],
    ['external', false],
  ])('start --remote refuses to add a managed tunnel to an existing %s bare server', async (_kind, owned) => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'ngrok' } },
    });
    if (owned) {
      writeWorkspaceState(root, {
        supervisor: {
          pid: process.pid,
          processToken: captureProcessToken(process.pid),
          port,
          mode: 'bare-inproc',
          startedAt: 'T',
        },
      });
    }
    let tunnelStarted = false;

    let result;
    try {
      result = await runAction({ json: true, remote: true }, () =>
        registerPosixStart({
          ensureTunnel: async () => {
            tunnelStarted = true;
            return null;
          },
          isTunnelAlive: () => false,
        }),
      );
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(1);
    expect(tunnelStarted).toBe(false);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '')).toEqual({
      code: 'STIM_REMOTE_START_REQUIRED',
      message: `The dev server on port ${port} is local-only and cannot gain a managed tunnel while it is running.`,
      remedy: owned
        ? 'Run `stim stop`, then `stim start --remote`.'
        : 'Stim does not supervise that server. Set metro.publicUrl to an endpoint that reaches it, or stop it yourself and run `stim start --remote` so Stim supervises it.',
    });
  });

  test('start --remote refuses when a healthy local Expo supervisor has no Expo tunnel', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'ws',
        dependencies: { expo: '54.0.0' },
        scripts: { ios: 'expo run:ios' },
      }),
    );
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'expo' } },
    });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });

    let result;
    try {
      result = await runAction({ json: true, remote: true, wait: '1' });
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '')).toEqual({
      code: 'STIM_REMOTE_START_REQUIRED',
      message: `The Expo dev server on port ${port} is local-only and cannot gain a tunnel while it is running.`,
      remedy: 'Run `stim stop`, then `stim start --remote`.',
    });
  });

  test('a concurrent remote start waits when an owned Expo server is already healthy before its tunnel', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'ws',
        dependencies: { expo: '54.0.0' },
        scripts: { ios: 'expo run:ios' },
      }),
    );
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'expo' } },
    });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });
    const tunnelWritten = new Promise<number>((resolve) => {
      setTimeout(() => {
        writeWorkspaceState(root, {
          metroTunnel: {
            kind: 'expo',
            url: 'exp://already-healthy.exp.direct',
          },
        });
        resolve(Date.now());
      }, 1000);
    });

    let result;
    let completedAt = 0;
    let tunnelWrittenAt = 0;
    try {
      result = await runAction({ json: true, remote: true, wait: '10' });
      completedAt = Date.now();
    } finally {
      tunnelWrittenAt = await tunnelWritten;
      server.close();
    }

    expect(result.exitCode).toBe(null);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '').alreadyRunning).toBe(true);
    expect(completedAt >= tunnelWrittenAt).toBe(true);
  });
});

describe('action: spawning the supervisor', { timeout: 30_000 }, () => {
  test("asks stimd for the workspace's Metro on the reserved port and waits for health", async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      writeWorkspaceState(root, {
        supervisor: {
          pid: process.pid,
          processToken: captureProcessToken(process.pid),
          port,
          mode: 'bare-inproc',
          startedAt: 'T',
        },
      });
      exec.listening = true;
      return { pid: process.pid, unref() {}, on() {} };
    };
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      if (new RegExp(`lsof -nP -iTCP:${port}`).test([file, ...args].join(' ')))
        return exec.listening ? String(DEAD_LISTENER_PID) : '';
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, { metroPort: port, bundleId: 'com.example.ios', androidPackage: 'com.example.android' });

    let result;
    try {
      result = await runAction({ json: true, wait: '10' });
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(null);
    expect(getProject(root)).toMatchObject({ bundleId: 'com.example.ios', androidPackage: 'com.example.android' });
    expect(exec.calls.spawn.map((call) => call.args)).toEqual([
      ['metro.ensure', '--root', root, '--port', String(port)],
    ]);

    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts.port).toBe(port);
    expect(facts.alreadyRunning).toBe(false);
    expect(facts.supervisorPid).toBe(process.pid);
    expect(facts.mode).toBe('bare-inproc');
  });

  test('start verifies a supervisor recorded after the readiness probe but before stimd answers', async () => {
    const { port } = await metroListener();
    const listeners: Record<string, number> = {};
    setExecutor(metroExecutor({ listeners }));
    upsertProject(root, { metroPort: port });
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });

    const result = await runAction(
      { json: true, wait: '10' },
      () =>
        registerPosixStart({
          ensureMetro: async () => {
            listeners[port] = process.pid;
            await ready;
            writeWorkspaceState(root, {
              supervisor: {
                pid: process.pid,
                processToken: captureProcessToken(process.pid),
                port,
                mode: 'bare-inproc',
              },
            });
            return { op: 'metro', state: 'started', pid: process.pid, port };
          },
        }),
      (line) => {
        if (line.includes('starting on port')) markReady();
      },
    );

    expect(JSON.parse(result.logs[0] ?? '')).toMatchObject({ alreadyRunning: false, supervisorPid: process.pid });
  });

  test.each([
    { signal: 'SIGINT', running: true },
    { signal: 'SIGINT', running: false },
  ] as const)('cancelled start reports the server state: $signal, running=$running', async ({ signal, running }) => {
    const { server, port } = await metroListener();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setExecutor(metroExecutor());
    upsertProject(root, { metroPort: port });

    const result = await runAction({ json: true, wait: '10' }, () =>
      registerPosixStart({
        ensureMetro: async () => {
          if (running) await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
          process.emit(signal);
          return null;
        },
      }),
    );

    expect(result.exitCode).toBe(130);
    expect(result.immediateExits).toEqual([]);
    expect(result.logs).toHaveLength(1);
    const payload = JSON.parse(result.logs[0] ?? '');
    expect(payload).toEqual({
      code: 'STIM_CANCELLED',
      message: running
        ? `The Metro startup was cancelled. The dev server on port ${port} is running and was left running.`
        : 'The Metro startup was cancelled.',
      remedy: running ? 'Run `stim stop` to stop the dev server.' : null,
    });
  });

  test('a stimd that goes away while the dev server becomes ready fails start with the rerun error', async () => {
    const { server, port } = await metroListener();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const exec = metroExecutor();
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      if ([file, ...args].join(' ') === `lsof -nP -iTCP:${port} -sTCP:LISTEN -t`)
        return exec.listening ? String(process.pid) : '';
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, { metroPort: port });

    const result = await runAction({ json: true, wait: '10' }, () =>
      registerPosixStart({
        ensureMetro: async () => {
          const ready = createServer((_req, res) => res.end('packager-status:running'));
          openServers.push(ready);
          await new Promise<void>((resolve) => ready.listen(port, '127.0.0.1', resolve));
          exec.listening = true;
          await new Promise((done) => setTimeout(done, 500));
          return {
            op: 'error',
            code: 'STIM_DAEMON_UNAVAILABLE',
            message: "This Stim home's stimd stopped while this command was running.",
            remedy: 'Run the command again; `stim status` shows whether a stimd runs.',
          };
        },
      }),
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs.at(-1) ?? '')).toMatchObject({
      code: 'STIM_DAEMON_UNAVAILABLE',
      remedy: expect.stringContaining('Run the command again'),
    });
  });

  test('start --remote waits for the Expo tunnel URL after Metro becomes healthy', async () => {
    const { result, exec, port, completedAt, tunnelWrittenAt } = await runSpawnedExpoStart({
      options: { json: true, wait: '10', remote: true },
      tunnelDelayMs: 1000,
      settings: { metro: { tunnel: 'expo' } },
    });

    expect(result.exitCode).toBe(null);
    expect(exec.calls.spawn[0]?.args).toEqual(['metro.ensure', '--root', root, '--port', String(port), '--tunnel']);
    expect(tunnelWrittenAt).not.toBe(null);
    expect(completedAt >= (tunnelWrittenAt as number)).toBe(true);
  });

  test('start --remote refuses when the tunnel URL and supervisor exit arrive together', async () => {
    const { result } = await runSpawnedExpoStart({
      options: { json: true, wait: '10', remote: true },
      tunnelDelayMs: 1000,
      exitAfterTunnel: true,
      settings: { metro: { tunnel: 'expo' } },
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '').code).toBe('STIM_SUPERVISOR_EXITED');
  });

  test('plain start passes neither --tunnel nor a configured public URL to an Expo supervisor in auto mode', async () => {
    const { exec, port } = await runSpawnedExpoStart({
      options: { json: true, wait: '10' },
      settings: { metro: { publicUrl: 'https://operator.example.test' } },
    });
    const spawned = exec.calls.spawn[0];
    assert(spawned);
    expect(spawned.args).toEqual(['metro.ensure', '--root', root, '--port', String(port)]);
  });

  test.each([
    ['an invalid tunnel mode', { metro: { tunnel: 'ngork' } }],
    ['a misplaced ngrok URL', { metro: { tunnel: 'auto', ngrokUrl: 'https://stable.ngrok.app' } }],
    ['a non-HTTPS ngrok URL', { metro: { tunnel: 'ngrok', ngrokUrl: 'http://stable.ngrok.app' } }],
    ['a malformed ngrok URL', { metro: { tunnel: 'ngrok', ngrokUrl: 'not a URL' } }],
  ])('start --remote refuses %s before provider startup', async (_label, settings) => {
    const port = 8179;
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, { metroPort: port, settings });
    let providerStarted = false;

    const result = await runAction({ json: true, remote: true }, () =>
      registerPosixStart({
        ensureTunnel: async () => {
          providerStarted = true;
          return null;
        },
      }),
    );

    expect(providerStarted).toBe(false);
    expect(exec.calls.spawn).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '').code).toBe('STIM_BAD_ARG');
  });

  test.each([
    ['--reset-cache', { json: true, resetCache: true }, 'linux', /--reset-cache cannot reach/],
    ['Windows', { json: true }, 'win32', /not supported on Windows/],
  ] as const)('metro.command refuses %s before anything starts', async (_label, opts, platform, message) => {
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, {
      metroPort: 8180,
      settings: {
        metro: { command: ['node', 'cli.js', 'start', '--port', '{port}'] },
      },
    });

    const result = await runAction({ ...opts }, () => startOp({ platform }));

    expect(result.exitCode).toBe(1);
    const refusal = JSON.parse(result.logs[0] ?? '');
    expect(refusal.code).toBe('STIM_BAD_ARG');
    expect(refusal.message).toMatch(message);
    expect(exec.calls.spawn).toEqual([]);
  });

  test('start --remote reports worktree removal before project registration', async () => {
    setExecutor(metroExecutor({ listeners: {} }));
    let providerChecked = false;
    const result = await runAction({ json: true, remote: true }, () =>
      registerPosixStart({
        ensureTunnel: async () => {
          providerChecked = true;
          return null;
        },
        withWorktreeLock: async () => {
          throw Object.assign(new Error('held for worktree removal'), {
            code: 'STIM_LOCK_REFUSED',
          });
        },
      }),
    );

    const error = JSON.parse(result.logs[0] ?? '');
    expect(result.exitCode).toBe(1);
    expect(error.code).toBe('STIM_WORKTREE_REMOVAL_IN_PROGRESS');
    expect(error.remedy).toMatch(/retry.*worktree remove.*finishes/i);
    expect(providerChecked).toBe(false);
    expect(getProject(root)).toBeNull();
  });

  test('SIGTERM during the managed remote worktree lock wait reports cancellation', async () => {
    setExecutor(metroExecutor({ listeners: {} }));
    upsertProject(root, { settings: { metro: { tunnel: 'ngrok' } } });

    const result = await runAction({ json: true, remote: true }, () =>
      registerPosixStart({
        withWorktreeLock: async (_root, _fn, options) => {
          const signal = options?.signal;
          assert(signal);
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            });
            process.emit('SIGTERM');
          });
        },
      }),
    );

    expect(result.exitCode).toBe(143);
    expect(result.immediateExits).toEqual([]);
    expect(result.logs).toHaveLength(1);
    expect(JSON.parse(result.logs[0] ?? '')).toEqual({
      code: 'STIM_CANCELLED',
      message: 'The Metro startup was cancelled.',
      remedy: null,
    });
  });

  test.each(['ios', 'android'])('%s.remote gives plain start remote intent', async (platform) => {
    const { exec, port } = await runSpawnedExpoStart({
      options: { json: true, wait: '10' },
      settings: {
        [platform]: { remote: 'proxy' },
        metro: { tunnel: 'expo' },
      },
      tunnelDelayMs: 0,
    });
    expect(exec.calls.spawn[0]?.args).toEqual(['metro.ensure', '--root', root, '--port', String(port), '--tunnel']);
  });

  test('plain start does not start an explicitly configured managed provider', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      writeWorkspaceState(root, {
        supervisor: {
          pid: process.pid,
          processToken: captureProcessToken(process.pid),
          port,
          mode: 'bare-inproc',
          startedAt: 'T',
        },
      });
      exec.listening = true;
      return { pid: process.pid, unref() {}, on() {} };
    };
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      if (new RegExp(`lsof -nP -iTCP:${port}`).test([file, ...args].join(' ')))
        return exec.listening ? String(DEAD_LISTENER_PID) : '';
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'ngrok' }, idle: { minutes: 0 } },
    });

    try {
      await runAction({ json: true, wait: '10' }, () =>
        registerPosixStart({
          ensureTunnel: async () => {
            throw new Error('plain start must not start a tunnel');
          },
        }),
      );
    } finally {
      server.close();
    }

    const spawned = exec.calls.spawn[0];
    assert(spawned);
    expect(spawned.args).toEqual(['metro.ensure', '--root', root, '--port', String(port)]);
  });

  test.each(['ngrok', 'tailscale'] as const)(
    'start --remote records %s before starting the bare dev server',
    async (provider) => {
      const { port, exec } = await managedStartExecutor();
      const url = provider === 'tailscale' ? `https://host.tail123.ts.net:${port}` : 'https://stable.ngrok.app';
      const order: string[] = [];
      const spawn = exec.spawn;
      exec.spawn = (cmd, args, opts) => {
        order.push('server');
        expect(readMetroTunnel(root)).toMatchObject({
          kind: 'managed',
          provider,
          url,
          port,
        });
        expect(args.slice(-2)).toEqual(['--public-origin', url]);
        return spawn(cmd, args, opts);
      };
      upsertProject(root, {
        metroPort: port,
        settings: {
          metro: {
            tunnel: provider,
            ...(provider === 'ngrok' ? { ngrokUrl: url } : {}),
          },
        },
      });

      const result = await runAction({ json: true, wait: '10', remote: true }, () =>
        registerPosixStart({
          ensureTunnel: async (params) => {
            order.push('tunnel');
            expect(params).toMatchObject({
              mode: provider,
              port,
              ngrokUrl: provider === 'ngrok' ? url : null,
            });
            return stimdTunnel(provider, url)(params);
          },
          isTunnelAlive: () => true,
        }),
      );

      expect(result.exitCode).toBe(null);
      expect(order).toEqual(['tunnel', 'server']);
      expect(result.errs.some((line) => line.includes(`tailnet-only Metro: ${url}`))).toBe(provider === 'tailscale');
    },
    30_000,
  );

  test('start --wait bounds the real metro-start lock wait and preserves its path', async () => {
    setExecutor(metroExecutor({ listeners: {} }));
    const lockRoot = dirname(workspaceLogsDir(root));
    const lockPath = workspaceProcessLockPath(lockRoot, 'metro-start', true);
    let tunnelWaitMs: number | undefined;
    await withWorkspaceProcessLock(
      lockRoot,
      'metro-start',
      async () => {
        const result = await runAction({ json: true, wait: '1' }, () =>
          registerPosixStart({
            withTunnelLock: (workspace, fn, options) => {
              tunnelWaitMs = options?.waitMs;
              return withManagedTunnelLock(workspace, fn, options);
            },
          }),
        );
        expect(result.exitCode).toBe(1);
        const refusal = JSON.parse(result.logs[0] ?? '');
        expect(refusal.code).toBe('STIM_LOCK_TIMEOUT');
        expect(refusal.message).toContain(lockPath);
        expect(refusal.message).toContain('waited 1s');
        expect(tunnelWaitMs).toBe(1000);
      },
      { external: true },
    );
  });

  test('concurrent managed starts hand off one supervisor spawn inside the tunnel lock', async () => {
    const { port, exec } = await managedStartExecutor();
    const { contended, withWorktreeLock } = contendedRemoteStart();
    const result = await runConcurrentActions({ json: true, wait: '10', remote: true }, () =>
      registerPosixStart({
        withWorktreeLock,
        ensureTunnel: async (params) => {
          await contended;
          return stimdTunnel('ngrok', 'https://one.ngrok.app')(params);
        },
        isTunnelAlive: () => true,
        withTunnelLock: (workspaceRoot, fn) =>
          withManagedTunnelLock(workspaceRoot, async (claim) => {
            const acquisition = await fn(claim);
            expect(readWorkspaceState(root)?.supervisor).toMatchObject({
              pid: process.pid,
              port,
            });
            expect(exec.calls.spawn).toHaveLength(1);
            return acquisition;
          }),
      }),
    );

    expect(result.exits).toEqual([]);
    expect(result.logs).toHaveLength(2);
    expect(exec.calls.spawn).toHaveLength(1);
  }, 30_000);

  test('a tunnel that resists cleanup during an existing-server race keeps its record', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    let listening = false;
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      if (new RegExp(`lsof -nP -iTCP:${port}`).test([file, ...args].join(' ')))
        return listening ? String(DEAD_LISTENER_PID) : '';
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'ngrok' } },
    });

    const result = await runAction({ json: true, wait: '1', remote: true }, () =>
      registerPosixStart({
        ensureTunnel: async (params) => {
          listening = true;
          return stimdTunnel('ngrok', 'https://still-running.ngrok.app')(params);
        },
        stopTunnel: async () => ({ status: 'failed', reason: 'pid 4242 ignored SIGKILL' }),
        isTunnelAlive: () => true,
      }),
    ).finally(() => server?.close());

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '').remedy).toMatch(/cleanup failed.*pid 4242/i);
    expect(exec.calls.spawn).toEqual([]);
  });

  test('a failed managed tunnel acquisition releases the concurrency lock', async () => {
    await managedStartExecutor();
    const { contended, withWorktreeLock } = contendedRemoteStart();
    let attempts = 0;
    let active = 0;
    let maxActive = 0;

    const result = await runConcurrentActions({ json: true, wait: '10', remote: true }, () =>
      registerPosixStart({
        withWorktreeLock,
        ensureTunnel: async (params) => {
          const attempt = ++attempts;
          active += 1;
          maxActive = Math.max(maxActive, active);
          await contended;
          active -= 1;
          return attempt === 1
            ? {
                op: 'error',
                code: 'STIM_REMOTE_METRO_UNREACHABLE',
                message: `Could not start a managed Metro tunnel for port ${params.port}.`,
                remedy: 'ngrok: authentication failed',
              }
            : stimdTunnel('ngrok', 'https://retry.ngrok.app', 4243)(params);
        },
        isTunnelAlive: () => true,
      }),
    );

    expect(result.exits).toEqual([1]);
    expect(result.logs).toHaveLength(2);
    expect(attempts).toBe(2);
    expect(maxActive).toBe(1);
    expect(readMetroTunnel(root)).toMatchObject({
      pid: 4243,
      url: 'https://retry.ngrok.app',
    });
  }, 30_000);

  test('a managed provider that exits before Metro readiness fails and clears its record', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      writeWorkspaceState(root, {
        supervisor: {
          pid: process.pid,
          processToken: captureProcessToken(process.pid),
          port,
          mode: 'bare-inproc',
          startedAt: 'T',
        },
      });
      exec.listening = true;
      return { pid: process.pid, unref() {}, on() {} };
    };
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      if (new RegExp(`lsof -nP -iTCP:${port}`).test([file, ...args].join(' ')))
        return exec.listening ? String(DEAD_LISTENER_PID) : '';
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'ngrok' } },
    });
    const stopped: TunnelRecord[] = [];
    let livenessChecks = 0;

    let result;
    try {
      result = await runAction({ json: true, wait: '10', remote: true }, () =>
        registerPosixStart({
          ensureTunnel: stimdTunnel('ngrok', 'https://gone.ngrok.app'),
          isTunnelAlive: () => ++livenessChecks === 1,
          stopTunnel: async (_root, record) => {
            stopped.push(record);
            return { status: 'missing' };
          },
        }),
      );
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '')).toMatchObject({
      code: 'STIM_REMOTE_METRO_UNREACHABLE',
      remedy: expect.stringContaining(
        'set metro.tunnel to another provider, or set metro.publicUrl to an existing endpoint.',
      ),
    });
    expect(stopped).toEqual([expect.objectContaining({ pid: 4242 })]);
  });

  test('a failed readiness cleanup keeps the managed tunnel record for stop to retry', async () => {
    const port = 8191;
    const exec = metroExecutor({ listeners: {} });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      return { pid: process.pid, unref() {}, on() {} };
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'ngrok' } },
    });
    let livenessChecks = 0;

    const result = await runAction({ json: true, wait: '1', remote: true }, () =>
      registerPosixStart({
        ensureTunnel: stimdTunnel('ngrok', 'https://cleanup-failed.ngrok.app'),
        isTunnelAlive: () => ++livenessChecks === 1,
        stopTunnel: async () => ({
          status: 'failed',
          reason: 'pid 4242 ignored SIGTERM',
        }),
      }),
    );

    const error = JSON.parse(result.logs[0] ?? '');
    expect(result.exitCode).toBe(1);
    expect(error.code).toBe('STIM_REMOTE_METRO_UNREACHABLE');
    expect(error.remedy).toMatch(/cleanup.*failed.*stim stop/i);
  });

  test('a reused managed provider that dies before Metro readiness fails without being signalled', async () => {
    const port = 8187;
    const exec = metroExecutor({ listeners: {} });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      writeWorkspaceState(root, {
        supervisor: {
          pid: process.pid,
          processToken: captureProcessToken(process.pid),
          port,
          mode: 'bare-inproc',
          startedAt: 'T',
        },
      });
      return { pid: process.pid, unref() {}, on() {} };
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'ngrok' } },
    });
    writeWorkspaceState(root, {
      metroTunnel: {
        kind: 'managed',
        provider: 'ngrok',
        pid: 4242,
        url: 'https://reused.ngrok.app',
        port,
        startedAt: 'old',
        processToken: 'linux:100',
      },
    });
    let livenessChecks = 0;

    const result = await runAction({ json: true, wait: '1', remote: true }, () =>
      registerPosixStart({
        ensureTunnel: stimdTunnel('ngrok', 'https://reused.ngrok.app', 4242, true),
        isTunnelAlive: () => ++livenessChecks <= 3,
        stopTunnel: async () => {
          throw new Error('a reused dead tunnel must not be signalled');
        },
      }),
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '')).toMatchObject({
      code: 'STIM_REMOTE_METRO_UNREACHABLE',
      remedy: expect.stringContaining(
        'set metro.tunnel to another provider, or set metro.publicUrl to an existing endpoint.',
      ),
    });
  });

  test('a dev server that never answers exits 1 with the output tail and its path', async () => {
    const port = 8155;
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(
      metroOutputFile(root),
      [
        'noise 1',
        'noise 2',
        'noise 3',
        'noise 4',
        'noise 5',
        'noise 6',
        'Stim supervisor: failed to start the bare-inproc dev server: STIM_BARE_DEPS: metro is not resolvable',
      ].join('\n'),
    );

    const result = await runAction({ json: true, wait: '1' });

    expect(result.exitCode).toBe(1);
    expect(result.logs.length).toBe(1);
    expect(JSON.parse(result.logs[0] ?? '')).toEqual({
      code: 'STIM_METRO_TIMEOUT',
      message: 'The dev server did not answer on port 8155 within 1s.',
      remedy:
        'Stim stops a dev server that has not answered when this command ends. Read `stim logs --errors`, then retry with a longer --wait.',
    });
    const stderr = result.errs.join('\n');
    expect(stderr).toMatch(/did not answer on port 8155 within 1s/);
    expect(stderr).toMatch(/STIM_BARE_DEPS/);
    expect(stderr).toMatch(new RegExp(metroOutputFile(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    expect(!stderr.includes('noise 1')).toBeTruthy();
    expect(stderr.includes('noise 4')).toBeTruthy();
  });

  test('a dev server that exits during startup ends the wait immediately and a retry drops --reset-cache', async () => {
    const port = 8156;
    const exec = metroExecutor({ listeners: {} });
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      const child: ChildStub = {
        pid: process.pid,
        unref() {},
        on(event, cb) {
          handlers[event] = cb;
        },
      };
      setTimeout(() => handlers.exit?.(1, null), 5);
      return child;
    };
    setExecutor(exec);
    upsertProject(root, { metroPort: port });

    const started = Date.now();
    const result = await runAction({ json: true, wait: '30', resetCache: true });
    const elapsed = Date.now() - started;

    expect(result.exitCode).toBe(1);
    expect(elapsed < 5000).toBeTruthy();
    expect(result.errs.join('\n')).toMatch(/dev server exited before it came up on port 8156/);
    const lastLog = result.logs.at(-1);
    assert(lastLog);
    const facts = JSON.parse(lastLog);
    expect(facts.code).toBe('STIM_SUPERVISOR_EXITED');
    expect(facts.remedy).toMatch(/start` again/);
    const supervisorArgs = exec.calls.spawn[0]?.args as string[];
    expect(supervisorArgs.includes('--reset-cache')).toBe(true);
    const retry = await runAction({ json: true, wait: '30' });
    expect(retry.exitCode).toBe(1);
    const retryArgs = exec.calls.spawn[1]?.args as string[];
    expect(retryArgs.includes('--reset-cache')).toBe(false);
  });

  describe('another process takes the reserved port while the dev server starts', () => {
    const takenPort = 8156;

    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const bindError = (port: number) => `metro: Error: listen EADDRINUSE: address already in use :::${port}\n`;

    function racingExecutor(exitLog: (port: number) => string, losingSpawns = 1) {
      const exec = metroExecutor({ listeners: {} });
      const listening = new Set<number>();
      const base = exec.runFileQuiet.bind(exec);
      exec.runFileQuiet = (file, args = []) => {
        const listener = /lsof -nP -iTCP:(\d+)/.exec([file, ...args].join(' '));
        if (listener && listening.has(Number(listener[1]))) return String(process.pid);
        return base(file, args);
      };
      exec.spawn = (cmd, args, opts) => {
        exec.calls.spawn.push({ cmd, args, opts });
        const port = Number(args[args.indexOf('--port') + 1]);
        const handlers: Record<string, (...a: unknown[]) => void> = {};
        if (exec.calls.spawn.length <= losingSpawns) {
          const rival = createServer((_req, res) => res.end('another home'));
          openServers.push(rival);
          rival.listen(port, '127.0.0.1');
          mkdirSync(workspaceLogsDir(root), { recursive: true });
          writeFileSync(metroOutputFile(root), exitLog(port));
          setTimeout(() => handlers.exit?.(1, null), 5);
        } else {
          const metro = createServer((_req, res) => res.end('packager-status:running'));
          openServers.push(metro);
          metro.listen(port, '127.0.0.1');
          listening.add(port);
          writeWorkspaceState(root, {
            supervisor: {
              pid: process.pid,
              processToken: captureProcessToken(process.pid),
              port,
              mode: 'bare-inproc',
              startedAt: 'T',
            },
          });
        }
        return {
          pid: process.pid,
          unref() {},
          on(event, cb) {
            handlers[event] = cb;
          },
        };
      };
      return exec;
    }

    test('start moves to a free port and starts again', async () => {
      const exec = racingExecutor(bindError);
      setExecutor(exec);
      upsertProject(root, { metroPort: takenPort });

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(null);
      const facts = JSON.parse(result.logs.at(-1) ?? '');
      expect(facts.port).not.toBe(takenPort);
      expect(facts.alreadyRunning).toBe(false);
      expect(getProject(root)?.metroPort).toBe(facts.port);
      expect(exec.calls.spawn).toHaveLength(2);
      expect(exec.calls.spawn[1]?.args).toContain(String(facts.port));
      expect(result.errs.join('\n')).toContain(`Port ${takenPort} was taken by another process`);
    });

    test('start gives up after three lost ports and names the race', async () => {
      const exec = racingExecutor(bindError, Infinity);
      setExecutor(exec);
      upsertProject(root, { metroPort: takenPort });

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(1);
      const failure = JSON.parse(result.logs.at(-1) ?? '');
      expect(failure.code).toBe('STIM_SUPERVISOR_EXITED');
      expect(failure.remedy).toContain('3 times in a row');
      expect(exec.calls.spawn).toHaveLength(3);
    });

    test('a pinned metro.port stays put and the failure is reported', async () => {
      vi.stubEnv('STIM_METRO_PORT', String(takenPort));
      const exec = racingExecutor(bindError);
      setExecutor(exec);

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.logs.at(-1) ?? '').code).toBe('STIM_SUPERVISOR_EXITED');
      expect(exec.calls.spawn).toHaveLength(1);
      expect(getProject(root)?.metroPort).toBe(takenPort);
    });

    test('a bind error past 2000 characters in a stdout record still moves to a free port', async () => {
      const exec = racingExecutor((port) => {
        mkdirSync(workspaceLogsDir(root), { recursive: true });
        const msg = `${'m'.repeat(OUTPUT_LINE_MAX_CHARS + 500)} listen EADDRINUSE: address already in use :::${port}`;
        writeFileSync(
          join(workspaceLogsDir(root), 'metro.ndjson'),
          `${JSON.stringify({ ts: Date.now(), level: 'error', src: 'metro', msg })}\n`,
        );
        return 'Stim supervisor: dev server exited\n';
      });
      setExecutor(exec);
      upsertProject(root, { metroPort: takenPort });

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(null);
      const facts = JSON.parse(result.logs.at(-1) ?? '');
      expect(facts.port).not.toBe(takenPort);
      expect(exec.calls.spawn).toHaveLength(2);
    });

    test('a bind error in a non-metro log record does not retry or change the reserved port', async () => {
      const exec = racingExecutor((port) => {
        mkdirSync(workspaceLogsDir(root), { recursive: true });
        const msg = `${'w'.repeat(OUTPUT_LINE_MAX_CHARS + 500)} listen EADDRINUSE: address already in use :::${port}`;
        writeFileSync(
          join(workspaceLogsDir(root), 'web.ndjson'),
          `${JSON.stringify({ ts: Date.now(), level: 'error', src: 'web', msg })}\n`,
        );
        return 'Stim supervisor: dev server exited\n';
      });
      setExecutor(exec);
      upsertProject(root, { metroPort: takenPort });

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.logs.at(-1) ?? '').code).toBe('STIM_SUPERVISOR_EXITED');
      expect(exec.calls.spawn).toHaveLength(1);
      expect(getProject(root)?.metroPort).toBe(takenPort);
    });

    test('a stale bind error in metro logs from before start does not retry', async () => {
      mkdirSync(workspaceLogsDir(root), { recursive: true });
      const msg = `${'m'.repeat(OUTPUT_LINE_MAX_CHARS + 500)} listen EADDRINUSE: address already in use :::${takenPort}`;
      writeFileSync(
        join(workspaceLogsDir(root), 'metro.ndjson'),
        `${JSON.stringify({ ts: Date.now() - 60_000, level: 'error', src: 'metro', msg })}\n`,
      );
      const exec = racingExecutor(() => 'Stim supervisor: dev server exited\n');
      setExecutor(exec);
      upsertProject(root, { metroPort: takenPort });

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.logs.at(-1) ?? '').code).toBe('STIM_SUPERVISOR_EXITED');
      expect(exec.calls.spawn).toHaveLength(1);
      expect(getProject(root)?.metroPort).toBe(takenPort);
    });

    test('a supervisor that exits for another reason is not retried', async () => {
      const exec = racingExecutor(
        () => 'Stim supervisor: failed to start the bare-inproc dev server: STIM_BARE_DEPS\n',
      );
      setExecutor(exec);
      upsertProject(root, { metroPort: takenPort });

      const result = await runAction({ json: true, wait: '30' });

      expect(result.exitCode).toBe(1);
      expect(exec.calls.spawn).toHaveLength(1);
    });
  });
});

describe('the error contract', () => {
  test('a refusal before anything runs still puts one JSON line on stdout', async () => {
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    const result = await runAction({ json: true, wait: 'soon' });
    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn).toEqual([]);
    expect(result.logs.length).toBe(1);
    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts.code).toBe('STIM_BAD_ARG');
    expect(facts.message).toMatch(/Invalid --wait/);
    expect(facts.remedy).toBeTruthy();
  });

  test('a directory that depends on neither react-native nor expo is refused before the registry is touched', async () => {
    setExecutor(metroExecutor({ listeners: {} }));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'monorepo', devDependencies: { vitest: '5' } }));
    const result = await runAction({ json: true });
    expect(result.exitCode).toBe(1);
    expect(result.logs.length).toBe(1);
    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts.code).toBe('STIM_NO_PROJECT');
    expect(facts.message).toContain(join(root, 'package.json'));
    expect(facts.message).toMatch(/neither react-native nor expo/);
    expect(facts.remedy).toBeTruthy();
    expect(getProject(root)).toBeNull();
    expect(existsSync(workspaceMetadataFile(root))).toBe(false);
  });

  test('a package.json that does not parse is refused as unreadable, not as a missing app dependency', async () => {
    setExecutor(metroExecutor({ listeners: {} }));
    writeFileSync(join(root, 'package.json'), '{ "name": "app", "dependencies": { "react-native": "0.81.0"');
    const result = await runAction({ json: true });
    expect(result.exitCode).toBe(1);
    expect(result.logs.length).toBe(1);
    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts.code).toBe('STIM_NO_PROJECT');
    expect(facts.message).toContain(join(root, 'package.json'));
    expect(facts.message).toMatch(/is not valid JSON/);
    expect(facts.message).not.toMatch(/neither react-native nor expo/);
    expect(facts.remedy).toMatch(/Fix the JSON/);
    expect(getProject(root)).toBeNull();
    expect(existsSync(workspaceMetadataFile(root))).toBe(false);
  });

  test('without --json a failure keeps stdout free of JSON and names the code', async () => {
    setExecutor(metroExecutor({ listeners: {} }));
    const result = await runAction({ wait: 'soon' });
    expect(result.exitCode).toBe(1);
    for (const line of result.logs) expect(() => JSON.parse(line)).toThrow(SyntaxError);
    expect(result.errs.join('\n')).toMatch(/STIM_BAD_ARG/);
  });
});

describe('global workspace storage', { timeout: 30_000 }, () => {
  test('creates ownership metadata under STIM_HOME and never touches .gitignore', async () => {
    const { server, port } = await metroListener();
    setExecutor(metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } }));
    upsertProject(root, { metroPort: port });
    try {
      const result = await runAction({ json: true, wait: '5' });
      expect(result.exitCode).toBe(null);
      expect(existsSync(join(root, '.gitignore'))).toBe(false);
      expect(JSON.parse(readFileSync(workspaceMetadataFile(root), 'utf-8')).projectRoot).toBe(root);
      expect(result.logs.length).toBe(1);
      expect(JSON.parse(result.logs[0] ?? '').port).toBeTruthy();
    } finally {
      server.close();
    }
  });
});

describe('action: the reserved port', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test.each(['live', 'unverified'])(
    'a changed pin preserves the old reservation for a %s supervisor',
    async (status) => {
      const port = 8158;
      vi.stubEnv('STIM_METRO_PORT', '25062');
      const exec = metroExecutor();
      setExecutor(exec);
      upsertProject(root, { metroPort: port });
      writeWorkspaceState(root, {
        supervisor: {
          pid: process.pid,
          ...(status === 'live' ? { processToken: captureProcessToken(process.pid) } : {}),
          port,
          mode: 'bare-inproc',
          startedAt: 'T',
        },
      });

      const result = await runAction({ json: true });

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.logs[0]!)).toMatchObject({
        code: 'STIM_BAD_ARG',
        remedy: expect.stringContaining(status === 'live' ? 'stim stop' : 'tool that started it'),
      });
      expect(getProject(root)?.metroPort).toBe(port);
      expect(exec.calls.spawn).toEqual([]);
    },
  );

  test('a first-use pin held by a foreign listener refuses before reserving or spawning', async () => {
    const port = 25063;
    vi.spyOn(portProbes, 'devServerAnswers').mockResolvedValue(true);
    vi.stubEnv('STIM_METRO_PORT', String(port));
    const exec = metroExecutor({
      listeners: { [port]: DEAD_LISTENER_PID },
      cwd: '/somewhere/else',
    });
    setExecutor(exec);

    const result = await runAction({ json: true });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0]!)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('held by something else'),
    });
    expect(getProject(root)?.metroPort).toBe(null);
    expect(exec.calls.spawn).toEqual([]);
  });

  test('an unpinned first use refuses with the inspection code when no listener check can answer', async () => {
    vi.spyOn(listeningPorts, 'readListeningPorts').mockRejectedValue(new Error('netstat printed no TCP listen table.'));
    vi.spyOn(listeningPorts, 'readLsofListeningPorts').mockResolvedValue(null);
    vi.spyOn(listeningPorts, 'probeLoopback').mockResolvedValue('unknown');
    const exec = metroExecutor();
    setExecutor(exec);

    const result = await runAction({ json: true });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0]!)).toMatchObject({
      code: 'STIM_PORT_INSPECTION_FAILED',
      message: expect.stringContaining('netstat printed no TCP listen table.'),
    });
    expect(getProject(root)?.metroPort ?? null).toBe(null);
    expect(exec.calls.spawn).toEqual([]);
  });

  test('a Metro started outside Stim on the old port does not block moving the pin', async () => {
    const port = 25063;
    vi.spyOn(portProbes, 'devServerAnswers').mockResolvedValue(true);
    vi.stubEnv('STIM_METRO_PORT', '25062');
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });

    await runAction({ json: true, wait: '1' });

    expect(getProject(root)?.metroPort).toBe(25062);
    expect(exec.calls.spawn[0]?.args[4]).toBe('25062');
  });

  test('--reset-cache with a pin held by a foreign listener refuses before stopping anything', async () => {
    const port = 25063;
    vi.spyOn(portProbes, 'devServerAnswers').mockResolvedValue(true);
    vi.stubEnv('STIM_METRO_PORT', String(port));
    const exec = metroExecutor({
      listeners: { [port]: DEAD_LISTENER_PID },
      cwd: '/somewhere/else',
    });
    setExecutor(exec);

    const result = await runAction({ json: true, resetCache: true });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.logs[0]!)).toMatchObject({ code: 'STIM_BAD_ARG' });
    expect(result.errs.join('\n')).not.toContain('clearing');
    expect(exec.calls.spawn).toEqual([]);
    expect(getProject(root)?.metroPort).toBe(null);
  });

  test('a free first-use pin reserves and spawns on the pinned port', async () => {
    vi.stubEnv('STIM_METRO_PORT', '25062');
    const exec = metroExecutor();
    setExecutor(exec);

    await runAction({ json: true, wait: '1' });

    expect(getProject(root)?.metroPort).toBe(25062);
    expect(exec.calls.spawn[0]?.args[4]).toBe('25062');
  });

  test("a first-use pin held by this project's Metro is reserved and attached to", async () => {
    const port = 25063;
    vi.spyOn(portProbes, 'devServerAnswers').mockResolvedValue(true);
    vi.stubEnv('STIM_METRO_PORT', String(port));
    const exec = metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } });
    setExecutor(exec);

    const result = await runAction({ json: true });

    expect(result.exitCode).toBe(null);
    expect(JSON.parse(result.logs[0]!)).toMatchObject({
      port,
      alreadyRunning: true,
    });
    expect(getProject(root)?.metroPort).toBe(port);
    expect(exec.calls.spawn).toEqual([]);
  });

  test('a FOREIGN holder of the reserved port moves the reservation instead of counting as healthy', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({
      listeners: { [port]: DEAD_LISTENER_PID },
      cwd: '/somewhere/else',
    });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      return { pid: 1, unref() {}, on() {} };
    };
    setExecutor(exec);
    upsertProject(root, { metroPort: port });

    let result;
    try {
      result = await runAction({ json: true, wait: '1' });
    } finally {
      server.close();
    }

    const project = getProject(root);
    assert(project);
    const reserved = project.metroPort;
    expect(reserved).not.toBe(port);
    expect(result.errs.join('\n')).toMatch(/is held by something else/);
    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn[0]?.args[4]).toBe(String(reserved));
  });

  test('a project with no reservation gets one', async () => {
    const exec = metroExecutor({ listeners: {} });
    exec.spawn = (cmd, args, opts) => {
      exec.calls.spawn.push({ cmd, args, opts });
      return { pid: 1, unref() {}, on() {} };
    };
    setExecutor(exec);

    const result = await runAction({ json: true, wait: '1' });

    const project = getProject(root);
    assert(project);
    const reserved = project.metroPort;
    expect(typeof reserved).toBe('number');
    expect(exec.calls.spawn[0]?.args[4]).toBe(String(reserved));
    expect(result.exitCode).toBe(1);
  });

  test('an invalid --wait fails before anything is spawned', async () => {
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    const result = await runAction({ json: true, wait: 'soon' });
    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn).toEqual([]);
    expect(result.errs.join('\n')).toMatch(/Invalid --wait/);
  });
});

describe('action: an existing supervisor that is not answering', { timeout: 30_000 }, () => {
  test('waits on the one that exists rather than spawning a second', async () => {
    const port = 8158;
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'bare-inproc',
        startedAt: 'T',
      },
    });
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(metroOutputFile(root), 'still starting\n');

    const result = await runAction({ json: true, wait: '1' });

    expect(exec.calls.spawn).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.errs.join('\n')).toMatch(/did not serve port 8158/);
    expect(result.errs.join('\n')).toMatch(/stim stop/);
  });

  test('keeps the reserved port while its own supervisor holds it without answering /status', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(503);
      res.end('starting');
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address === 'object');
    const port = address.port;
    const exec = metroExecutor({ listeners: { [port]: process.pid } });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });

    const result = await runAction({ json: true, wait: '1' });

    expect(getProject(root)?.metroPort).toBe(port);
    expect(exec.calls.spawn).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.errs.join('\n')).toMatch(new RegExp(`Supervisor pid ${process.pid} did not serve port ${port}`));
    expect(
      resolveSupervisorTarget({
        state: readWorkspaceState(root)?.supervisor,
        record: getProject(root)?.supervisor,
        reservedPort: getProject(root)?.metroPort,
      }).status,
    ).toBe('ours');
  });

  test('fails promptly instead of waiting the full timeout when the supervisor exits', async () => {
    const port = 8159;
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 250)'], {
      stdio: 'ignore',
    });
    assert(child.pid);
    await once(child, 'spawn');
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: child.pid,
        processToken: captureProcessToken(child.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });
    const started = Date.now();
    const result = await runAction({ json: true, wait: '20' });
    const elapsedMs = Date.now() - started;

    expect(result.exitCode).toBe(1);
    expect(elapsedMs).toBeLessThan(8_000);
    expect(result.errs.join('\n')).toMatch(
      new RegExp(`Supervisor pid ${child.pid} exited before serving port ${port}`),
    );
  });

  test('registers with stimd before waitForMetro resolves and aborts on supervisor exit', async () => {
    const port = 8160;
    const child = spawnChild(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 300)'], {
      stdio: 'ignore',
    });
    assert(child.pid);
    await once(child, 'spawn');
    const exec = metroExecutor({ listeners: {} });
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: child.pid,
        processToken: captureProcessToken(child.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });
    let ensureCalled = false;
    let abortedBeforeExit = false;
    const result = await runAction({ json: true, wait: '10' }, () =>
      registerPosixStart({
        ensureMetro: (_params, _timeoutMs, _operation, signal) => {
          ensureCalled = true;
          return new Promise((resolve) => {
            signal?.addEventListener(
              'abort',
              () => {
                abortedBeforeExit = true;
                resolve(null);
              },
              { once: true },
            );
          });
        },
      }),
    );

    expect(ensureCalled).toBe(true);
    expect(abortedBeforeExit).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.errs.join('\n')).toMatch(
      new RegExp(`Supervisor pid ${child.pid} exited before serving port ${port}`),
    );
  });

  test('concurrent CLI start attaches while locks are held and keeps the starting supervisor alive when caller A times out', async () => {
    const tempServer = createServer();
    await new Promise<void>((resolve) => tempServer.listen(0, '127.0.0.1', resolve));
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const port = address.port;
    await new Promise<void>((resolve) => tempServer.close(() => resolve()));
    const readyFile = join(root, 'ready.flag');
    writeFileSync(
      join(root, 'slow-start.cjs'),
      `const fs = require('node:fs');
const http = require('node:http');
const port = Number(process.argv[2]);
const readyFile = process.argv[3];
const server = http.createServer((_req, res) => res.end('packager-status:running'));
const timer = setInterval(() => {
  if (!fs.existsSync(readyFile)) return;
  clearInterval(timer);
  server.listen(port, '127.0.0.1');
}, 50);
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ metro: { command: ['node', 'slow-start.cjs', '{port}', readyFile] } }),
    );
    upsertProject(root, { metroPort: port });
    resetExecutor();
    const { context: settingsContext, settings } = await resolveProjectSettingsAsync(root);
    let markAttached!: () => void;
    const callerBAttached = new Promise<void>((resolve) => {
      markAttached = resolve;
    });
    let attachTimeoutMs: number | undefined;
    const realEnsure = (
      params: Parameters<NonNullable<StartOverrides['ensureMetro']>>[0],
      timeoutMs: number,
      _operation: Parameters<NonNullable<StartOverrides['ensureMetro']>>[2],
      signal?: AbortSignal,
    ): Promise<Record<string, unknown> | null> => {
      if (params.attachOnly) {
        attachTimeoutMs = timeoutMs;
        markAttached();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      return Promise.race([
        ensureMetro(params, () => {}, undefined, signal).finally(() => clearTimeout(timer)),
        timeout,
      ]);
    };
    const deps: Partial<Parameters<typeof startDevServer>[1]> = {
      ensureMetro: realEnsure,
      platform: process.platform === 'win32' ? 'linux' : process.platform,
    };
    openMetroChildren();
    try {
      const callerA = startDevServer(
        { root, settings, settingsContext, waitSeconds: 2, out: () => {}, note: () => {} },
        deps,
      );
      await vi.waitFor(() => expect(typeof readWorkspaceState(root)?.supervisor?.pid).toBe('number'), {
        timeout: 10_000,
      });
      const initialPid = readWorkspaceState(root)?.supervisor?.pid;
      const callerB = startDevServer(
        { root, settings, settingsContext, waitSeconds: 15, out: () => {}, note: () => {} },
        deps,
      );
      await callerBAttached;
      expect(attachTimeoutMs).toBeGreaterThanOrEqual(3 * 15 * 1000 + 10_000);

      const resultA = await callerA;
      expect(resultA).toMatchObject({ ok: false, error: { code: 'STIM_METRO_TIMEOUT' } });
      writeFileSync(readyFile, 'go');

      const resultB = await callerB;
      expect(resultB).toMatchObject({
        ok: true,
        facts: { port, supervisorPid: initialPid, alreadyRunning: true },
      });
    } finally {
      await closeMetroChildren();
    }
  }, 30_000);

  test('and reports success once that supervisor answers', async () => {
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      if (new RegExp(`lsof -nP -iTCP:${port}`).test([file, ...args].join(' '))) {
        return exec.listening ? String(DEAD_LISTENER_PID) : '';
      }
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'bare-inproc',
        startedAt: 'T',
      },
    });

    let result;
    try {
      const action = runAction({ json: true, wait: '10' }, registerPosixStart, (line) => {
        if (line.includes('waiting for it to answer')) markWaiting();
      });
      await waiting;
      exec.listening = true;
      result = await action;
    } finally {
      server.close();
    }

    expect(result.errs.join('\n')).toMatch(/already running for this workspace; waiting for it to answer/);
    expect(result.exitCode).toBe(null);
    const facts = JSON.parse(result.logs[0] ?? '');
    expect(facts.supervisorPid).toBe(process.pid);
    expect(facts.alreadyRunning).toBe(true);
    expect(exec.calls.spawn).toEqual([]);
  });

  test('a remote start refuses after the local Expo supervisor begins answering without a tunnel', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'ws',
        dependencies: { expo: '54.0.0' },
        scripts: { ios: 'expo run:ios' },
      }),
    );
    const { port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    let markMetroHealthy: () => void;
    const metroHealthy = new Promise<void>((resolve) => {
      markMetroHealthy = resolve;
    });
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      const cmd = [file, ...args].join(' ');
      if (new RegExp(`lsof -nP -iTCP:${port}`).test(cmd)) return exec.listening ? String(DEAD_LISTENER_PID) : '';
      if (new RegExp(`lsof -a -p ${DEAD_LISTENER_PID} -d cwd`).test(cmd)) markMetroHealthy();
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'expo' } },
    });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let result;
    try {
      const action = runAction({ json: true, remote: true, wait: '1' });
      await vi.advanceTimersByTimeAsync(0);
      exec.listening = true;
      await vi.advanceTimersByTimeAsync(500);
      await metroHealthy;
      await vi.runAllTimersAsync();
      result = await action;
    } finally {
      vi.useRealTimers();
    }

    expect(result.errs.join('\n')).toMatch(/already running for this workspace; waiting for it to answer/);
    expect(result.exitCode).toBe(1);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '').code).toBe('STIM_REMOTE_START_REQUIRED');
    expect(result.errs.join('\n')).toMatch(/stim stop.*stim start --remote/);
  });

  test('a concurrent remote start waits when Metro becomes healthy before the Expo tunnel', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'ws',
        dependencies: { expo: '54.0.0' },
        scripts: { ios: 'expo run:ios' },
      }),
    );
    const { server, port } = await metroListener();
    const exec = metroExecutor({ listeners: {} });
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    let markHealthy!: () => void;
    const healthy = new Promise<void>((resolve) => {
      markHealthy = resolve;
    });
    const base = exec.runFileQuiet.bind(exec);
    exec.runFileQuiet = (file, args = []) => {
      const cmd = [file, ...args].join(' ');
      if (new RegExp(`lsof -nP -iTCP:${port}`).test(cmd)) {
        return exec.listening ? String(DEAD_LISTENER_PID) : '';
      }
      if (cmd === `lsof -a -p ${DEAD_LISTENER_PID} -d cwd -Fn`) markHealthy();
      return base(file, args);
    };
    setExecutor(exec);
    upsertProject(root, {
      metroPort: port,
      settings: { metro: { tunnel: 'expo' } },
    });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });

    let markAbsentTunnelPoll!: () => void;
    const absentTunnelPoll = new Promise<void>((resolve) => {
      markAbsentTunnelPoll = resolve;
    });
    const readTunnel = supervisorState.readMetroTunnel;
    let observeTunnelPolls = false;
    const tunnelReads = vi.spyOn(supervisorState, 'readMetroTunnel').mockImplementation((workspaceRoot) => {
      const record = readTunnel(workspaceRoot);
      if (observeTunnelPolls && record === null) markAbsentTunnelPoll();
      return record;
    });
    let settled = false;
    let result;
    try {
      const action = runAction({ json: true, remote: true, wait: '10' }, registerPosixStart, (line) => {
        if (line.includes('waiting for it to answer')) markWaiting();
      }).then((value) => {
        settled = true;
        return value;
      });
      await waiting;
      exec.listening = true;
      await healthy;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      observeTunnelPolls = true;
      await absentTunnelPoll;
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      const readsBeforeNextPoll = tunnelReads.mock.calls.length;
      await vi.advanceTimersToNextTimerAsync();
      expect(tunnelReads.mock.calls.length).toBeGreaterThan(readsBeforeNextPoll);
      expect(tunnelReads.mock.results.at(-1)?.value).toBeNull();
      expect(settled).toBe(false);
      writeWorkspaceState(root, {
        metroTunnel: { kind: 'expo', url: 'exp://concurrent.exp.direct' },
      });
      await vi.advanceTimersToNextTimerAsync();
      result = await action;
    } finally {
      vi.useRealTimers();
      tunnelReads.mockRestore();
      server.close();
    }

    expect(result.errs.join('\n')).toMatch(/already running for this workspace; waiting for it to answer/);
    expect(result.exitCode).toBe(null);
    expect(exec.calls.spawn).toEqual([]);
    expect(JSON.parse(result.logs[0] ?? '').alreadyRunning).toBe(true);
  });
});

describe('output contract', { timeout: 30_000 }, () => {
  test('without --json every line is human and nothing is JSON', async () => {
    const { server, port } = await metroListener();
    setExecutor(metroExecutor({ listeners: { [port]: DEAD_LISTENER_PID } }));
    upsertProject(root, { metroPort: port });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port,
        mode: 'expo-child',
        startedAt: 'T',
      },
    });

    let result;
    try {
      result = await runAction({});
    } finally {
      server.close();
    }

    expect(result.exitCode).toBe(null);
    expect(result.logs.join('\n')).toMatch(new RegExp(`OK: dev server on port ${port}.* \\(\\d+m?\\d*s\\)`));
    expect(result.logs.join('\n')).toMatch(/expo-child/);
    expect(result.logs.join('\n')).toMatch(new RegExp(workspaceLogsDir(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    for (const line of result.logs) {
      expect(() => JSON.parse(line)).toThrow(SyntaxError);
    }
  });
});
