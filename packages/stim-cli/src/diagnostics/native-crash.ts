import { deviceSlotKey, deviceSlotPlatforms } from '../devices/device-slots.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { getExecutor, type ExecOptions } from '../exec.ts';
import { androidLogGroups, isAndroidCrashText, parseLogcatLine } from '../stimd/logs/android.ts';
import type { NdjsonRecord } from '../ndjson.ts';
import { androidHome, androidToolCwd } from '../devices/android.ts';
import { launchErrorPreview } from './launch-error-preview.ts';
import { deviceConsoleLevel, rustPanics } from '../stimd/logs/ios-device.ts';
import { writeDiagnosticOnceAsync } from './diagnostic-store.ts';
import { NATIVE_CRASH_LOG_PREFIX, readLogRecords, readLogTimeline, storageBlocked } from '@stim-cli/core/state';
import { readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { getProject } from '../workspace/config.ts';
import { deviceLeasePath, fileLeaseIo, parseLease } from '../engine/device-lease.ts';

export const IOS_CRASH_REPORT_RETRY =
  'iOS crash reports can take about a minute or longer to appear. Run `stim logs --errors` again for the native stack.';

interface CrashTarget {
  slot?: string;
  root?: string;
  platform: 'ios' | 'android';
  deviceId: string;
  appId: string;
  since: number;
  until?: number;
  appPath?: string | null;
  physical?: boolean;
  clockOffsetMs?: number | null;
}

interface CrashFrame {
  file: string;
  fn: string;
  line?: number;
  column?: number;
}
interface Image {
  path?: string;
  name?: string;
  uuid?: string;
  arch?: string;
  base?: number;
}
interface IosFrame {
  sourceFile?: string;
  sourceLine?: number;
  symbol?: string;
  symbolLocation?: number;
  imageIndex?: number;
  imageOffset?: number;
}
interface IosReport {
  captureTime?: string;
  procPath?: string;
  coalitionName?: string;
  incident?: string;
  pid?: number;
  bundleInfo?: { CFBundleIdentifier?: string };
  exception?: { type?: string; signal?: string };
  termination?: { namespace?: string; indicator?: string; reasons?: string[]; details?: string[] };
  asi?: Record<string, string[]>;
  faultingThread?: number;
  threads?: { triggered?: boolean; frames?: IosFrame[] }[];
  usedImages?: Image[];
}

/** Accepts only a report for this app, simulator and launch window. */
export function parseIosCrash(text: string, target: CrashTarget): { record: NdjsonRecord; report: IosReport } | null {
  try {
    const newline = text.indexOf('\n');
    const report = JSON.parse(text.slice(newline + 1)) as IosReport;
    const ts = Date.parse(report.captureTime ?? '');
    const simulator = `com.apple.CoreSimulator.SimDevice.${target.deviceId}`;
    if (
      report.bundleInfo?.CFBundleIdentifier !== target.appId ||
      report.coalitionName !== simulator ||
      !Number.isFinite(ts) ||
      ts < target.since ||
      ts > (target.until ?? Date.now() + 1000) ||
      !report.incident
    )
      return null;
    const thread = report.threads?.find((entry) => entry.triggered) ?? report.threads?.[report.faultingThread ?? -1];
    const stack: CrashFrame[] = (thread?.frames ?? []).map((frame) => {
      const image = report.usedImages?.[frame.imageIndex ?? -1];
      return {
        file: frame.sourceFile ?? image?.name ?? '<unknown image>',
        line: frame.sourceLine,
        fn: frame.symbol
          ? `${frame.symbol}${frame.symbolLocation ? ` + ${frame.symbolLocation}` : ''}`
          : `+0x${Number(frame.imageOffset ?? 0).toString(16)} [unsymbolicated]`,
      };
    });
    const details = [
      report.exception?.type,
      report.exception?.signal,
      report.termination?.namespace,
      report.termination?.indicator,
    ]
      .filter(Boolean)
      .join(' / ');
    const reasons = [
      ...(report.termination?.reasons ?? []),
      ...(report.termination?.details ?? []),
      ...Object.values(report.asi ?? {}).flat(),
    ].filter((line) => typeof line === 'string');
    return {
      report,
      record: {
        ts,
        src: 'device',
        platform: 'ios',
        level: 'fatal',
        event: 'native_crash',
        incident: report.incident,
        appId: target.appId,
        deviceId: target.deviceId,
        pid: report.pid,
        msg: `Native crash: ${details || 'process terminated'}${reasons.length ? `\n${reasons.join('\n')}` : ''}`,
        stack,
        rawReport: text,
      },
    };
  } catch {
    return null;
  }
}

/**
 * The symbol dyld could not bind when one image of the app bundle needs a symbol that another image of the same
 * bundle does not export. Only the bundle's own bytes decide this, so a stored app that does it never launches.
 */
export function bundleBindFailure(record: NdjsonRecord): string | null {
  if (record.event !== 'native_crash' || typeof record.rawReport !== 'string') return null;
  try {
    const termination = (JSON.parse(record.rawReport.slice(record.rawReport.indexOf('\n') + 1)) as IosReport)
      .termination;
    if (termination?.namespace !== 'DYLD') return null;
    const bundles = new Map<string, string>();
    let symbol: string | undefined;
    for (const line of termination.reasons ?? []) {
      symbol ??= /^Symbol not found: (\S+)/.exec(line)?.[1];
      const image = /^(Referenced from|Expected in):\s+<[^>]+> (.*?\.app)\//.exec(line);
      if (image?.[1] && image[2]) bundles.set(image[1], image[2]);
    }
    const bundle = bundles.get('Referenced from');
    return symbol && bundle && bundle === bundles.get('Expected in') ? symbol : null;
  } catch {
    return null;
  }
}

/**
 * Whether a crash report or device log record shows UIKit stopping the app at launch because it does not adopt the
 * UIScene lifecycle, which iOS 27 requires: the trap's frame, or the error UIKit logs from that function before it.
 */
export function noSceneLifecycleTrap(record: Record<string, unknown>): boolean {
  const frames = Array.isArray(record.stack) ? record.stack.map((frame) => String(frame?.fn ?? '')) : [];
  return [...frames, String(record.msg ?? ''), String(record.rawReport ?? '')].some((text) =>
    /UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption|UIScene life cycle is required/.test(text),
  );
}

/** Extracts crash-buffer groups only when their own process header names the target app. */
export function parseAndroidCrashes(text: string, target: CrashTarget, clockOffsetMs: number): NdjsonRecord[] {
  const entries = text
    .split('\n')
    .map((line) => parseLogcatLine(line, { clockOffsetMs }))
    .filter(
      (record): record is NdjsonRecord =>
        record !== null && Number(record.ts) >= target.since && Number(record.ts) <= (target.until ?? Infinity),
    );
  return androidLogGroups(entries).flatMap((group) => {
    const messages = group.map((record) => record.msg ?? '');
    const process = messages
      .map((line) => /^\s*(?:Process: (.+?), PID: \d+|pid: \d+, tid: \d+, name: .*?>>> (.*?) <<<)/.exec(line))
      .find(Boolean);
    const appId = process?.[1] ?? process?.[2];
    if (appId !== target.appId) return [];
    const msg = messages.join('\n');
    if (!isAndroidCrashText(msg)) return [];
    return [
      {
        ts: group[0]!.ts,
        deviceTs: group[0]!.deviceTs,
        pid: Number(/(?:PID: |pid: )(\d+)/.exec(msg)?.[1]) || undefined,
        src: 'device',
        platform: 'android',
        level: 'fatal',
        event: 'native_crash',
        appId,
        deviceId: target.deviceId,
        msg: `Native crash (Android)\n${msg}`,
        rawReport: msg,
      },
    ];
  });
}

async function symbolicateIos(
  record: NdjsonRecord,
  report: IosReport,
  appPath: string | null | undefined,
  deadline: number,
  signal?: AbortSignal,
): Promise<NdjsonRecord> {
  if (!appPath || !Array.isArray(record.stack)) return record;
  if (storageBlocked(appPath, Math.max(1, deadline - Date.now())) || !existsSync(appPath)) return record;
  const thread = report.threads?.find((entry) => entry.triggered) ?? report.threads?.[report.faultingThread ?? -1];
  const stack = [...record.stack] as CrashFrame[];
  const verified = new Map<number, string | null>();
  for (const [index, frame] of (thread?.frames ?? []).entries()) {
    if (Date.now() >= deadline) break;
    if (frame.sourceFile && frame.sourceLine) continue;
    const imageIndex = frame.imageIndex ?? -1;
    const image = report.usedImages?.[imageIndex];
    if (
      !image?.path ||
      !image.uuid ||
      !image.arch ||
      !Number.isSafeInteger(image.base) ||
      !Number.isSafeInteger(frame.imageOffset)
    )
      continue;
    if (!verified.has(imageIndex)) {
      const marker = `${basename(appPath)}/`;
      const at = image.path.lastIndexOf(marker);
      const relative = at < 0 ? null : image.path.slice(at + marker.length);
      const binary = relative ? resolve(appPath, relative) : null;
      let matched: string | null = null;
      if (binary && binary.startsWith(resolve(appPath) + sep) && existsSync(binary)) {
        const uuids = await crashCommand('xcrun', ['dwarfdump', '--uuid', binary], { timeoutMs: 2000 }, signal);
        if (uuids?.toLowerCase().includes(`uuid: ${image.uuid.toLowerCase()} (${image.arch.toLowerCase()})`))
          matched = binary;
      }
      verified.set(imageIndex, matched);
    }
    const binary = verified.get(imageIndex);
    if (!binary || Date.now() >= deadline) continue;
    const address = image.base! + frame.imageOffset!;
    if (!Number.isSafeInteger(address)) continue;
    const output = await crashCommand(
      'xcrun',
      ['atos', '-o', binary, '-arch', image.arch, '-l', `0x${image.base!.toString(16)}`, `0x${address.toString(16)}`],
      { timeoutMs: 2000 },
      signal,
    );
    if (output && !/^0x[0-9a-f]+$/i.test(output) && !/error:|cannot|unable/i.test(output)) {
      stack[index] = { file: image.name ?? basename(binary), fn: output };
    }
  }
  return { ...record, stack };
}

async function symbolicateAndroid(
  record: NdjsonRecord,
  root: string | undefined,
  budget: number,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NdjsonRecord> {
  if (!root || typeof record.msg !== 'string' || !/#\d+ pc /.test(record.msg)) return record;
  const frames = [...record.msg.matchAll(/^\s*#\d+ pc ([0-9a-f]+)\s+(\S+)(.*)$/gim)];
  const stack: CrashFrame[] = frames.map(([, address, file, suffix]) => ({
    file: basename(file!),
    fn: `${suffix?.trim() || `0x${address}`} [captured native frame]`,
  }));
  let deadline = Math.min(Date.now() + 2000, budget - 1000);
  const ndks = join(androidHome(env), 'ndk');
  let tools: string | undefined;
  try {
    for (const version of (await readdir(ndks)).toSorted().toReversed()) {
      const prebuilt = join(ndks, version, 'toolchains/llvm/prebuilt');
      for (const host of await readdir(prebuilt)) {
        const bin = join(prebuilt, host, 'bin');
        if (existsSync(join(bin, 'llvm-symbolizer'))) {
          tools = bin;
          break;
        }
      }
      if (tools) break;
    }
  } catch {}
  const files: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (depth > 10 || files.length > 500 || Date.now() >= deadline) return;
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) await visit(join(directory, entry.name), depth + 1);
        else if (entry.isFile() && entry.name.endsWith('.so')) files.push(join(directory, entry.name));
      }
    } catch {}
  };
  if (tools) {
    for (const directory of ['android/app/src/main/jniLibs', 'android/app/build/intermediates/cxx', 'android/app/.cxx'])
      await visit(join(root, directory), 0);
    deadline = budget;
    const byId = new Map<string, string | null>();
    for (const [index, [, address, file, suffix]] of frames.entries()) {
      if (Date.now() >= deadline) break;
      const id = /\(BuildId: ([0-9a-f]+)\)/i.exec(suffix ?? '')?.[1]?.toLowerCase();
      if (!id) continue;
      if (!byId.has(id)) {
        let binary: string | undefined;
        for (const path of files.filter(
          (candidate) => file!.endsWith('.apk') || basename(candidate) === basename(file!),
        )) {
          if (Date.now() >= deadline) break;
          const notes = await crashCommand(
            join(tools!, 'llvm-readelf'),
            ['--notes', path],
            { timeoutMs: 1000 },
            signal,
          );
          if (/Build ID: ([0-9a-f]+)/i.exec(notes ?? '')?.[1]?.toLowerCase() === id) {
            binary = path;
            break;
          }
        }
        byId.set(id, binary ?? null);
      }
      const binary = byId.get(id);
      if (!binary) continue;
      const output = await crashCommand(
        join(tools, 'llvm-symbolizer'),
        ['--no-inlines', '--demangle', `--obj=${binary}`, `0x${address}`],
        { timeoutMs: 1000 },
        signal,
      );
      const [fn, location] = output?.split('\n') ?? [];
      const match = /^(.*):(\d+):(\d+)$/.exec(location ?? '');
      if (fn && fn !== '??' && match && match[1] !== '??' && Number(match[2]) > 0) {
        stack[index] = { fn, file: match[1]!, line: Number(match[2]), column: Number(match[3]) };
      }
    }
  }
  const summary = record.msg
    .split('\n')
    .filter((line) => /Native crash|signal \d+|Abort message:|^pid:/.test(line))
    .join('\n');
  return {
    ...record,
    msg: summary,
    stack,
    symbolicationNote: stack.some((frame) => !frame.line)
      ? 'Native symbols are partial: unresolved frames retain crash-buffer symbols/addresses. Full captured report: stim logs --source device --json.'
      : undefined,
  };
}

export async function simulatorConsolePaths(
  target: Pick<CrashTarget, 'deviceId' | 'appId' | 'since'>,
  prepare = false,
  remote = false,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string } | undefined> {
  if (remote) return undefined;
  const container = await crashCommand(
    'xcrun',
    ['simctl', 'get_app_container', target.deviceId, target.appId, 'data'],
    { timeoutMs: 2000 },
    signal,
  );
  if (!container?.startsWith('/')) return undefined;
  const directory = join(container, 'Library/Caches/Stim');
  const key = createHash('sha256')
    .update(JSON.stringify([target.deviceId, target.appId, target.since]))
    .digest('hex');
  const paths = { stdout: join(directory, `launch-${key}.stdout`), stderr: join(directory, `launch-${key}.stderr`) };
  if (prepare) {
    try {
      await mkdir(directory, { recursive: true });
      for (const path of Object.values(paths)) await writeFile(path, '', { flag: 'wx', signal });
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }
  signal?.throwIfAborted();
  return paths;
}

async function simulatorFatalConsole(
  target: CrashTarget,
  signal?: AbortSignal,
): Promise<{ records: NdjsonRecord[]; panics: string[] }> {
  const paths = await simulatorConsolePaths(target, false, false, signal);
  const records: NdjsonRecord[] = [];
  const panics: string[] = [];
  for (const path of Object.values(paths ?? {})) {
    signal?.throwIfAborted();
    try {
      const info = await stat(path);
      if (info.size > 8 * 1024 * 1024) continue;
      if (target.until !== undefined && info.mtimeMs > target.until) continue;
      const text = await readFile(path, { encoding: 'utf8', signal });
      panics.push(...rustPanics(text));
      const fatal = text.split('\n').filter((line) => deviceConsoleLevel(line) === 'fatal');
      if (!fatal.length) continue;
      records.push({
        ts: Math.max(target.since + 1, info.mtimeMs),
        src: 'device',
        platform: 'ios',
        level: 'fatal',
        event: 'native_crash',
        appId: target.appId,
        deviceId: target.deviceId,
        incident: basename(path),
        pid: Number(/\[(\d+):\d+\]/.exec(text)?.[1]) || undefined,
        msg: fatal.join('\n'),
        rawReport: text,
        symbolicationNote: `Captured app stderr; the full operating system crash report is not available yet. ${IOS_CRASH_REPORT_RETRY}`,
      });
    } catch {}
  }
  signal?.throwIfAborted();
  return { records, panics };
}

function withRustPanics(reports: NdjsonRecord[], panics: readonly string[]): NdjsonRecord[] {
  const [newest, ...older] = reports;
  if (!newest || !panics.length || !/^Native crash: [^\n]*\bSIGABRT\b/.test(String(newest.msg))) return reports;
  return [{ ...newest, msg: `${String(newest.msg)}\n${panics.join('\n')}` }, ...older];
}

interface AndroidAnrKill {
  reason: string | null;
  pid: number;
  ts: number;
  deviceTs: number;
}

/**
 * Finds ActivityManager killing the target app's main process for an ANR, with the reason its ANR report gave, and the
 * pid the app was last started with. Android logs an ANR kill as `bg anr`, or as a plain kill of the PID its `ANR in`
 * report named.
 */
export function parseAndroidAnrKills(
  text: string,
  target: Pick<CrashTarget, 'appId' | 'since'>,
  clockOffsetMs: number,
): { kills: AndroidAnrKill[]; startedPid: number | null } {
  let startedPid: string | null = null;
  let anrPid: string | null = null;
  let inAppAnr = false;
  let reason: string | null = null;
  const kills: AndroidAnrKill[] = [];
  for (const line of text.split('\n')) {
    const record = parseLogcatLine(line, { clockOffsetMs });
    if (!record || Number(record.ts) < target.since) continue;
    const msg = record.msg ?? '';
    const start = /^Start proc (\d+):([^/\s]+)\//.exec(msg);
    const anr = /^ANR in (\S+)/.exec(msg);
    const kill = /^Killing (\d+):([^/\s]+)\/\S+ \(adj -?\d+\): (.*)$/.exec(msg);
    if (start?.[2] === target.appId) {
      startedPid = start[1] ?? null;
      anrPid = reason = null;
    } else if (anr) {
      inAppAnr = anr[1] === target.appId;
      if (inAppAnr) anrPid = reason = null;
    } else if (inAppAnr && msg.startsWith('PID: ')) {
      anrPid = msg.slice('PID: '.length).trim();
    } else if (inAppAnr && msg.startsWith('Reason: ')) {
      reason = msg.slice('Reason: '.length).trim() || null;
    } else if (
      kill?.[2] === target.appId &&
      kill[1] === startedPid &&
      (kill[1] === anrPid || /\banr\b/i.test(kill[3] ?? ''))
    ) {
      kills.push({ reason, pid: Number(kill[1]), ts: Number(record.ts), deviceTs: Number(record.deviceTs) });
    }
  }
  return { kills, startedPid: startedPid === null ? null : Number(startedPid) };
}

/** Finds an ANR kill of the target app's most recently started main process. */
export function parseAndroidAnrKill(
  text: string,
  target: Pick<CrashTarget, 'appId' | 'since'>,
  clockOffsetMs: number,
): AndroidAnrKill | null {
  const { kills, startedPid } = parseAndroidAnrKills(text, target, clockOffsetMs);
  const last = kills.at(-1);
  return last && last.pid === startedPid ? last : null;
}

async function readActivityManagerLog(
  deviceId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return await crashCommand(
      'adb',
      ['-s', deviceId, 'logcat', '-b', 'system', '-d', '-v', 'time,epoch', '-s', 'ActivityManager'],
      { timeoutMs, cwd: androidToolCwd() },
      signal,
    );
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export async function readAndroidAnrKill(
  target: Pick<CrashTarget, 'deviceId' | 'appId' | 'since'>,
  clockOffsetMs: number,
  signal?: AbortSignal,
): Promise<AndroidAnrKill | null> {
  const text = await readActivityManagerLog(target.deviceId, 10000, signal);
  return text ? parseAndroidAnrKill(text, target, clockOffsetMs) : null;
}

/** Stores an ANR kill as an `anr_kill` record, once per device, kill time and pid. */
export async function recordAndroidAnrKill(
  kill: AndroidAnrKill,
  target: Pick<CrashTarget, 'slot' | 'deviceId' | 'appId'>,
  logsDir: string,
  signal?: AbortSignal,
): Promise<void> {
  const slot = target.slot && target.slot !== 'default' ? target.slot : undefined;
  const record: NdjsonRecord = {
    ts: kill.ts,
    deviceTs: kill.deviceTs,
    pid: kill.pid,
    src: 'device',
    platform: 'android',
    level: 'fatal',
    event: 'anr_kill',
    appId: target.appId,
    deviceId: target.deviceId,
    ...(slot ? { slot } : {}),
    msg: `Android killed ${target.appId} for not responding (ANR)${kill.reason ? `\nReason: ${kill.reason}` : ''}`,
  };
  const key = createHash('sha256')
    .update(JSON.stringify(['anr', slot, target.deviceId, kill.deviceTs, kill.pid]))
    .digest('hex');
  try {
    await writeDiagnosticOnceAsync(
      join(logsDir, `${NATIVE_CRASH_LOG_PREFIX}${key}.ndjson`),
      `${JSON.stringify(record)}\n`,
      signal,
    );
  } catch {}
}

async function captureAndroidAnrKill(
  target: CrashTarget,
  clockOffsetMs: number,
  logsDir: string,
  signal?: AbortSignal,
): Promise<void> {
  const text = await readActivityManagerLog(target.deviceId, 3000, signal);
  for (const kill of text ? parseAndroidAnrKills(text, target, clockOffsetMs).kills : [])
    await recordAndroidAnrKill(kill, target, logsDir, signal);
}

export async function androidCrashClockOffset(deviceId: string, signal?: AbortSignal): Promise<number | null> {
  const before = Date.now();
  const clock = (
    await crashCommand(
      'adb',
      ['-s', deviceId, 'shell', 'date', '+%s%3N'],
      { timeoutMs: 1000, cwd: androidToolCwd() },
      signal,
    )
  )?.trim();
  const after = Date.now();
  if (!/^\d{13}$/.test(clock ?? '') || after < before || after - before > 1000) return null;
  return Math.round((before + after) / 2) - Number(clock);
}

/** Reads only iOS reports attributable to the requested app, simulator and capture window. */
export async function readIosCrashReports(
  target: CrashTarget,
  deadline: number,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NdjsonRecord[]> {
  const directory = join(env.HOME || homedir(), 'Library/Logs/DiagnosticReports');
  const reports: { path: string; time: number }[] = [];
  for (const name of await readdir(directory)) {
    signal?.throwIfAborted();
    if (!name.endsWith('.ips')) continue;
    const path = join(directory, name);
    const time = (await stat(path)).mtimeMs;
    if (time >= target.since) reports.push({ path, time });
  }
  reports.sort((a, b) => b.time - a.time);
  const nativeReports: NdjsonRecord[] = [];
  for (const { path } of reports.slice(0, 50)) {
    if (Date.now() >= deadline) break;
    if ((await stat(path)).size > 8 * 1024 * 1024) continue;
    const parsed = parseIosCrash(await readFile(path, { encoding: 'utf8', signal }), target);
    if (parsed)
      nativeReports.push(await symbolicateIos(parsed.record, parsed.report, target.appPath, deadline, signal));
  }
  return nativeReports;
}

/** Reads platform crash evidence without starting, stopping or modifying a device. */
export async function captureNativeCrashes(
  target: CrashTarget,
  logsDir: string,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NdjsonRecord[]> {
  signal?.throwIfAborted();
  let records: NdjsonRecord[] = [];
  try {
    if (target.platform === 'ios' && !target.physical && process.platform === 'darwin') {
      const deadline = Date.now() + 4000;
      const console = await simulatorFatalConsole(target, signal);
      records = console.records;
      const nativeReports = await readIosCrashReports(target, deadline, signal, env);
      if (nativeReports.length) records = withRustPanics(nativeReports, console.panics);
    } else if (target.platform === 'android') {
      const offset =
        target.clockOffsetMs === undefined
          ? await androidCrashClockOffset(target.deviceId, signal)
          : target.clockOffsetMs;
      if (offset === null) return [];
      const text = await crashCommand(
        'adb',
        ['-s', target.deviceId, 'logcat', '-b', 'crash', '-d', '-v', 'time,epoch', '-t', '2000'],
        { timeoutMs: 3000, cwd: androidToolCwd() },
        signal,
      );
      const deadline = Date.now() + 4000;
      if (text) {
        for (const record of parseAndroidCrashes(text, target, offset))
          records.push(await symbolicateAndroid(record, target.root, deadline, signal, env));
      }
    }
  } catch {}
  signal?.throwIfAborted();
  for (const record of records) {
    if (target.slot && target.slot !== 'default') record.slot = target.slot;
    try {
      const key = createHash('sha256')
        .update(JSON.stringify([record.slot, record.deviceId, record.incident ?? record.deviceTs, record.rawReport]))
        .digest('hex');
      await writeDiagnosticOnceAsync(
        join(logsDir, `${NATIVE_CRASH_LOG_PREFIX}${key}.ndjson`),
        `${JSON.stringify(record)}\n`,
        signal,
      );
    } catch {}
  }
  signal?.throwIfAborted();
  return records;
}

export async function printNativeCrashReport(
  target: CrashTarget,
  logsDir: string,
  emit: (line: string) => void,
  remote: boolean,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<NdjsonRecord[]> {
  if (remote) return [];
  const crashes = await captureNativeCrashes(target, logsDir, signal, env);
  for (const line of launchErrorPreview(crashes, target.root)) emit(line);
  return crashes;
}

/**
 * Captures current launch crashes, and Android ANR kills when `anrKills` is set. Supplying attempts skips the timeline
 * read and returns an empty array.
 */
export async function captureWorkspaceCrashes(
  root: string,
  logsDir: string,
  attempts?: NdjsonRecord[],
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  anrKills = false,
): Promise<NdjsonRecord[]> {
  signal?.throwIfAborted();
  const timeline =
    attempts === undefined ? readLogRecords(logsDir, (name) => !name.startsWith(NATIVE_CRASH_LOG_PREFIX)) : [];
  const launchAttempts = attempts ?? timeline.filter((record) => record.event === 'launch_attempt');
  const launches = readWorkspaceLaunches(root);
  const latest = new Map<string, NdjsonRecord>();
  for (const attempt of launchAttempts) {
    if (attempt.platform === 'ios' || attempt.platform === 'android')
      latest.set(deviceSlotKey(attempt.platform, String(attempt.slot ?? 'default')), attempt);
  }
  for (const [key, attempt] of latest) {
    signal?.throwIfAborted();
    const platform = attempt.platform as 'ios' | 'android';
    const slot = String(attempt.slot ?? 'default');
    try {
      if (!attempt || attempt.remote) continue;
      const { deviceId, appId } = attempt;
      const since = attempt.ts;
      const until = Date.now();
      if (
        typeof deviceId !== 'string' ||
        typeof appId !== 'string' ||
        typeof since !== 'number' ||
        !Number.isFinite(since)
      )
        continue;
      if (attempt.physical) {
        const holder = fileLeaseIo.readHolder(root)[key];
        const lease = parseLease(fileLeaseIo.readLease(deviceLeasePath(platform, deviceId)));
        if (
          holder?.id !== deviceId ||
          !lease ||
          lease.platform !== platform ||
          lease.id !== deviceId ||
          lease.holder !== root ||
          lease.token !== holder.token ||
          Date.parse(lease.expiresAt) <= until ||
          !lease.grantedAt ||
          !Number.isFinite(Date.parse(lease.grantedAt)) ||
          Date.parse(lease.grantedAt) > since
        )
          continue;
      } else {
        const launch = launches[key];
        if (
          !launch ||
          launch.deviceId !== deviceId ||
          launch.appId !== appId ||
          Date.parse(launch.launchedAt) !== since
        )
          continue;
        const configured = deviceSlotPlatforms(getProject(root), slot)?.[platform];
        if (!configured?.owned) continue;
        if (platform === 'ios' && configured.deviceUdid !== deviceId) continue;
        if (platform === 'android') {
          if (!configured.avdName) continue;
          const name = await crashCommand(
            'adb',
            ['-s', deviceId, 'emu', 'avd', 'name'],
            {
              timeoutMs: 2000,
              cwd: androidToolCwd(),
            },
            signal,
          );
          if (name?.split('\n')[0]?.trim() !== configured.avdName) continue;
        }
      }
      const clockOffsetMs = platform === 'android' ? await androidCrashClockOffset(deviceId, signal) : undefined;
      const target: CrashTarget = {
        root,
        slot,
        platform,
        deviceId,
        appId,
        since: Number(since),
        until,
        physical: attempt?.physical === true,
        appPath: (attempt?.appPath ?? readWorkspaceState(root)?.lastBuild?.appPath) as string | undefined,
        clockOffsetMs,
      };
      await captureNativeCrashes(target, logsDir, signal, env);
      if (anrKills && typeof clockOffsetMs === 'number')
        await captureAndroidAnrKill(target, clockOffsetMs, logsDir, signal);
    } catch {}
  }
  signal?.throwIfAborted();
  return attempts === undefined ? readLogTimeline(logsDir, timeline) : [];
}

async function crashCommand(
  file: string,
  args: string[],
  options: ExecOptions,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  let cancel: (() => void) | undefined;
  try {
    const result = await getExecutor().runFileQuietAsync(file, args, {
      ...options,
      ...(signal
        ? {
            onSpawn(child) {
              cancel = () => {
                child.kill('SIGKILL');
              };
              signal.addEventListener('abort', cancel, { once: true });
              if (signal.aborted) cancel();
            },
          }
        : {}),
    });
    signal?.throwIfAborted();
    return result;
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}
