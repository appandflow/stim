import { type ChildProcess, type SpawnOptions } from 'child_process';
import spawn from 'cross-spawn';
import which from 'which';
import { basename, delimiter, join, resolve as resolvePath, win32 } from 'path';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ambientEnv, ambientContext, type StimContext } from '@stim-cli/core';
import { resolveAgentDevice, type AgentDeviceInvocation } from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { fenceDeclaredSpawns, spawnDeclared } from './engine/spawn-claims.ts';
import { operationState } from './engine/operation-state.ts';
import { WorkspaceProcessCleanupError } from './engine/workspace-process-lock.ts';
import { groupExitBudgetMs, waitForGroupExit } from './process-group-exit.ts';
import { redactArgv, tailscaleEnv, trace } from '@stim-cli/core/state';
import { debugLog } from './debug-log.ts';
import { reportSignal, trackReportResource } from './report-runtime.ts';
import { logReportChild } from './report-child-log.ts';
import { captureProcessIdentity, inspectProcessIdentity } from './process-identity.ts';
import { processGroupAlive } from './ownership-claim.ts';
import { waitForChild, type ChildResult } from './process-output.ts';

type SystemExecutable = 'netstat.exe' | 'taskkill.exe' | 'tasklist.exe' | 'powershell.exe';

/** System utilities must resolve even when the caller's PATH omits the Windows directories. */
export function windowsSystemExecutable(file: SystemExecutable): string {
  const configured = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1] ?? '';
  const system32 = win32.join(/^[a-z]:[\\/]/i.test(configured) ? configured : 'C:\\Windows', 'System32');
  return file === 'powershell.exe'
    ? win32.join(system32, 'WindowsPowerShell', 'v1.0', file)
    : win32.join(system32, file);
}

const LAUNCH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$cmd, $cwd, $console, $log = $env:STIM_WINDOWS_LAUNCH_ARGS, $env:STIM_WINDOWS_LAUNCH_CWD, $env:STIM_WINDOWS_LAUNCH_CONSOLE, $env:STIM_WINDOWS_LAUNCH_LOG',
  "foreach ($name in 'ARGS', 'CWD', 'CONSOLE', 'LOG') { [Environment]::SetEnvironmentVariable('STIM_WINDOWS_LAUNCH_' + $name, $null) }",
  "$type = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('StimLaunch'), 'Run').DefineDynamicModule('StimLaunch').DefineType('StimLaunch', 'Public, Sealed, Abstract')",
  "foreach ($native in @(@('CreateProcessW', @([IntPtr], [Text.StringBuilder], [IntPtr], [IntPtr], [bool], [int], [IntPtr], [string], [IntPtr], [IntPtr])), @('InitializeProcThreadAttributeList', @([IntPtr], [int], [int], [IntPtr].MakeByRefType())), @('UpdateProcThreadAttribute', @([IntPtr], [int], [IntPtr], [IntPtr], [IntPtr], [IntPtr], [IntPtr])), @('SetHandleInformation', @([IntPtr], [int], [int])))) { $type.DefinePInvokeMethod($native[0], 'kernel32.dll', 'Public, Static, PinvokeImpl', 'Standard', [bool], $native[1], 'Winapi', 'Unicode').SetImplementationFlags('PreserveSig') }",
  '$k = $type.CreateType()',
  '$p = [IntPtr]::Size',
  '$reserved2 = 4 * $p + 36 + (($p - (4 * $p + 36) % $p) % $p)',
  '$si = [Runtime.InteropServices.Marshal]::AllocHGlobal($reserved2 + 5 * $p)',
  '[Runtime.InteropServices.Marshal]::Copy([byte[]]::new($reserved2 + 5 * $p), 0, $si, $reserved2 + 5 * $p)',
  "$size, $flags, $startFlags, $inherit = ($reserved2 + 4 * $p), $(if ($console -eq 'none') { 0x8 } else { 0x10 }), $(if ($console -eq 'hidden') { 0x1 } else { 0 }), $false",
  '$stream = $null',
  "if ($log) { try { $stream = [IO.File]::Open($log, 'Append', 'Write', 'ReadWrite, Delete') } catch {} }",
  'if ($stream) {',
  '  $handle = $stream.SafeFileHandle.DangerousGetHandle()',
  '  $listSize = [IntPtr]::Zero',
  '  [void]$k::InitializeProcThreadAttributeList([IntPtr]::Zero, 1, 0, [ref]$listSize)',
  '  $list = [Runtime.InteropServices.Marshal]::AllocHGlobal($listSize)',
  '  $handles = [Runtime.InteropServices.Marshal]::AllocHGlobal($p)',
  '  [Runtime.InteropServices.Marshal]::WriteIntPtr($handles, $handle)',
  "  if (!$k::SetHandleInformation($handle, 1, 1) -or !$k::InitializeProcThreadAttributeList($list, 1, 0, [ref]$listSize) -or !$k::UpdateProcThreadAttribute($list, 0, [IntPtr]0x20002, $handles, [IntPtr]$p, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Could not pass the log file to the process.' }",
  '  [Runtime.InteropServices.Marshal]::WriteIntPtr($si, $reserved2 + 2 * $p, $handle)',
  '  [Runtime.InteropServices.Marshal]::WriteIntPtr($si, $reserved2 + 3 * $p, $handle)',
  '  [Runtime.InteropServices.Marshal]::WriteIntPtr($si, $reserved2 + 4 * $p, $list)',
  '  $size, $flags, $startFlags, $inherit = ($size + $p), ($flags -bor 0x80000), ($startFlags -bor 0x100), $true',
  '}',
  '[Runtime.InteropServices.Marshal]::WriteInt32($si, 0, $size)',
  '[Runtime.InteropServices.Marshal]::WriteInt32($si, 4 * $p + 28, $startFlags)',
  '$pi = [Runtime.InteropServices.Marshal]::AllocHGlobal(2 * $p + 8)',
  "if (!$k::CreateProcessW([IntPtr]::Zero, [Text.StringBuilder]::new($cmd), [IntPtr]::Zero, [IntPtr]::Zero, $inherit, ($flags -bor 0x1000000), [IntPtr]::Zero, $cwd, $si, $pi) -and !$k::CreateProcessW([IntPtr]::Zero, [Text.StringBuilder]::new($cmd), [IntPtr]::Zero, [IntPtr]::Zero, $inherit, $flags, [IntPtr]::Zero, $cwd, $si, $pi)) { throw ('Could not start ' + $cmd) }",
  '[Console]::Out.Write([Runtime.InteropServices.Marshal]::ReadInt32($pi, 2 * $p))',
].join('\n');

/**
 * How a process that outlives its launcher starts on win32, through a short-lived PowerShell process that prints its id.
 * Windows OpenSSH runs each session in a job object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so a process left in
 * that job dies with the session, and libuv's `detached` does not leave the job (libuv `process.c` skips
 * CREATE_BREAKAWAY_FROM_JOB because CreateProcess fails under a job that refuses breakaway). The launcher calls
 * CreateProcessW with CREATE_BREAKAWAY_FROM_JOB, and again without it when that fails. libuv also spawns with
 * bInheritHandles=TRUE (libuv/libuv#1490, fixed by libuv/libuv#5100 but not in a released Node.js), so a child keeps
 * open the pipe a `stim start | Out-File x` pipeline gave this process; the process inherits only `logFile`, through
 * PROC_THREAD_ATTRIBUTE_HANDLE_LIST, as stdout and stderr appending to it. A `logFile` that cannot be opened is left out. `console` is a new hidden console, a new console, or none.
 * The script calls no cmdlet: stimd's launch environment has no PSModulePath, and Windows PowerShell 5.1 then searches
 * for the first cmdlet's module for tens of seconds.
 * The STARTUPINFOEXW offsets follow
 * https://learn.microsoft.com/windows/win32/api/processthreadsapi/ns-processthreadsapi-startupinfow.
 */
export function windowsDetachedLaunchArgs({
  file,
  args,
  cwd,
  console = 'new',
  logFile,
}: {
  file: string;
  args: readonly string[];
  cwd: string;
  console?: 'hidden' | 'new' | 'none';
  logFile?: string;
}): { file: string; args: string[]; env: Record<string, string> } {
  return {
    file: windowsSystemExecutable('powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-Command', LAUNCH_SCRIPT],
    env: {
      STIM_WINDOWS_LAUNCH_ARGS: windowsCommandLine(file, args, cwd),
      STIM_WINDOWS_LAUNCH_CWD: cwd,
      STIM_WINDOWS_LAUNCH_CONSOLE: console,
      STIM_WINDOWS_LAUNCH_LOG: logFile ?? '',
    },
  };
}

interface CrossSpawnParsed {
  command: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
}

// CreateProcessW runs neither a .cmd or .bat file without cmd.exe, which reparses its command line, nor a shebang
// script; cross-spawn's parser (what its spawn uses) builds the invocation the executor's spawn would run.
function windowsCommandLine(file: string, args: readonly string[], cwd: string): string {
  if (isUnsafeBatchSpawn(file, args))
    throw new Error(
      `Refusing to run ${basename(file)}: an argument contains a character cmd.exe could misinterpret (a double quote or a line break).`,
    );
  if (process.platform !== 'win32') return [file, ...args].map(windowsArgument).join(' ');
  const parse: (file: string, args: string[], options: object) => CrossSpawnParsed = Reflect.get(spawn, '_parse');
  const parsed = parse(file, [...args], { cwd });
  return parsed.options.windowsVerbatimArguments
    ? [windowsArgument(parsed.command), ...parsed.args].join(' ')
    : [parsed.command, ...parsed.args].map(windowsArgument).join(' ');
}

function windowsArgument(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export interface ExecOptions {
  /** Milliseconds before the child is killed, or 'unbounded' for a call that may legitimately run as long as it needs, such as a native build. */
  timeoutMs: number | 'unbounded';
  killSignal?: NodeJS.Signals;
  /** runFileAsync only: cancellation for this child; overrides the current report signal for bounded cleanup. */
  signal?: AbortSignal;
  /** Selects the operation environment and report resource owner for this execution. */
  context?: StimContext;
  cwd?: string;
  env?: Record<string, string>;
  omitEnv?: readonly string[];
  /** runFileAsync only: pass env as a complete environment instead of merging the caller's. */
  inheritEnv?: false;
  /** Text written to the child's stdin. */
  input?: string;
  /** `runFileAsync` only: called with the child right after it starts; a throw kills the child and rejects the call. */
  onSpawn?: (child: ChildProcess) => void;
  /** `runFileAsync` only: receives the bounded, decoded stderr of a successful command. */
  onStderr?: (stderr: string) => void;
  /** runFileAsync only: record this serialized child on the operation's active ownership claims. */
  declareFor?: StimContext;
  /** `runFile` and `runFileAsync`: return stdout as written, without trimming surrounding whitespace. */
  untrimmed?: boolean;
  /**
   * `runFile` and `runFileAsync`: reject nonempty stderr even when the command exits successfully.
   */
  rejectStderr?: boolean;
  /** `runFile` and `runFileAsync`: run in its own session with all stdio ignored and return ''; the child reports through a file, so a background process it leaves behind cannot hold a pipe open. */
  detachedSilent?: boolean;
  /** `runFileAsync` only: put the Windows child tree in a kill-on-close Job Object. */
  containProcessTree?: boolean;
  /** `runFileAsync` only, POSIX: start the child as the leader of its own process group, out of reach of the terminal's Ctrl-C, which signals the foreground process group. */
  ownProcessGroup?: boolean;
  /** `runFileAsync` with a cancellation signal: at leader exit, keep only the output its pipes already hold (POSIX; Windows waits up to 1 s for them to close) and begin verified tree cleanup, before inherited pipes close. */
  cleanupOnExit?: boolean;
  /**
   * Exact values replaced with `***` in every string field of a thrown error.
   * Async calls that time out or overflow discard captured output when any nonempty redaction value is supplied.
   */
  redact?: readonly string[];
}

export interface Executor {
  runFile(file: string, args: string[], opts: ExecOptions): string;
  /** `runFile` without blocking the event loop; rejects where `runFile` throws. */
  runFileAsync(file: string, args: string[], opts: ExecOptions): Promise<string>;
  runFileQuiet(file: string, args: string[], opts: ExecOptions): string | null;
  /** `runFileQuiet` without blocking the event loop. */
  runFileQuietAsync(file: string, args: string[], opts: ExecOptions): Promise<string | null>;
  spawn(cmd: string, args?: readonly string[], opts?: SpawnOptions): ChildProcess;
  /** The cancellation signal of the current bounded report, including while a child is queued. */
  reportSignal?(): AbortSignal | undefined;
  /** Absolute path of `name` on PATH, or null. Options override the operation's cwd/environment; Windows uses PATHEXT. */
  findExecutable(name: string, options?: { cwd?: string; env?: NodeJS.ProcessEnv }): string | null;
}

export function currentOperationContext(context?: StimContext): StimContext | undefined {
  return context ?? ambientContext();
}

export function currentOperationEnv(context?: StimContext): NodeJS.ProcessEnv {
  return context?.env ?? ambientEnv();
}

export interface DetachedChildObserver {
  begin(): string;
  started(token: string, pid: number): void;
  settled(token: string): void;
}

let detachedObserver: DetachedChildObserver | null = null;

const quietly = (call: () => void): void => {
  try {
    call();
  } catch {}
};

export function observeDetachedChildren(observer: DetachedChildObserver | null): void {
  detachedObserver = observer;
}

const MAX_BUFFER = 64 * 1024 * 1024;
const REPORT_CHILD_EXIT_CAP_MS = 15_000;
const EXIT_OUTPUT_DRAIN_MS = 1000;
const EXIT_READ_BYTES = 1024 * 1024;

// Node has no public way to read what a child pipe holds without waiting for EOF, which a process outside
// the group can hold back. libuv gives the child its stdio as a nonblocking Unix stream socketpair, and one
// read of a stream socket returns what is queued, up to its size (1 MiB is above the default socket buffers
// on macOS and Linux), so a single read takes what the pipe held without chasing a writer it unblocks. The
// stream then ends the way Node's onStreamRead ends it on EOF. A read that fills the buffer may have left
// output queued, so that stream keeps reading until the close-wait. A process that escaped the group and
// writes between the leader's exit and its exit event still lands in the output.
function endAtExit(stream: Readable | null): void {
  if (!stream || stream.destroyed || stream.readableEnded) return;
  const handle: { fd?: number; readStop(): number } | undefined = Reflect.get(stream, '_handle');
  const fd = handle?.fd;
  if (!handle || fd === undefined || fd < 0) return;
  const chunk = Buffer.allocUnsafe(EXIT_READ_BYTES);
  let read = 0;
  try {
    read = readSync(fd, chunk);
  } catch {}
  if (read > 0) stream.push(Buffer.from(chunk.subarray(0, read)));
  if (read === EXIT_READ_BYTES || stream.destroyed) return;
  handle.readStop();
  stream.push(null);
  stream.read(0);
}

// Windows PowerShell 5.1 took up to 9.5 s to start on a fresh GitHub-hosted runner and 2.2 s to exit after
// its child closed (#4102), so a contained child's budget covers only the child, between these markers.
const REPORT_JOB_PHASE_MS = 30_000;

interface ReportJobMarkers {
  started: string;
  closed: string;
}

function startsInReportJob(
  file: string,
  opts: SpawnOptions,
  containProcessTree: boolean,
  context?: StimContext,
): boolean {
  return (
    process.platform === 'win32' &&
    (containProcessTree || Boolean(reportSignal(context ?? ambientContext()))) &&
    Boolean(executableIn(file, opts.env ?? ambientEnv(), opts.cwd ?? process.cwd()))
  );
}

function spawnReportProbe(
  file: string,
  args: readonly string[],
  opts: SpawnOptions,
  containProcessTree = false,
): ChildProcess {
  return startsInReportJob(file, opts, containProcessTree) ? spawnReportJob(file, args, opts) : spawn(file, args, opts);
}

const WINDOWS_JOB_DRAIN_BUDGET_MS = 12_000;

interface WindowsJobProcess {
  child: ChildProcess;
  drainBudgetMs: number;
  targetPid: () => number | null;
  cancel: () => void;
  drained: () => boolean;
  cleanup: () => void;
}

/**
 * Spawns `file` inside a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, no breakaway) that drains every
 * descendant via `QueryInformationJobObject` before signalling completion. Returns `null` off Windows or when `file`
 * cannot be resolved on `PATH`.
 */
export function spawnWindowsJob(file: string, args: readonly string[], opts: SpawnOptions): WindowsJobProcess | null {
  if (process.platform !== 'win32') return null;
  const env = opts.env ?? ambientEnv();
  if (!executableIn(file, env, opts.cwd ?? process.cwd())) return null;
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!systemRoot) throw new Error('SystemRoot is required to contain Windows process trees.');
  const dir = mkdtempSync(join(tmpdir(), 'stim-win-job-'));
  const cancelPath = join(dir, 'cancel');
  const drainedPath = join(dir, 'drained');
  const startedPath = join(dir, 'started');
  const targetPidPath = join(dir, 'target-pid');
  const child = getExecutor().spawn(
    resolvePath(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      fileURLToPath(new URL('../dist/windows-report.ps1', import.meta.url)),
      '-NodePath',
      process.execPath,
      '-EntryPath',
      fileURLToPath(new URL('../dist/windows-report.mjs', import.meta.url)),
      '-CancelPath',
      cancelPath,
      '-DrainedPath',
      drainedPath,
      '-StartedPath',
      startedPath,
    ],
    {
      ...opts,
      detached: false,
      windowsHide: true,
      env: {
        ...env,
        STIM_REPORT_CHILD: JSON.stringify({ file, args, started: targetPidPath }),
      },
    },
  );
  return {
    child,
    drainBudgetMs: WINDOWS_JOB_DRAIN_BUDGET_MS,
    targetPid: () => {
      try {
        const raw = readFileSync(targetPidPath, 'utf8').trim();
        const pid = Number.parseInt(raw, 10);
        return Number.isInteger(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    },
    cancel: () => {
      try {
        writeFileSync(cancelPath, '');
      } catch {}
    },
    drained: () => existsSync(drainedPath) || !existsSync(startedPath),
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

function spawnReportJob(
  file: string,
  args: readonly string[],
  opts: SpawnOptions,
  markers?: ReportJobMarkers,
): ChildProcess {
  const env = opts.env ?? ambientEnv();
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!systemRoot) throw new Error('SystemRoot is required to contain Windows report probes.');
  return spawn(
    resolvePath(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      fileURLToPath(new URL('../dist/windows-report.ps1', import.meta.url)),
      '-NodePath',
      process.execPath,
      '-EntryPath',
      fileURLToPath(new URL('../dist/windows-report.mjs', import.meta.url)),
    ],
    {
      ...opts,
      windowsHide: true,
      env: {
        ...env,
        STIM_REPORT_CHILD: JSON.stringify({
          file,
          args,
          ...markers,
        }),
      },
    },
  );
}

const REPORT_COMMAND_MAX_LENGTH = 120;

function describeReportCommand(file: string, args: readonly string[], redact?: readonly string[]): string {
  const text = [basename(file), ...redactArgv(args, redact, file)].join(' ');
  return text.length > REPORT_COMMAND_MAX_LENGTH ? `${text.slice(0, REPORT_COMMAND_MAX_LENGTH - 3)}...` : text;
}

type CancelReason = 'timeout' | 'overflow' | 'exit' | 'close' | 'report_budget' | 'abort' | 'unknown';
type Refusal = 'unverified' | 'did_not_close' | 'descendants';

const MAX_LEFT_LISTINGS = 8;
let leftListings = 0;

const LISTINGS = new Map([
  ['ps', '/bin/ps'],
  ['/bin/ps', '/bin/ps'],
  ['/usr/bin/top', '/usr/bin/top'],
]);

const listingPath = (
  program: string,
  claims: readonly unknown[],
  report: AbortSignal | undefined,
): string | undefined =>
  report !== undefined && process.platform === 'darwin' && claims.length === 0 ? LISTINGS.get(program) : undefined;

function reportChild(
  child: ChildProcess,
  signal?: AbortSignal,
  failed?: (error: Error) => Error,
  contained = false,
  selectedContext?: StimContext,
  command?: string,
  timeoutMs?: number,
  listing = false,
  compilerGrace?: { ms: number; escalation?: AbortSignal },
): { cancel: (reason?: CancelReason) => Promise<void>; closed: Promise<void>; left: () => boolean } | undefined {
  const context = selectedContext ?? ambientContext();
  const report = reportSignal(context);
  signal ??= report;
  if (!signal) return;
  let resolveClosed: () => void;
  let rejectClosed: (error: unknown) => void;
  let ended = false;
  let left = false;
  let finishNativeClose: () => void;
  const nativeClosed = new Promise<void>((resolve) => {
    finishNativeClose = resolve;
  });
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
    child.once('close', () => {
      ended = true;
      finishNativeClose();
      void cancel('close').then(resolve, reject);
    });
  });
  const pid = child.pid;
  const spawnedAt = performance.now();
  let exitedAt: number | undefined;
  let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('exit', (code, exitSignal) => {
    exitedAt = performance.now();
    exitStatus = { code, signal: exitSignal };
  });
  let cancelledAt = spawnedAt;
  let cancelReason: CancelReason = 'unknown';
  const named = `${pid}${command ? ` running \`${command}\`` : ''}`;
  const cleanupSettled = () =>
    ended && (pid === undefined || (process.platform === 'win32' ? contained : !processGroupAlive(pid)));
  const captured = pid === undefined ? null : captureProcessIdentity(pid);
  const observe = () => {
    if (pid === undefined) return 'gone';
    if (captured?.ok) return inspectProcessIdentity({ pid, processToken: captured.token });
    if (process.platform === 'win32') return ended ? 'gone' : 'unknown';
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return 'gone';
    }
    return 'unknown';
  };
  let killedUncaptured = false;
  const recordExit = (refusal?: Refusal) => {
    if (pid === undefined) return;
    const write = () => {
      if (exitedAt === undefined) return;
      const cancelToExitMs = Math.round(exitedAt - cancelledAt);
      logReportChild(
        `report child ${named} exited ${cancelToExitMs} ms after its cancel (${cancelReason}${refusal ? `, refused: ${refusal}` : ''}${killedUncaptured ? ', killed with SIGKILL' : ''})`,
        {
          pid,
          command,
          cancelReason,
          ...(refusal ? { refusal } : {}),
          ...(killedUncaptured ? { killedUncaptured } : {}),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          spawnToCancelMs: Math.round(cancelledAt - spawnedAt),
          cancelToExitMs,
          exitCode: exitStatus?.code ?? null,
          exitSignal: exitStatus?.signal ?? null,
          captured: captured?.ok === true,
          ...(captured && !captured.ok ? { captureReason: captured.reason } : {}),
        },
      );
    };
    if (exitedAt === undefined) child.once('exit', write);
    else write();
  };
  const refuse = (message: string, refusal: Refusal): never => {
    const failure = Object.assign(new Error(message), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
      remedy: `Check whether the report child${pid === undefined ? '' : ` ${pid}${process.platform === 'win32' ? '' : ` (\`ps -p ${pid}\`)`}`} and its descendants are still running and stop them if they are`,
    });
    const error = Object.assign(failed?.(failure) ?? failure, {
      reportResourceSettled: cleanupSettled,
      ...(pid === undefined ? {} : { reportChild: { pid, processToken: captured?.ok ? captured.token : null } }),
    });
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
    recordExit(refusal);
    rejectClosed(error);
    throw error;
  };
  let cancelled: Promise<void> | undefined;
  const cancel = (reason?: CancelReason) => {
    if (reason === 'exit' && !cancelled && !ended && process.platform !== 'win32') {
      endAtExit(child.stdout);
      endAtExit(child.stderr);
    }
    return (cancelled ??= (async () => {
      cancelledAt = performance.now();
      cancelReason =
        reason ??
        (signal.aborted
          ? signal.reason instanceof Error && 'code' in signal.reason && signal.reason.code === 'STIM_REPORT_TIMEOUT'
            ? 'report_budget'
            : 'abort'
          : 'unknown');
      // libuv reaps a batch of children before running their exit callbacks, so only a check-phase callback can trust an undelivered exit:
      // https://github.com/libuv/libuv/blob/v1.51.0/src/unix/process.c#L101-L176
      // @ref LLP 0007#a-report-child-whose-identity-was-not-captured-is-killed-after-its-cancel -- signalled only from a macrotask, before its exit is delivered
      if (pid !== undefined && captured && !captured.ok && process.platform !== 'win32')
        await new Promise<void>((resolve) => {
          setImmediate(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                process.kill(pid, 'SIGKILL');
                killedUncaptured = true;
              } catch {}
            }
            resolve();
          });
        });
      let identity = observe();
      if (pid !== undefined) {
        const deadline = performance.now() + 1000;
        while (identity === 'unknown' && performance.now() < deadline) {
          await delay(50);
          identity = observe();
        }
        // @ref LLP 0007#a-killed-macos-ps-listing-is-left -- at most eight left at once, then refused as before
        if (
          identity === 'unknown' &&
          listing &&
          child.exitCode === null &&
          child.signalCode === null &&
          leftListings < MAX_LEFT_LISTINGS
        ) {
          leftListings += 1;
          left = true;
          child.once('exit', () => {
            leftListings -= 1;
          });
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          logReportChild(
            `report child ${named} was left running after its cancel (${cancelReason}${killedUncaptured ? ', killed with SIGKILL' : ''})`,
            { pid, command, cancelReason, ...(killedUncaptured ? { killedUncaptured } : {}), left: leftListings },
            'report_child_left',
            'warn',
          );
          recordExit();
          resolveClosed();
          return;
        }
        if (identity === 'unknown') {
          refuse(
            `Cannot verify cleanup for report child ${named}${captured && !captured.ok ? ` (its identity was not captured at spawn: ${captured.reason})` : ''}; its process or descendants were left untouched.`,
            'unverified',
          );
        }
      }
      let groupExited = false;
      if (
        compilerGrace &&
        !compilerGrace.escalation?.aborted &&
        signal.aborted &&
        pid !== undefined &&
        identity === 'same' &&
        process.platform !== 'win32'
      ) {
        if (signal.reason === 'SIGTERM') {
          child.kill('SIGTERM');
        } else {
          try {
            process.kill(-pid, 'SIGINT');
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
          }
        }
        groupExited = await waitForGroupExit(pid, compilerGrace.ms, compilerGrace.escalation);
        identity = observe();
      }
      if (
        !groupExited &&
        pid !== undefined &&
        captured?.ok &&
        (identity === 'same' || (process.platform !== 'win32' && identity === 'gone'))
      ) {
        if (process.platform === 'win32') {
          if (report) {
            child.kill('SIGKILL');
          } else {
            // Windows taskkill /T reaches launcher children: https://learn.microsoft.com/windows-server/administration/windows-commands/taskkill
            const killer = spawn(windowsSystemExecutable('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
              stdio: 'ignore',
            });
            const timer = setTimeout(() => killer.kill('SIGKILL'), 5000);
            await new Promise<void>((resolve) => {
              killer.once('error', () => child.kill('SIGKILL'));
              killer.once('close', (status) => {
                if (status !== 0) child.kill('SIGKILL');
                resolve();
              });
            });
            clearTimeout(timer);
          }
        } else {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
      }
      const awaitClose = async (ms = groupExitBudgetMs(REPORT_CHILD_EXIT_CAP_MS)) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          nativeClosed,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ms);
          }),
        ]);
        clearTimeout(timer);
      };
      if (cancelReason === 'exit' && !ended) {
        await awaitClose(EXIT_OUTPUT_DRAIN_MS);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!ended) {
        await awaitClose();
        if (!ended) await new Promise<void>((resolve) => setImmediate(resolve));
        if (!ended && observe() === 'gone') await awaitClose();
        if (!ended) refuse(`Report child ${named} did not close within the cleanup budget.`, 'did_not_close');
      }
      if (
        pid !== undefined &&
        process.platform !== 'win32' &&
        !(await waitForGroupExit(pid, groupExitBudgetMs(REPORT_CHILD_EXIT_CAP_MS)))
      )
        refuse(`Report child ${named} still has descendants after cleanup.`, 'descendants');
      if (killedUncaptured) recordExit();
    })().catch((error: unknown) => {
      if (!compilerGrace || (error instanceof Error && 'reportCleanup' in error)) throw error;
      refuse(`Could not settle the compiler group for ${named}: ${String(error)}.`, 'unverified');
    }));
  };
  if (report) trackReportResource(context, closed, cancel, signal, undefined, cleanupSettled);
  else {
    const abort = () => {
      void cancel().catch(() => {});
    };
    const callerSignal = signal;
    callerSignal.addEventListener('abort', abort, { once: true });
    const settled = () => callerSignal.removeEventListener('abort', abort);
    void closed.then(settled, settled);
    if (callerSignal.aborted) abort();
  }
  return { cancel, closed, left: () => left };
}

export async function spawnManagedCapture(
  context: StimContext,
  file: string,
  args: readonly string[],
  opts: SpawnOptions,
): Promise<{ child: ChildProcess; result: Promise<ChildResult>; finish: () => Promise<void> }> {
  const state = operationState(context);
  const signal = state.runSignal ? AbortSignal.any([context.signal, state.runSignal]) : context.signal;
  signal.throwIfAborted();
  const childOpts = {
    ...opts,
    env: tailscaleEnvironment(file, opts.env),
    // POSIX process-group signals cannot reach descendants that create a new session or change groups.
    detached: process.platform !== 'win32',
  };
  refuseUnsafeBatchArguments(file, args, childOpts.env ?? context.env, childOpts.cwd);
  const contained = startsInReportJob(file, childOpts, true, context);
  if (process.platform === 'win32' && !contained)
    throw Object.assign(new Error(`Cannot locate the compiler ${file} to run it in a Windows Job Object.`), {
      code: 'ENOENT',
    });
  const fence = state.declaring.size ? fenceDeclaredSpawns(context) : undefined;
  let settle!: () => void;
  let refuse!: (error: unknown) => void;
  const settled = new Promise<void>((resolve, reject) => {
    settle = resolve;
    refuse = reject;
  });
  void settled.catch(() => {});
  let child: ChildProcess;
  try {
    child = spawnDeclared(
      context,
      () => (contained ? spawnReportJob(file, args, childOpts) : spawn(file, args, childOpts)),
      { until: settled, forwardInterrupt: process.platform === 'win32' },
    );
  } catch (error) {
    await fence?.finish();
    throw error;
  }
  const exited = waitForChild(child);
  const escalation = process.platform === 'win32' ? undefined : new AbortController();
  const lifetime = reportChild(
    child,
    signal,
    undefined,
    contained,
    context,
    describeReportCommand(file, args),
    undefined,
    false,
    { ms: 2000, escalation: escalation?.signal },
  );
  assert(lifetime, 'Managed capture requires signal-backed process cleanup');
  state.compilerEscalation = escalation;
  void lifetime.closed.then(settle, refuse);
  const result = Promise.race([exited, lifetime.closed.then(() => exited)]);
  void result.catch(() => {});
  return {
    child,
    result,
    async finish() {
      try {
        try {
          await lifetime.cancel('exit');
          await lifetime.closed;
        } catch (error) {
          await fence?.finish(error);
          throw error;
        }
        await fence?.finish();
      } finally {
        if (state.compilerEscalation === escalation) state.compilerEscalation = undefined;
      }
    },
  };
}

function budgetMs(timeoutMs: ExecOptions['timeoutMs']): number | undefined {
  if (timeoutMs === 'unbounded') return undefined;
  if (!(timeoutMs > 0))
    throw new RangeError(`timeoutMs must be a positive number of milliseconds or 'unbounded', got ${timeoutMs}`);
  return timeoutMs;
}

/** Whether an exec error is a child killed for exceeding its `timeoutMs`. */
export function isTimeoutError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ETIMEDOUT';
}

function nameTimeout(error: unknown, command: string, timeoutMs: ExecOptions['timeoutMs']): unknown {
  if ((error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' && error instanceof Error) {
    error.message = `Command timed out after ${timeoutMs}ms: ${command}`;
  }
  return error;
}

const WINDOWS_BATCH_FILE = /\.(?:bat|cmd)$/i;
const BATCH_UNSAFE_ARGUMENT = /["\r\n]/;

// cross-spawn runs a .bat/.cmd target through `cmd.exe /d /s /c` with escaping the batch file's own
// %* expansion undoes (moxystudio/node-cross-spawn#171). A quote or line break lets `&`/`|` escape it;
// `%` is left through because cross-spawn already escapes it as `^%` and URL-encoded arguments need it.
export function isUnsafeBatchSpawn(
  target: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32' && WINDOWS_BATCH_FILE.test(target) && args.some((arg) => BATCH_UNSAFE_ARGUMENT.test(arg));
}

function executableIn(file: string, env: NodeJS.ProcessEnv, cwd: string | URL): string | null {
  const windows = process.platform === 'win32';
  const value = (name: string) =>
    env[name] ??
    (windows
      ? Object.entries(env).find(([key, field]) => field !== undefined && key.toUpperCase() === name)?.[1]
      : undefined);
  const directory = typeof cwd === 'string' ? cwd : fileURLToPath(cwd);
  const path = file.includes('/') || (windows && file.includes('\\'));
  const directories = path ? [''] : (value('PATH') ?? '').split(delimiter);
  if (windows && !path) directories.unshift(directory);
  // node-which#6 prepends process.cwd() on Windows; absolute candidates preserve the client's directory.
  // https://github.com/npm/node-which/issues/6
  for (const entry of directories) {
    const candidate = resolvePath(directory, entry.replace(/^"(.*)"$/, '$1'), file);
    const found = which.sync(candidate, { nothrow: true, path: '', pathExt: value('PATHEXT') ?? '' });
    if (found) return found;
  }
  return null;
}

function refuseUnsafeBatchArguments(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = ambientEnv(),
  cwd: string | URL = ambientContext()?.cwd ?? process.cwd(),
): void {
  if (process.platform !== 'win32') return;
  const target = executableIn(file, env, cwd) ?? file;
  if (isUnsafeBatchSpawn(target, args)) {
    throw new Error(
      `Refusing to run ${basename(target)}: an argument contains a character cmd.exe could misinterpret (a double quote or a line break).`,
    );
  }
}

function redactError<T>(error: T, values: readonly string[] | undefined): T {
  const secrets = values?.filter(Boolean) ?? [];
  if (secrets.length === 0 || !error || typeof error !== 'object') return error;
  const scrub = (text: string) => secrets.reduce((acc, secret) => acc.split(secret).join('***'), text);
  const fields = error as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(error)) {
    const value = fields[key];
    if (typeof value === 'string') fields[key] = scrub(value);
    else if (Array.isArray(value))
      fields[key] = value.map((item: unknown) => (typeof item === 'string' ? scrub(item) : item));
  }
  return error;
}

function tailscaleEnvironment(file: string, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  return basename(file).toLowerCase() === 'tailscale' ? tailscaleEnv(env ?? ambientEnv()) : env;
}

const defaultExecutor: Executor = {
  reportSignal: () => reportSignal(ambientContext()),
  // spawnSync through cross-spawn rather than execFileSync: on Windows Node
  // refuses .cmd/.bat files and shebang scripts without a shell, and every
  // package bin (eas, agent-device) is one of those. The throw matches
  // execFileSync's, so callers keep reading status, stdout and stderr off it.
  runFile(
    file,
    args = [],
    { timeoutMs, killSignal, cwd, env, omitEnv, input, untrimmed, rejectStderr, detachedSilent, redact },
  ) {
    const opts: NonNullable<Parameters<typeof spawn.sync>[2]> & { detached?: boolean } = {
      encoding: 'utf-8',
      stdio: detachedSilent ? 'ignore' : ['pipe', 'pipe', 'pipe'],
      maxBuffer: MAX_BUFFER,
    };
    if (detachedSilent) opts.detached = true;
    const timeout = budgetMs(timeoutMs);
    if (timeout !== undefined) opts.timeout = timeout;
    if (killSignal) opts.killSignal = killSignal;
    const childCwd = cwd ?? ambientContext()?.cwd;
    if (childCwd) opts.cwd = childCwd;
    if (input !== undefined) opts.input = input;
    if (env || omitEnv?.length || ambientContext()) {
      const childEnv = { ...ambientEnv(), ...env };
      for (const key of omitEnv ?? []) delete childEnv[key];
      opts.env = childEnv;
    }
    opts.env = tailscaleEnvironment(file, opts.env);
    refuseUnsafeBatchArguments(file, args, opts.env, opts.cwd);
    const result = spawn.sync(file, args, opts);
    if (result.error) {
      throw redactError(nameTimeout(Object.assign(result.error, result), [file, ...args].join(' '), timeoutMs), redact);
    }
    if (result.status !== 0 || (rejectStderr && String(result.stderr ?? '').trim())) {
      const stderr = String(result.stderr ?? '');
      const message = `Command failed: ${[file, ...args].join(' ')}${stderr ? `\n${stderr}` : ''}`;
      throw redactError(Object.assign(new Error(message), result), redact);
    }
    if (detachedSilent) return '';
    return untrimmed ? String(result.stdout) : String(result.stdout).trim();
  },
  runFileAsync(
    file,
    args = [],
    {
      timeoutMs,
      killSignal,
      cwd,
      env,
      omitEnv,
      inheritEnv,
      input,
      untrimmed,
      rejectStderr,
      onSpawn,
      onStderr,
      declareFor,
      detachedSilent,
      containProcessTree,
      ownProcessGroup,
      cleanupOnExit,
      redact,
      signal: callSignal,
      context: selectedContext,
    },
  ) {
    const command = [file, ...args].join(' ');
    return new Promise((resolve, reject) => {
      const context = selectedContext ?? ambientContext();
      const report = callSignal ?? reportSignal(context);
      report?.throwIfAborted();
      const timeout = budgetMs(timeoutMs);
      const opts: SpawnOptions = detachedSilent
        ? { stdio: 'ignore', detached: true }
        : { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] };
      if ((report || ownProcessGroup) && process.platform !== 'win32') opts.detached = true;
      const childCwd = cwd ?? context?.cwd;
      if (childCwd) opts.cwd = childCwd;
      if (inheritEnv === false || env || omitEnv?.length || context) {
        const childEnv = { ...(inheritEnv === false ? {} : (context?.env ?? ambientEnv())), ...env };
        for (const key of omitEnv ?? []) delete childEnv[key];
        opts.env = childEnv;
      }
      opts.env = tailscaleEnvironment(file, opts.env);
      refuseUnsafeBatchArguments(file, args, opts.env, opts.cwd);
      const claims = declareFor ? [...operationState(declareFor).declaring] : [];
      let clearDeclaration: (() => void) | undefined;
      let retainDeclaration: ((error: unknown) => void) | undefined;
      const declaration =
        claims.length > 0 && report
          ? new Promise<void>((resolveDeclaration, rejectDeclaration) => {
              clearDeclaration = resolveDeclaration;
              retainDeclaration = rejectDeclaration;
            })
          : undefined;
      const listing = cleanupOnExit ? undefined : listingPath(file, claims, report);
      // A Windows kill-on-close Job Object would kill the daemon when its detached bootstrap exits.
      const contained =
        !detachedSilent && startsInReportJob(file, opts, containProcessTree || Boolean(report), context);
      const base =
        contained && timeout !== undefined ? join(tmpdir(), `stim-report-${process.pid}-${randomUUID()}`) : null;
      const markers = base ? { started: `${base}.started`, closed: `${base}.closed` } : undefined;
      const start = () => (contained ? spawnReportJob(file, args, opts, markers) : spawn(listing ?? file, args, opts));
      const observed = opts.detached ? detachedObserver : null;
      const watch = observed?.begin();
      let child: ChildProcess;
      try {
        child = declareFor
          ? spawnDeclared(declareFor, start, { until: declaration ?? 'exit', detached: opts.detached === true })
          : start();
      } catch (error) {
        if (observed && watch !== undefined) quietly(() => observed.settled(watch));
        throw error;
      }
      if (observed && watch !== undefined) {
        const pid = child.pid;
        if (pid === undefined) quietly(() => observed.settled(watch));
        else quietly(() => observed.started(watch, pid));
      }
      let lifetime: ReturnType<typeof reportChild>;
      let cancel: ((reason?: Parameters<NonNullable<typeof lifetime>['cancel']>[0]) => Promise<void>) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      let phase: 'starting' | 'running' | 'closing' = markers ? 'starting' : 'running';
      const stopTimers = () => {
        clearTimeout(timer);
        clearInterval(poll);
        for (const marker of Object.values(markers ?? {})) {
          try {
            rmSync(marker, { force: true });
          } catch {}
        }
      };
      child.on('error', (error) => {
        stopTimers();
        reject(redactError(error, redact));
      });
      try {
        lifetime = reportChild(
          child,
          report,
          (error) => {
            const failure = claims.length
              ? Object.assign(
                  new WorkspaceProcessCleanupError(
                    claims,
                    error.message,
                    'Verify the child and its descendants have stopped.',
                  ),
                  { reportCleanup: true },
                )
              : error;
            stopTimers();
            return failure;
          },
          contained,
          context,
          describeReportCommand(file, args, redact),
          timeout,
          listing !== undefined,
        );
        cancel = lifetime?.cancel;
        if (cleanupOnExit && cancel)
          child.once('exit', () => {
            stopTimers();
            void cancel?.('exit').catch(reject);
          });
        void lifetime?.closed
          .then(() => (lifetime?.left() ? finish(null, 'SIGKILL') : undefined), reject)
          .catch(reject);
        if (observed && watch !== undefined && child.pid !== undefined)
          void lifetime?.closed.then(
            () => quietly(() => observed.settled(watch)),
            () => {},
          );
        if (declaration) void lifetime?.closed.then(clearDeclaration, retainDeclaration);
        onSpawn?.(child);
      } catch (error) {
        stopTimers();
        if (cancel)
          void cancel()
            .then(() => lifetime?.closed)
            .then(() => reject(error), reject);
        else {
          if (!report) child.kill('SIGKILL');
          reject(error);
        }
        return;
      }
      if (input !== undefined) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      }
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      let overflowed = false;
      let bufferedBytes = 0;
      const capture = (chunks: Buffer[], chunk: Buffer) => {
        if (overflowed) return;
        const remaining = MAX_BUFFER - bufferedBytes;
        if (chunk.length <= remaining) {
          chunks.push(chunk);
          bufferedBytes += chunk.length;
        } else {
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          bufferedBytes = MAX_BUFFER;
          overflowed = true;
          if (cancel) void cancel('overflow').catch(reject);
          else {
            child.kill('SIGKILL');
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
        }
      };
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          clearInterval(poll);
          if (cancel) void cancel('timeout').catch(reject);
          else {
            child.kill(killSignal ?? 'SIGTERM');
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
        }, ms);
      };
      if (timeout !== undefined && markers) {
        arm(REPORT_JOB_PHASE_MS);
        poll = setInterval(() => {
          if (phase === 'starting' && existsSync(markers.started)) {
            phase = 'running';
            arm(timeout);
          }
          if (phase === 'running' && existsSync(markers.closed)) {
            phase = 'closing';
            arm(REPORT_JOB_PHASE_MS);
            clearInterval(poll);
          }
        }, 50);
      } else if (timeout !== undefined) arm(timeout);
      child.stdout?.on('data', (chunk: Buffer) => capture(stdout, chunk));
      child.stderr?.on('data', (chunk: Buffer) => capture(stderr, chunk));
      const finish = async (status: number | null, signal: NodeJS.Signals | null): Promise<void> => {
        stopTimers();
        await lifetime?.closed;
        const discardOutput = (timedOut || overflowed || report?.aborted) && redact?.some(Boolean);
        const out = discardOutput ? '' : Buffer.concat(stdout).toString('utf-8');
        const err = discardOutput ? '' : Buffer.concat(stderr).toString('utf-8');
        const result = { status, signal, stdout: out, stderr: err };
        if (report?.aborted) reject(report.reason);
        else if (timedOut && phase !== 'running') {
          const message = `The Windows report job did not ${phase === 'starting' ? 'start' : 'exit'} within ${REPORT_JOB_PHASE_MS}ms: ${command}`;
          reject(redactError(Object.assign(new Error(message), result, { code: 'ETIMEDOUT' }), redact));
        } else if (timedOut) {
          reject(
            redactError(
              nameTimeout(Object.assign(new Error(command), result, { code: 'ETIMEDOUT' }), command, timeoutMs),
              redact,
            ),
          );
        } else if (overflowed) {
          reject(
            redactError(
              Object.assign(new Error(`Command output exceeded ${MAX_BUFFER} bytes: ${command}`), result, {
                code: 'ENOBUFS',
              }),
              redact,
            ),
          );
        } else if (status !== 0 || (rejectStderr && err.trim())) {
          reject(
            redactError(Object.assign(new Error(`Command failed: ${command}${err ? `\n${err}` : ''}`), result), redact),
          );
        } else {
          onStderr?.(err);
          resolve(detachedSilent ? '' : untrimmed ? out : out.trim());
        }
      };
      child.on('close', (status, signal) => {
        void finish(status, signal).catch(reject);
      });
    });
  },
  runFileQuiet(file, args, opts) {
    budgetMs(opts.timeoutMs);
    try {
      return this.runFile(file, args, opts);
    } catch {
      return null;
    }
  },
  runFileQuietAsync(file, args, opts) {
    budgetMs(opts.timeoutMs);
    return this.runFileAsync(file, args, opts).catch(() => null);
  },
  spawn(cmd, args = [], opts = {}) {
    const report = reportSignal(ambientContext());
    report?.throwIfAborted();
    const context = ambientContext();
    const childOpts = context ? { ...opts, cwd: opts.cwd ?? context.cwd, env: opts.env ?? context.env } : opts;
    childOpts.env = tailscaleEnvironment(cmd, childOpts.env);
    if (report && process.platform !== 'win32') childOpts.detached = true;
    refuseUnsafeBatchArguments(cmd, args, childOpts.env ?? ambientEnv(), childOpts.cwd);
    const claims = report ? [...operationState(context).declaring] : [];
    const listing = listingPath(cmd, claims, report);
    const contained = startsInReportJob(cmd, childOpts, false);
    const observed = childOpts.detached ? detachedObserver : null;
    const watch = observed?.begin();
    let child: ChildProcess;
    try {
      child = spawnReportProbe(listing ?? cmd, args, childOpts);
    } catch (error) {
      if (observed && watch !== undefined) quietly(() => observed.settled(watch));
      throw error;
    }
    if (observed && watch !== undefined) {
      const pid = child.pid;
      if (pid === undefined) quietly(() => observed.settled(watch));
      else quietly(() => observed.started(watch, pid));
    }
    const lifetime = reportChild(
      child,
      undefined,
      (error) =>
        claims.length
          ? Object.assign(
              new WorkspaceProcessCleanupError(
                claims,
                error.message,
                'Verify the child and its descendants have stopped.',
              ),
              { reportCleanup: true },
            )
          : error,
      contained,
      undefined,
      describeReportCommand(cmd, args),
      undefined,
      listing !== undefined,
    );
    if (observed && watch !== undefined && child.pid !== undefined)
      void lifetime?.closed.then(
        () => quietly(() => observed.settled(watch)),
        () => {},
      );
    return child;
  },
  findExecutable(name, options = {}) {
    return executableIn(name, options.env ?? ambientEnv(), options.cwd ?? ambientContext()?.cwd ?? process.cwd());
  },
};

function outcomeOf(error: unknown): Record<string, unknown> {
  const { status, signal, code } = (error ?? {}) as { status?: number | null; signal?: string | null; code?: string };
  return {
    ok: false,
    ...(typeof status === 'number' ? { exit: status } : {}),
    ...(signal ? { signal } : {}),
    ...(code ? { code } : {}),
  };
}

let executionId = 0;

interface ChildSpan {
  name: string;
  args: Record<string, unknown>;
}

function fileSpan(file: string, args: readonly string[] | undefined, opts: ExecOptions): ChildSpan {
  const program = basename(file);
  const argv = redactArgv(args ?? [], opts.redact, file);
  const first = argv[0];
  return {
    name: first && /^[a-z][a-z0-9-]{1,23}$/.test(first) ? `${program} ${first}` : program,
    args: {
      argv: [file, ...argv],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    },
  };
}

const SLOW_EXEC_MS = 1000;
const LONG_BUDGET_MS = 60_000;

/**
 * Whether a synchronous child gets an `exec.start` record before it runs: only one whose budget lets it outlast a
 * caller's own deadline. An async child gets one once it has run {@link SLOW_EXEC_MS}. Any other child is recorded
 * when it ends, and only when it failed or took {@link SLOW_EXEC_MS} or more.
 */
function startRecorded(opts: ExecOptions | undefined): boolean {
  const timeoutMs = opts?.timeoutMs;
  return timeoutMs === 'unbounded' || (typeof timeoutMs === 'number' && timeoutMs >= LONG_BUDGET_MS);
}

function okRecorded(started: boolean, ms: number): boolean {
  return started || ms >= SLOW_EXEC_MS;
}

function timedSync<A extends unknown[]>(
  fn: (...args: A) => string,
  program: (...args: A) => string,
  span: (...args: A) => ChildSpan,
  options: (...args: A) => ExecOptions | undefined,
): (...args: A) => string {
  return (...args) => {
    const logging = debugLog.enabled();
    const tracing = trace.enabled();
    if (!logging && !tracing) return fn(...args);
    const id = ++executionId;
    const name = program(...args);
    const started = performance.now();
    const traced = tracing ? span(...args) : null;
    const end = traced ? trace.beginExec(traced.name, traced.args) : null;
    const announced = startRecorded(options(...args));
    if (announced) debugLog.log('exec.start', { program: name, executionId: id });
    try {
      const out = fn(...args);
      const ms = Math.round(performance.now() - started);
      if (okRecorded(announced, ms)) debugLog.log('exec', { program: name, executionId: id, ms, ok: true });
      end?.({ ok: true });
      return out;
    } catch (error) {
      debugLog.log('exec', {
        program: name,
        executionId: id,
        ms: Math.round(performance.now() - started),
        ...outcomeOf(error),
      });
      end?.(outcomeOf(error));
      throw error;
    }
  };
}

const debugExecutor: Executor = {
  ...defaultExecutor,
  runFile: timedSync(
    (file: string, args: string[], opts: ExecOptions) => defaultExecutor.runFile(file, args, opts),
    (file) => basename(file),
    (file, args, opts) => fileSpan(file, args, opts),
    (_file, _args, opts) => opts,
  ),
  async runFileAsync(file, args, opts) {
    const logging = debugLog.enabled();
    const tracing = trace.enabled();
    if (!logging && !tracing) return defaultExecutor.runFileAsync(file, args, opts);
    const id = ++executionId;
    const name = basename(file);
    const started = performance.now();
    const traced = tracing ? fileSpan(file, args, opts) : null;
    const end = traced ? trace.beginExec(traced.name, traced.args) : null;
    let announced = false;
    const announce = setTimeout(() => {
      announced = true;
      debugLog.log('exec.start', { program: name, executionId: id });
    }, SLOW_EXEC_MS);
    announce.unref();
    try {
      const out = await defaultExecutor.runFileAsync(file, args, opts);
      const ms = Math.round(performance.now() - started);
      if (okRecorded(announced, ms)) debugLog.log('exec', { program: name, executionId: id, ms, ok: true });
      end?.({ ok: true });
      return out;
    } catch (error) {
      debugLog.log('exec', {
        program: name,
        executionId: id,
        ms: Math.round(performance.now() - started),
        ...outcomeOf(error),
      });
      end?.(outcomeOf(error));
      throw error;
    } finally {
      clearTimeout(announce);
    }
  },
  spawn(cmd, args, opts) {
    const child = defaultExecutor.spawn(cmd, args, opts);
    if (!trace.enabled()) return child;
    const { name, args: spanArgs } = fileSpan(cmd, args, {
      timeoutMs: 'unbounded',
      ...(typeof opts?.cwd === 'string' ? { cwd: opts.cwd } : {}),
    });
    const end = trace.beginExec(name, { ...spanArgs, spawned: true });
    child.once('close', (exit, signal) =>
      end({ ok: exit === 0, ...(exit !== null ? { exit } : {}), ...(signal ? { signal } : {}) }),
    );
    return child;
  },
};

// oxlint-disable-next-line typescript/no-explicit-any -- a test double may stand in for an executor method of any signature
export type MockExecutor = { [K in keyof Executor]?: (...args: any[]) => any };

let active: Executor = debugExecutor;

const derivedAsync = new WeakSet<object>();

/**
 * @internal Test seam that swaps the process executor. A mock without the async methods, or one spread from another
 * mock, answers `runFileAsync` from its own `runFile` and `runFileQuietAsync` from its own `runFileQuiet`. A mock
 * without `findExecutable` finds nothing on PATH.
 */
export function setExecutor(e: MockExecutor): void {
  e.findExecutable ??= () => null;
  if (e.runFile && (!e.runFileAsync || derivedAsync.has(e.runFileAsync))) {
    e.runFileAsync = async (...args: Parameters<Executor['runFile']>) => {
      if (!e.runFile) throw new Error('the mock executor has no runFile');
      return e.runFile(...args);
    };
    derivedAsync.add(e.runFileAsync);
  }
  if (e.runFileQuiet && (!e.runFileQuietAsync || derivedAsync.has(e.runFileQuietAsync))) {
    e.runFileQuietAsync = async (...args: Parameters<Executor['runFileQuiet']>) => {
      if (!e.runFileQuiet) throw new Error('the mock executor has no runFileQuiet');
      return e.runFileQuiet(...args);
    };
    derivedAsync.add(e.runFileQuietAsync);
  }
  active = e as Executor;
}

/** @internal Test seam that restores the process executor. */
export function resetExecutor(): void {
  active = debugExecutor;
}

/** Whether child processes reach the real system: true unless a test replaced the executor's async runner. */
export function runsRealCommands(): boolean {
  return active.runFileAsync === debugExecutor.runFileAsync;
}

export function getExecutor(): Executor {
  return active;
}

export function findAgentDevice(
  env: NodeJS.ProcessEnv = ambientEnv(),
  projectBin?: string,
  onFailure?: (reason: string) => void,
): AgentDeviceInvocation | null {
  try {
    return resolveAgentDevice(env, projectBin);
  } catch (error) {
    const command =
      (!projectBin || env.STIM_AGENT_DEVICE_BIN?.trim()) && getExecutor().findExecutable('agent-device', { env });
    if (command) return { command, args: [], source: 'path' };
    onFailure?.(error instanceof Error ? error.message : String(error));
    return null;
  }
}
