import { formatDuration, isAppLaunchError } from '../command-output.ts';
import { cancellableSleep } from '../cancellation.ts';
import { join } from 'node:path';
import { getExecutor, type Executor } from '../exec.ts';
import { createNdjsonTail, readNdjsonGenerations, type NdjsonRecord } from '../ndjson.ts';
import { DEV_MENU_LAUNCH_ARGS } from '../stimd/logs/ios-device.ts';
import { APP_READINESS_TIMEOUT_MS, appReadinessSignal, type AppReadiness } from './app-readiness.ts';
import { ANDROID_DISABLE_AUTO_LAUNCH_EXTRA, androidAppProcess, deviceShellArg } from './app-install.ts';
import { ownBuildRecords } from '../stimd/metro/injected.ts';
import { MODE_REPACK } from '../stimd/metro/state.ts';

export interface ManifestFailure {
  elapsedMs?: number;
  statusCode?: number;
}

export type VerifyLaunchResult = {
  verified: boolean;
  record?: NdjsonRecord;
  errors?: NdjsonRecord[];
  fatal?: boolean;
  processAlive?: boolean | null;
  timedOut?: boolean;
  requested?: boolean;
  unattributed?: boolean;
  manifestFailure?: ManifestFailure;
  /** Error-level Re.Pack output of the compile that produced the delivered bundle. */
  compileErrors?: NdjsonRecord[];
  mode: string | null;
  waitedMs: number;
  readiness?: AppReadiness;
  jsRunning?: true;
};

export const RELEASE_VERIFY_WAIT_MS = 1000;
export const ANDROID_PROCESS_APPEAR_MS = 10_000;

export type ReleaseVerifyResult = {
  verified: boolean;
  reason?: 'no-pid' | 'exited' | 'probe-failed';
  waitedMs: number;
};

export async function verifyReleaseLaunch({
  pid,
  waitMs = RELEASE_VERIFY_WAIT_MS,
  alive = isProcessAlive,
  now = Date.now,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
}: {
  pid?: number | null;
  waitMs?: number;
  alive?: (pid: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<ReleaseVerifyResult> {
  const startedAt = now();
  if (!pid) return { verified: false, reason: 'no-pid', waitedMs: 0 };
  await sleep(Math.max(0, waitMs));
  const waitedMs = now() - startedAt;
  return alive(pid) ? { verified: true, waitedMs } : { verified: false, reason: 'exited', waitedMs };
}

export async function verifyAndroidReleaseLaunch({
  serial,
  packageName,
  waitMs = RELEASE_VERIFY_WAIT_MS,
  exec = null,
  now = Date.now,
  signal,
  sleep = (ms: number) => cancellableSleep(ms, { signal, what: 'launch readiness check' }),
}: {
  serial: string;
  packageName: string;
  waitMs?: number;
  exec?: Executor | null;
  now?: () => number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<ReleaseVerifyResult & { pid?: number | null }> {
  const e = exec || getExecutor();
  const startedAt = now();
  await sleep(Math.max(0, waitMs));
  let latePid: number | null = null;
  for (let firstProbe = true; ; firstProbe = false) {
    const running = await androidAppProcess(serial, packageName, { exec: e });
    const waitedMs = now() - startedAt;
    if (running.state === 'unknown') return { verified: false, reason: 'probe-failed', waitedMs };
    if (running.state === 'running' && (firstProbe || running.pid === latePid))
      return { verified: true, waitedMs, pid: running.pid };
    if (latePid !== null || (running.state !== 'running' && waitedMs + VERIFY_POLL_MS > ANDROID_PROCESS_APPEAR_MS))
      return { verified: false, reason: 'exited', waitedMs, pid: null };
    if (running.state === 'running') latePid = running.pid;
    await sleep(VERIFY_POLL_MS);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export const LAUNCH_UNVERIFIED = 'unverified';

export const LAUNCH_BUNDLING = 'bundling';

export const LAUNCH_FATAL = 'fatal';

export const VERIFY_TIMEOUT_MS = 20000;
export const MANIFEST_GRACE_MS = 15000;
export const MANIFEST_VERIFY_TIMEOUT_MS = 60000;
const STABILITY_WINDOW_MS = 3000;
export const COVERAGE_BUDGET_MS = 16_000;
const VERIFY_POLL_MS = 500;
const DEVICE_LOG_LAG_LIMIT_MS = 10_000;

const BUNDLE_EVENTS = new Set([
  'bundle_build_started',
  'bundle_build_done',
  'bundle_build_failed',
  'bundling_error',
  'transformer_error',
  'bundle_response_started',
  'bundle_response_finished',
  'bundle_response_failed',
]);

export function isBundleProof(
  record: unknown,
  since: number | string = 0,
  platform: 'ios' | 'android' | null = null,
): boolean {
  if (!record || typeof record !== 'object') return false;
  const rec = record as NdjsonRecord;
  const ts = Number(rec.ts);
  if (!Number.isFinite(ts) || ts < Number(since || 0)) return false;
  if (platform && recordPlatform(rec) !== platform) return false;
  if (typeof rec.event === 'string' && BUNDLE_EVENTS.has(rec.event)) return true;
  if (rec.src === 'metro' && typeof rec.msg === 'string' && expoBundleLine(rec.msg)) return true;
  return false;
}

const BUNDLE_URL_PATH = /\.bundle\b|\/_expo\/|expo-development-client/i;

export function isBundleRequestProof(
  record: unknown,
  since: number | string = 0,
  port: number | string | null = null,
  platform: 'ios' | 'android' | null = null,
): boolean {
  if (!record || typeof record !== 'object' || !port) return false;
  const rec = record as NdjsonRecord;
  const ts = Number(rec.ts);
  if (!Number.isFinite(ts) || ts < Number(since || 0)) return false;
  if (typeof rec.msg !== 'string') return false;
  if (rec.level === 'error' || rec.level === 'fatal') return false;
  const sourcePlatform = recordPlatform(rec);
  if (platform && sourcePlatform && sourcePlatform !== platform) return false;
  const digits = String(port).replace(/[^0-9]/g, '');
  if (!digits) return false;
  if (!new RegExp(`:${digits}\\b`).test(rec.msg)) return false;
  return BUNDLE_URL_PATH.test(rec.msg);
}

const JS_RUNNING = /^Running "[^"]*"/;

function isJsRunning(record: NdjsonRecord, platform: 'ios' | 'android' | null): boolean {
  return (
    record.src === 'device' &&
    record.platform === platform &&
    (record.level === 'info' || record.level === 'debug') &&
    typeof record.msg === 'string' &&
    JS_RUNNING.test(record.msg)
  );
}

function jsRunningSince(
  signals: NdjsonRecord[],
  since: number | null,
  runtimeWaiting: boolean,
  platform: 'ios' | 'android' | null,
): number | null {
  if (since === null || runtimeWaiting) return null;
  const running = signals.find((record) => Number(record.ts) >= since && isJsRunning(record, platform));
  return running ? Number(running.ts) : null;
}

function jsRunningFields(jsRunningAt: number | null): { jsRunning?: true } {
  return jsRunningAt === null ? {} : { jsRunning: true };
}

function expoBundleLine(msg: string) {
  return /\bBundl(?:ing|ed)\b/.test(msg);
}

function createCrashProbe({
  firstAt,
  everyMs,
  now,
  run,
}: {
  firstAt: number;
  everyMs: number;
  now: () => number;
  run: () => Promise<VerifyLaunchResult | null>;
}): {
  readonly pending: Promise<void> | null;
  poll(): VerifyLaunchResult | null;
  settle(): Promise<VerifyLaunchResult | null>;
} {
  let nextAt = firstAt;
  let pending: Promise<void> | null = null;
  let outcome: { result: VerifyLaunchResult | null } | { error: unknown } | null = null;
  const consume = (): VerifyLaunchResult | null => {
    const done = outcome;
    if (!done) return null;
    pending = null;
    outcome = null;
    if ('error' in done) throw done.error;
    return done.result;
  };
  return {
    get pending() {
      return pending;
    },
    poll() {
      const found = consume();
      if (found) return found;
      if (!pending && now() >= nextAt) {
        nextAt = now() + everyMs;
        pending = (async () => {
          try {
            outcome = { result: await run() };
          } catch (error) {
            outcome = { error };
          }
        })();
      }
      return null;
    },
    async settle() {
      await pending;
      return consume();
    },
  };
}

async function nativeLaunchFailure({
  readCrashes,
  since,
  platform,
  processAlive,
  mode,
  waitedMs,
}: {
  readCrashes: (() => NdjsonRecord[] | Promise<NdjsonRecord[]>) | null;
  since: number | string | undefined;
  platform: 'ios' | 'android' | null;
  processAlive: (() => boolean | null | Promise<boolean | null>) | null;
  mode: string | null;
  waitedMs: number;
}): Promise<VerifyLaunchResult | null> {
  if (!readCrashes) return null;
  const crashes = (await readCrashes()).filter(
    (record) =>
      record.event === 'native_crash' && after(record, since) && recordCouldBelongToPlatform(record, platform),
  );
  return crashes.length
    ? { verified: false, fatal: true, errors: crashes, processAlive: (await processAlive?.()) ?? null, mode, waitedMs }
    : null;
}

function manifestDeadline(
  records: NdjsonRecord[],
  { startedAt, timeoutMs }: { startedAt: number; timeoutMs: number },
): number {
  const base = startedAt + timeoutMs;
  const open = new Set<unknown>();
  let servedAt: number | null = null;
  for (const record of records.toSorted((a, b) => Number(a.ts) - Number(b.ts))) {
    if (record.event === 'manifest_request_started') {
      open.add(record.requestId);
    } else {
      open.delete(record.requestId);
      if (record.event === 'manifest_request_finished') servedAt = Number(record.ts);
    }
  }
  const cap = startedAt + Math.max(timeoutMs, MANIFEST_VERIFY_TIMEOUT_MS);
  if (open.size > 0) return cap;
  return servedAt === null ? base : Math.min(cap, Math.max(base, servedAt + MANIFEST_GRACE_MS));
}

function latestManifestFailure(records: NdjsonRecord[]): ManifestFailure | undefined {
  const starts = new Map<unknown, number>();
  let failure: ManifestFailure | undefined;
  for (const record of records.toSorted((a, b) => Number(a.ts) - Number(b.ts))) {
    const ts = Number(record.ts);
    if (!Number.isFinite(ts)) continue;
    if (record.event === 'manifest_request_started') {
      starts.set(record.requestId, ts);
    } else if (record.event === 'manifest_request_failed') {
      const startedAt = starts.get(record.requestId);
      starts.delete(record.requestId);
      const statusCode =
        typeof record.statusCode === 'number' && Number.isFinite(record.statusCode) && record.statusCode >= 400
          ? record.statusCode
          : undefined;
      failure = {
        ...(startedAt !== undefined ? { elapsedMs: Math.max(0, ts - startedAt) } : {}),
        ...(statusCode !== undefined ? { statusCode } : {}),
      };
    } else if (record.event === 'manifest_request_finished') {
      starts.delete(record.requestId);
      failure = undefined;
    }
  }
  return failure;
}

export async function verifyLaunch({
  slot,
  appPid,
  platformShared,
  logsDir,
  since,
  metroPort = null,
  platform = null,
  mode = null,
  requireBundleResponse,
  timeoutMs = VERIFY_TIMEOUT_MS,
  stabilityMs = STABILITY_WINDOW_MS,
  pollMs = VERIFY_POLL_MS,
  readRecords = null,
  readDeviceRecords = null,
  deviceStreamId,
  readClientRecords = null,
  readNativeCrashes = null,
  processAlive = null,
  onReadinessPending = null,
  onActivity,
  deviceLogsThrough,
  now = Date.now,
  signal,
  sleep = (ms: number) => cancellableSleep(ms, { signal, what: 'launch readiness check' }),
}: {
  slot?: string;
  appPid?: number | null;
  platformShared?: boolean;
  logsDir?: string;
  since?: number | string;
  metroPort?: number | string | null;
  platform?: 'ios' | 'android' | null;
  mode?: string | null;
  requireBundleResponse?: boolean;
  timeoutMs?: number;
  stabilityMs?: number;
  pollMs?: number;
  readRecords?: (() => NdjsonRecord[]) | null;
  readDeviceRecords?: (() => NdjsonRecord[]) | null;
  deviceStreamId?: string | null;
  readClientRecords?: (() => NdjsonRecord[]) | null;
  readNativeCrashes?: (() => NdjsonRecord[] | Promise<NdjsonRecord[]>) | null;
  processAlive?: (() => boolean | null | Promise<boolean | null>) | null;
  onReadinessPending?: (() => void) | null;
  /**
   * Called when what the launch waits on changes: `bundling` from the app's bundle request (`bundle_response_started`)
   * until Metro delivered the bundle, `waiting-ready` once the app reports its readiness pending, null in between. `at` is the evidence's
   * record time.
   */
  onActivity?: ((name: 'bundling' | 'waiting-ready' | null, at: number) => void) | null;
  /**
   * The time through which the device records are complete, for a device log copied from another machine. The
   * stability and readiness windows end only once the copy covers them, or `DEVICE_LOG_LAG_LIMIT_MS` after they end.
   */
  deviceLogsThrough?: (() => number | null) | null;
  now?: () => number;
  /** Rejects the wait with STIM_CANCELLED once aborted. Ignored when `sleep` is passed. */
  signal?: AbortSignal;
  sleep?: ((ms: number) => Promise<unknown>) & {
    coverage?: () => 'pending' | 'covered' | 'failed';
    coverThrough?: (at: number) => void;
    close?: () => void;
  };
} = {}): Promise<VerifyLaunchResult> {
  const delivered = (record: NdjsonRecord) => deliveryOwner(record, { slot, appPid, platformShared }) === 'this';
  const read = readRecords || tailNdjson(logsDir, 'metro.ndjson');
  const readDevice = readDeviceRecords || tailNdjson(logsDir, 'device.ndjson');
  const readClient = readClientRecords || tailNdjson(logsDir, 'client.ndjson');
  const deviceNow = () => {
    const at = now();
    return deviceLogsThrough
      ? Math.max(Math.min(at, deviceLogsThrough() ?? -Infinity), at - DEVICE_LOG_LAG_LIMIT_MS)
      : at;
  };
  const startedAt = now();
  const baseTimeoutMs = Math.max(0, timeoutMs);
  let bundleDeadline = startedAt + baseTimeoutMs;
  let proof: NdjsonRecord | null = null;
  let activity: NdjsonRecord | null = null;
  let stabilityDeadline: number | null = null;
  let pendingAt: number | null = null;
  let deliveryId: string | null = null;
  let runtimeLoadingAt: number | null = null;
  let runtimeStartedAt: number | null = null;
  const crashProbe = createCrashProbe({
    firstAt: startedAt + 1000,
    everyMs: 2000,
    now,
    run: () =>
      nativeLaunchFailure({ readCrashes: readNativeCrashes, since, platform, processAlive, mode, waitedMs: 0 }),
  });
  let bundlingAt: NdjsonRecord | null = null;
  let reported: 'bundling' | 'waiting-ready' | null = null;
  let coverageCandidate: string | null = null;
  let rereadPastDeadline = false;
  const readCoverage = (coveredWhenRead: boolean, deadline: number) => {
    const proven = sleep.coverage?.();
    if (proven !== 'covered' || coveredWhenRead) return proven;
    if (rereadPastDeadline || now() < deadline) return 'pending';
    rereadPastDeadline = true;
    return 'reread';
  };
  let coveredRest: string | null = null;
  let coveredHorizon = -Infinity;
  const coverWindow = (windowEnd: number, rest: string) => {
    const candidate = `${windowEnd}:${rest}`;
    if (candidate === coverageCandidate) return;
    const covered = coverageCandidate !== null && rest === coveredRest && windowEnd <= coveredHorizon;
    coverageCandidate = candidate;
    coveredRest = rest;
    if (covered) return;
    coveredHorizon = now();
    sleep.coverThrough?.(coveredHorizon);
  };
  const report = (name: typeof reported, at: number) => {
    if (name === reported) return;
    reported = name;
    onActivity?.(name, at);
  };
  const loop = async (): Promise<VerifyLaunchResult> => {
    if (sleep.coverage) await sleep(0);
    while (true) {
      const allMetroRecords = read();
      const metroRecords = allMetroRecords.filter((record) => after(record, since));
      const bundleRecords = metroRecords.filter(
        (record) =>
          (!requireBundleResponse || String(record.event).startsWith('bundle_response_')) && delivered(record),
      );
      const coveredWhenRead = sleep.coverage?.() === 'covered';
      const deviceRecords = readDevice().filter(
        (record) =>
          after(record, since) &&
          (slot === undefined || (record.slot ?? 'default') === slot) &&
          (deviceStreamId === undefined || (deviceStreamId !== null && record.streamId === deviceStreamId)),
      );
      const clientRecords = readClient().filter((record) => after(record, since) && !platformShared);
      const manifestRecords = metroRecords.filter(
        (record) => String(record.event).startsWith('manifest_request_') && (!platform || record.platform === platform),
      );
      bundleDeadline = manifestDeadline(manifestRecords, { startedAt, timeoutMs: baseTimeoutMs });
      const crash = crashProbe.poll();
      if (crash) return { ...crash, waitedMs: now() - startedAt };
      if (deliveryId === null) {
        const request = bundleRecords.find(
          (record) =>
            record.event === 'bundle_response_started' &&
            typeof record.requestId === 'string' &&
            isBundleProof(record, since, platform),
        );
        if (request) {
          deliveryId = request.requestId as string;
          bundlingAt = request;
          proof = null;
          stabilityDeadline = null;
        }
      }
      for (const record of bundleRecords) {
        if (isBundleProof(record, since, platform)) activity = record;
        const completed =
          deliveryId === null
            ? isBundleReadyProof(record, since, platform)
            : record.event === 'bundle_response_finished' &&
              record.requestId === deliveryId &&
              isBundleProof(record, since, platform);
        if (!proof && completed) {
          proof = record;
          stabilityDeadline = Number(record.ts) + Math.max(0, stabilityMs);
        }
      }
      const signals = deviceRecords
        .filter((record) => Number(record.ts) <= now())
        .toSorted((a, b) => Number(a.ts) - Number(b.ts));
      if (platform === 'android' && runtimeLoadingAt === null) {
        // ReactHostImpl's Loading JS Bundle state precedes asynchronous ReactInstance.loadJSBundle evaluation.
        const loading = signals.find(
          (record) =>
            record.src === 'device' &&
            record.platform === 'android' &&
            /^(?:unknown:)?BridgelessReact\(\d+\)$/.test(String(record.proc)) &&
            /^ReactHost\{\d+\}\.getOrCreateReactInstanceTask\(\): Loading JS Bundle$/.test(String(record.msg)) &&
            (stabilityDeadline === null || Number(record.ts) <= stabilityDeadline),
        );
        if (loading) runtimeLoadingAt = Number(loading.ts);
      }
      if (runtimeLoadingAt !== null && runtimeStartedAt === null) {
        const executing = signals.find(
          (record) =>
            record.src === 'device' &&
            record.platform === 'android' &&
            Number(record.ts) >= runtimeLoadingAt! &&
            (/^ReactNativeJS\(\d+\)$/.test(String(record.proc)) || appReadinessSignal(record, platform) !== null),
        );
        if (executing) runtimeStartedAt = Number(executing.ts);
      }
      const runtimeWaiting = runtimeLoadingAt !== null && runtimeStartedAt === null;
      const completedAt = proof ? Math.max(Number(proof.ts), runtimeStartedAt ?? 0) : null;
      if (completedAt !== null) stabilityDeadline = completedAt + Math.max(0, stabilityMs);
      const jsRunningAt = jsRunningSince(signals, completedAt, runtimeWaiting, platform);
      const windowEnd = jsRunningAt !== null ? jsRunningAt + Math.max(0, stabilityMs) : stabilityDeadline;
      const readinessDeadline = completedAt !== null ? completedAt + APP_READINESS_TIMEOUT_MS : bundleDeadline;
      if (windowEnd !== null && deviceNow() >= windowEnd) sleep.coverThrough?.(windowEnd);
      if (pendingAt === null) {
        const pending = signals.find(
          (record) =>
            appReadinessSignal(record, platform) === 'pending' &&
            (runtimeWaiting || windowEnd === null || Number(record.ts) <= windowEnd),
        );
        if (pending) {
          pendingAt = Number(pending.ts);
          onReadinessPending?.();
        }
      }
      report(...launchActivity(pendingAt, proof, bundlingAt));
      const ready =
        pendingAt !== null &&
        signals.some(
          (record) =>
            Number(record.ts) >= pendingAt! &&
            Number(record.ts) <= readinessDeadline &&
            appReadinessSignal(record, platform) === 'ready',
        );
      const bundleErrors = bundleRecords.filter(
        (record) =>
          isFatalLaunchError(record, platform) ||
          (deliveryId !== null &&
            record.event === 'bundle_response_failed' &&
            record.requestId === deliveryId &&
            isBundleProof(record, since, platform)),
      );
      if (bundleErrors.length) {
        const alive = processAlive ? await processAlive() : null;
        const fatalRecord = bundleErrors[bundleErrors.length - 1];
        const fatalAt = Number(fatalRecord?.ts ?? since ?? 0);
        const errors = metroRecords.filter(
          (record) =>
            after(record, fatalAt) && recordCouldBelongToPlatform(record, platform) && isLaunchError(record, platform),
        );
        return {
          verified: false,
          fatal: true,
          errors,
          processAlive: alive,
          record: fatalRecord,
          mode,
          waitedMs: now() - startedAt,
          ...(pendingAt !== null ? { readiness: 'error' as const } : {}),
        };
      }

      if (proof && windowEnd !== null && (pendingAt !== null || deviceNow() >= windowEnd)) {
        const errorSince = pendingAt === null ? Number(proof.ts ?? since ?? 0) : Number(since ?? 0);
        const errors = [
          ...metroRecords.filter(
            (record) => after(record, errorSince) && recordCouldBelongToPlatform(record, platform),
          ),
          ...deviceRecords.filter(
            (record) => after(record, errorSince) && recordCouldBelongToPlatform(record, platform),
          ),
          ...clientRecords.filter(
            (record) => after(record, errorSince) && recordCouldBelongToPlatform(record, platform),
          ),
        ].filter((record) => isLaunchError(record, platform));
        const alive = processAlive ? await processAlive() : null;
        const waitedMs = now() - startedAt;
        if (alive === false) {
          return {
            verified: false,
            fatal: true,
            errors,
            processAlive: alive,
            record: proof,
            mode,
            waitedMs,
            ...(pendingAt !== null ? { readiness: 'error' as const } : {}),
          };
        }
        const actionableErrors = errors.filter((record) => !isIosConnectionRefusal(record, platform));
        const appErrors = actionableErrors.some(isAppLaunchError);
        if ((!runtimeWaiting && pendingAt === null) || appErrors || ready || deviceNow() >= readinessDeadline) {
          coverWindow(windowEnd, `${pendingAt}:${ready}:${appErrors}:${runtimeWaiting}`);
          const pathDeadline = pendingAt !== null ? readinessDeadline : bundleDeadline;
          const coverageDeadline =
            pendingAt !== null || jsRunningAt !== null
              ? Math.max(pathDeadline, coveredHorizon + COVERAGE_BUDGET_MS)
              : pathDeadline;
          const coverage = readCoverage(coveredWhenRead, coverageDeadline);
          if (coverage === 'reread') continue;
          if (
            deviceStreamId === null ||
            coverage === 'failed' ||
            (coverage === 'pending' && now() >= coverageDeadline)
          ) {
            return {
              verified: false,
              record: proof,
              errors: actionableErrors,
              processAlive: alive,
              mode,
              waitedMs,
              timedOut: coverage === 'pending',
            };
          }
          if (coverage === 'pending') {
            await sleep(Math.min(pollMs, Math.max(0, coverageDeadline - now())));
            continue;
          }
          const compileErrors = mode === MODE_REPACK ? repackCompileErrors(allMetroRecords, proof, platform) : [];
          if (compileErrors.length) {
            return {
              verified: false,
              record: proof,
              errors: actionableErrors,
              compileErrors,
              processAlive: alive,
              mode,
              waitedMs,
            };
          }
          return {
            verified: true,
            record: proof,
            errors: actionableErrors,
            processAlive: alive,
            mode,
            waitedMs,
            ...(pendingAt !== null ? { readiness: appErrors ? 'error' : ready ? 'ready' : 'timed-out' } : {}),
            ...jsRunningFields(jsRunningAt),
          };
        }
        coverageCandidate = null;
      }

      if ((!proof || runtimeWaiting) && now() >= bundleDeadline) {
        return await bundleTimeoutOutcome({
          requested: findBundleRequest(deviceRecords, since, metroPort, platform) ?? activity,
          unattributed:
            metroRecords.find(
              (record) =>
                record.event === 'bundle_response_finished' &&
                deliveryOwner(record, { slot, appPid, platformShared }) === 'unknown' &&
                isBundleProof(record, since, platform),
            ) ?? null,
          processAlive,
          deviceRecords,
          platform,
          mode,
          waitedMs: now() - startedAt,
          manifestFailure: latestManifestFailure(manifestRecords),
        });
      }
      const deadline = runtimeWaiting
        ? bundleDeadline
        : proof && pendingAt !== null
          ? readinessDeadline
          : (windowEnd ?? bundleDeadline);
      const nap = sleep(Math.min(pollMs, Math.max(0, deadline - deviceNow())));
      await (crashProbe.pending ? Promise.race([nap, crashProbe.pending]) : nap);
    }
  };
  let result: VerifyLaunchResult;
  try {
    result = await loop();
  } catch (error) {
    await crashProbe.settle().catch(() => {});
    throw error;
  } finally {
    sleep.close?.();
  }
  const probed = crashProbe.pending !== null;
  const late = await crashProbe.settle();
  if (late) return { ...late, waitedMs: now() - startedAt };
  if (probed && result.verified && (await processAlive?.()) === false)
    return {
      ...result,
      verified: false,
      fatal: true,
      processAlive: false,
      waitedMs: now() - startedAt,
      ...(result.readiness ? { readiness: 'error' as const } : {}),
    };
  return result;
}

function launchActivity(
  pendingAt: number | null,
  proof: NdjsonRecord | null,
  bundling: NdjsonRecord | null,
): ['bundling' | 'waiting-ready' | null, number] {
  if (pendingAt !== null) return ['waiting-ready', pendingAt];
  if (proof) return [null, Number(proof.ts)];
  return bundling ? ['bundling', Number(bundling.ts)] : [null, 0];
}

function deliveryOwner(
  record: NdjsonRecord,
  { slot, appPid, platformShared }: { slot?: string; appPid?: number | null; platformShared?: boolean },
): 'this' | 'other' | 'unknown' {
  if (slot === undefined) return 'this';
  if (typeof record.clientPid === 'number' && appPid) return record.clientPid === appPid ? 'this' : 'other';
  return platformShared ? 'unknown' : 'this';
}

async function bundleTimeoutOutcome({
  requested,
  unattributed,
  processAlive,
  deviceRecords,
  platform,
  mode,
  waitedMs,
  manifestFailure,
}: {
  requested: NdjsonRecord | null;
  unattributed: NdjsonRecord | null;
  processAlive: (() => boolean | null | Promise<boolean | null>) | null;
  deviceRecords: NdjsonRecord[];
  platform: 'ios' | 'android' | null;
  mode: string | null;
  waitedMs: number;
  manifestFailure?: ManifestFailure;
}): Promise<VerifyLaunchResult> {
  if ((await processAlive?.()) === false) {
    const errors = deviceRecords.filter(
      (record) =>
        recordCouldBelongToPlatform(record, platform) &&
        isLaunchError(record, platform) &&
        !isIosConnectionRefusal(record, platform),
    );
    return { verified: false, fatal: true, errors, processAlive: false, mode, waitedMs };
  }
  if (requested) return { verified: false, timedOut: true, requested: true, record: requested, mode, waitedMs };
  if (unattributed)
    return { verified: false, timedOut: true, unattributed: true, record: unattributed, mode, waitedMs };
  return {
    verified: false,
    timedOut: true,
    mode,
    waitedMs,
    ...(manifestFailure ? { manifestFailure } : {}),
  };
}

function after(record: NdjsonRecord, since: number | string | undefined): boolean {
  const ts = Number(record.ts);
  return Number.isFinite(ts) && ts >= Number(since ?? 0);
}

function isLaunchError(record: NdjsonRecord, platform: 'ios' | 'android' | null): boolean {
  return record.level === 'error' || record.level === 'fatal' || isFatalLaunchError(record, platform);
}

// Apple's Network framework logs a failed TCP connection at Error level with a
// POSIX errno in the text, and 61 is ECONNREFUSED.
const TCP_REFUSAL = /^TCP Conn 0x[0-9a-f]+ Failed : error 0:61 \[61\]$/i;

function isIosConnectionRefusal(record: NdjsonRecord, platform: 'ios' | 'android' | null): boolean {
  return (
    platform === 'ios' &&
    record.src === 'device' &&
    record.level === 'error' &&
    typeof record.msg === 'string' &&
    TCP_REFUSAL.test(record.msg)
  );
}

function isFatalLaunchError(record: NdjsonRecord, platform: 'ios' | 'android' | null): boolean {
  if (platform && recordPlatform(record) !== platform) return false;
  return (
    record.event === 'bundle_build_failed' ||
    record.event === 'bundling_error' ||
    record.event === 'transformer_error' ||
    (['expo_stdout', 'expo_stderr', 'command_stdout', 'command_stderr'].includes(String(record.event)) &&
      typeof record.msg === 'string' &&
      /\bBundling failed\b/.test(record.msg))
  );
}

export function repackCompileRemedy(platform: 'ios' | 'android'): string {
  return `Fix the errors \`stim logs --source metro\` shows; Re.Pack recompiles on save. Then run \`stim reload ${platform}\`.`;
}

/**
 * The error-level Re.Pack output of the compile that produced the delivered bundle, from its start to the delivery.
 * Re.Pack serves a bundle even when its compile failed, so a delivery alone does not prove the app got working code.
 */
function repackCompileErrors(
  records: NdjsonRecord[],
  delivered: NdjsonRecord,
  platform: 'ios' | 'android' | null,
): NdjsonRecord[] {
  const at = Number(delivered.ts);
  const done = records.findLast(
    (record) =>
      record.event === 'bundle_build_done' && Number(record.ts) <= at && (!platform || record.platform === platform),
  );
  if (!done) return [];
  const started = records.findLast(
    (record) =>
      record.event === 'bundle_build_started' &&
      record.platform === done.platform &&
      Number(record.ts) <= Number(done.ts),
  );
  const from = Number(started?.ts ?? done.ts);
  return records.filter(
    (record) =>
      record.level === 'error' &&
      String(record.event).startsWith('repack_') &&
      record.platform === done.platform &&
      Number(record.ts) >= from &&
      Number(record.ts) <= at,
  );
}

function isBundleReadyProof(
  record: unknown,
  since: number | string = 0,
  platform: 'ios' | 'android' | null = null,
): boolean {
  if (!isBundleProof(record, since, platform)) return false;
  const rec = record as NdjsonRecord;
  if (rec.event === 'bundle_build_done') return true;
  return rec.src === 'metro' && typeof rec.msg === 'string' && /\bBundled\b/.test(rec.msg);
}

function findBundleRequest(
  records: NdjsonRecord[],
  since: number | string | undefined,
  port: number | string | null,
  platform: 'ios' | 'android' | null,
): NdjsonRecord | null {
  for (const record of records) {
    if (isBundleRequestProof(record, since ?? 0, port, platform)) return record;
  }
  return null;
}

function recordCouldBelongToPlatform(record: NdjsonRecord, platform: 'ios' | 'android' | null): boolean {
  if (!platform) return true;
  const sourcePlatform = recordPlatform(record);
  return sourcePlatform === null || sourcePlatform === platform;
}

function recordPlatform(record: NdjsonRecord): 'ios' | 'android' | null {
  if (record.platform === 'ios' || record.platform === 'android') return record.platform;
  if (typeof record.msg !== 'string') return null;
  const match = record.msg.match(/\b(iOS|Android)\s+Bundl(?:ed|ing)\b/i);
  if (!match) return null;
  return match[1]!.toLowerCase() === 'ios' ? 'ios' : 'android';
}

export function readMetroRecords(logsDir: string | undefined): NdjsonRecord[] {
  return readNdjson(logsDir, 'metro.ndjson');
}

export function readCollectorRecords(logsDir: string | undefined): NdjsonRecord[] {
  return readNdjson(logsDir, 'device.ndjson');
}

// @ref LLP 0023#project-plugin-device-log-errors -- a process launch reports the app errors recorded since it started
/** The device records of `platform` and `slot` since `since` that a plugin's `deviceLogErrors` recorded as app errors. */
export function appErrorRecords(
  logsDir: string | undefined,
  platform: 'ios' | 'android',
  since: number,
  slot: string | undefined,
): NdjsonRecord[] {
  return readCollectorRecords(logsDir).filter(
    (record) =>
      record.event === 'app_error' &&
      record.platform === platform &&
      Number(record.ts) >= since &&
      (record.slot ?? 'default') === (slot ?? 'default'),
  );
}

function readNdjson(logsDir: string | undefined, name: string): NdjsonRecord[] {
  // compat C6 permanent
  return logsDir ? ownBuildRecords(readNdjsonGenerations(join(logsDir, name))) : [];
  // compat end
}

function tailNdjson(logsDir: string | undefined, name: string): () => NdjsonRecord[] {
  const tail = logsDir ? createNdjsonTail(join(logsDir, name)) : () => [];
  // compat C6 permanent
  return () => ownBuildRecords(tail());
  // compat end
}

export function manifestFailureLaunchLines({
  platform,
  metroPort,
  manifestFailure,
}: {
  platform: 'ios' | 'android';
  metroPort: number | string;
  manifestFailure: ManifestFailure;
  mode?: string | null;
}): string[] {
  const status = manifestFailure.statusCode ? ` (HTTP ${manifestFailure.statusCode})` : '';
  const duration = manifestFailure.elapsedMs !== undefined ? ` after ${formatDuration(manifestFailure.elapsedMs)}` : '';
  const lines = [
    `UNVERIFIED: the app reached Metro's manifest endpoint (port ${metroPort}), which failed${status}${duration}, so no bundle was requested`,
  ];
  if ((manifestFailure.elapsedMs ?? 0) >= 5000 || (manifestFailure.statusCode ?? 0) >= 500) {
    lines.push(
      `A slow or failing ${platform} manifest response commonly indicates Expo's runtimeVersion.policy: "fingerprint" timing out or failing during config evaluation (check APP_VARIANT and runtimeVersion in your Expo config).`,
    );
  }
  lines.push('Run `stim logs --source metro` to inspect the manifest request error.');
  return lines;
}

export function unattributedLaunchLines({
  platform,
  metroPort,
  slot = 'default',
  siblings,
}: {
  platform: 'ios' | 'android';
  metroPort: number | string | null;
  slot?: string;
  siblings: string[];
}): string[] {
  const others = siblings.length === 1 ? `Slot ${siblings[0]} also runs` : `Slots ${siblings.join(', ')} also run`;
  return [
    `UNVERIFIED: Metro delivered ${platform === 'ios' ? 'an iOS' : 'an Android'} bundle on port ${metroPort}, but not provably to this device`,
    `${others} ${platform} on this workspace's Metro, and this bundle delivery could not be matched to this device.`,
    `Check this device directly: its screen through your device tool, or \`stim logs --slot ${slot} --source device\`. A slot stops counting as a sibling after \`stim stop --slot <name>\`.`,
  ];
}

export function unverifiedLaunchLines({
  platform,
  metroPort,
  waitedMs = VERIFY_TIMEOUT_MS,
  bundleId = null,
  udid = null,
  serial = null,
  devClientUrl: url = null,
  mode = null,
  remote = false,
  physical = false,
  devClient = false,
  lanOrigin = null,
  metroOrigin = null,
  localNetworkPending = false,
  component = null,
}: {
  platform: string;
  metroPort: number | string;
  waitedMs?: number;
  bundleId?: string | null;
  udid?: string | null;
  serial?: string | null;
  devClientUrl?: string | null;
  mode?: string | null;
  remote?: boolean;
  physical?: boolean;
  devClient?: boolean;
  lanOrigin?: string | null;
  metroOrigin?: string | null;
  localNetworkPending?: boolean;
  component?: string | null;
  // Explicit return type: isolatedDeclarations requires one at every module
  // boundary.
}): string[] {
  const seconds = Math.round(Number(waitedMs || 0) / 1000);
  const localNetwork = localNetworkPending && platform === 'ios' && physical;
  const lines = [
    `The app was started, but nothing fetched a bundle from this workspace's Metro (port ${metroPort}) within ${seconds}s.`,
  ];
  const origin = metroOrigin || `http://localhost:${metroPort}`;
  const picker = `If expo-dev-launcher's DEVELOPMENT SERVERS picker is showing, tap the entry for ${origin} -- NOT another workspace's, which would load a different project's bundle onto this device.`;
  let step = 0;
  const push = (text: string) => lines.push(`  ${++step}. ${text}`);
  lines.push(
    localNetwork
      ? `THE PHONE'S LOCAL NETWORK PERMISSION IS NOT GRANTED: the LAN connections this launch made failed with ` +
          `NSURLErrorDomain -1009 and the path reason "unsatisfied (Local network prohibited)", which is what iOS ` +
          'returns while the "would like to find and connect to devices on your local network" prompt is unanswered ' +
          `OR was answered Don't Allow earlier -- the log reads the same either way. Nothing the app sends reaches ` +
          `${lanOrigin || origin} until it is granted. Do this, in order:`
      : 'The app is launched; what is unproven is that it is talking to THIS dev server. Do this, in order:',
  );
  if (remote) {
    push(
      `Check that ${origin} is reachable FROM THE DEVICE's network, not just from this machine. That is the usual cause: a tunnel that stopped, or one this machine can reach and the device cannot.`,
    );
    push(
      'If an "Open in <app>?" alert or the expo-dev-launcher picker is showing on the remote device, confirm it with your device tool (`stim agent-device snapshot -i`, then `stim agent-device press`).',
    );
    lines.push(`Then check \`stim logs --source metro\`${mode ? ` (${mode})` : ''} for a bundle request.`);
    return lines;
  }
  if (platform === 'ios' && physical) {
    const target = lanOrigin || origin;
    const relaunch =
      `xcrun devicectl device process launch --device ${udid} --terminate-existing ` +
      (url ? `--payload-url '${url}' ` : '') +
      bundleId +
      (url ? ` -- ${DEV_MENU_LAUNCH_ARGS.join(' ')}` : '');
    if (localNetwork) {
      push(
        `See the prompt: agent-device alert get --platform ios --udid ${udid}. It reads the alert without opening ` +
          'anything, so it works while the app sits behind it.',
      );
      push(
        `Tap Allow: agent-device alert accept --platform ios --udid ${udid}. A second \`alert get\` then finds none.`,
      );
      push(
        'If the FIRST `alert get` already finds no alert, this permission was denied on an earlier run -- a ' +
          "Don't Allow persists across upgrade installs. Turn the app on by hand under Settings > Privacy & " +
          'Security > Local Network; there is no API for that switch.',
      );
      if (devClient) {
        push(
          'The app does NOT retry after the grant -- it stays on "Failed to load app ... The Internet connection ' +
            `appears to be offline." with a Reload button. Press it: agent-device snapshot -i --platform ios --udid ${udid}, ` +
            `then agent-device press 'label="Reload"' --platform ios --udid ${udid}. This launch carried ` +
            `-EXDevMenuShowsAtLaunch 0, so the Expo dev menu is not over the app; if the app was started another ` +
            `way and the menu is on screen, agent-device press 'label="Close"' --platform ios --udid ${udid} ` +
            'dismisses it.',
        );
        push(
          `Without agent-device, relaunching also recovers: ${relaunch}. It costs the device log -- it replaces the ` +
            'process the collector follows, so `stim logs --source device` stops for the rest of this run. Pressing ' +
            'Reload keeps the collector alive.',
        );
        push('By hand: tap Allow on the phone, then tap Reload on the app.');
      } else {
        push(
          'The app does NOT retry after the grant. A bare app is expected to show React Native\'s "Could not connect ' +
            'to development server" RedBox -- NOT VERIFIED ON HARDWARE, so read the screen rather than trusting that: ' +
            `agent-device snapshot -i --platform ios --udid ${udid}, then press its Reload button by the ref or label ` +
            'that snapshot reports.',
        );
        push(
          `Cleanest for a bare app: relaunch, which re-reads ip.txt: ${relaunch}. It costs the device log -- it ` +
            'replaces the process the collector follows, so `stim logs --source device` stops for the rest of this run.',
        );
        push('By hand: tap Allow on the phone, then tap Reload on the RedBox.');
      }
      lines.push(
        '`agent-device metro reload` does NOT recover either screen: it only reaches an app already connected to ' +
          "Metro's websocket, and this app never connected.",
      );
      lines.push(`Then check \`stim logs --source metro\`${mode ? ` (${mode})` : ''} for a bundle request.`);
      return lines;
    }
    push(
      `Tap Allow on the phone's "would like to find and connect to devices on your local network" prompt if it is showing, ` +
        'or turn the app on under Settings > Privacy & Security > Local Network. iOS gates every LAN connection behind ' +
        'that permission, it cannot be PRE-granted from this Mac -- but once the prompt is up a device tool can ' +
        `accept it (agent-device alert get, then agent-device alert accept, both --platform ios --udid ${udid}) -- and ` +
        `until it is granted nothing the app sends reaches ${target}.`,
    );
    push(
      'Check the phone is on the same network as this Mac -- the same Wi-Fi SSID, not cellular, not a VPN -- and that ' +
        'the network does not isolate clients from each other.',
    );
    push(
      'Check macOS is not blocking inbound connections: System Settings > Network > Firewall, or ' +
        '`/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate`. The gate on this Mac passes either way, ' +
        'because macOS routes a host connection to its own address over loopback.',
    );
    push(
      `If this Mac has several network interfaces, ${target} may not be the one the phone shares: set ios.lanHost in ` +
        '.stim.json to the address it can reach.',
    );
    // The app takes ip.txt when it has no dev-client scheme, which is what the
    // install path routes on -- an Expo project without expo-dev-client is a
    // bare app here even though its dev server is expo-child.
    if (devClient) {
      push(picker);
      if (url && udid) {
        push(
          `Retry the deep link: xcrun devicectl device process launch --device ${udid} --terminate-existing ` +
            `--payload-url '${url}' ${bundleId} -- ${DEV_MENU_LAUNCH_ARGS.join(' ')}`,
        );
      }
    } else {
      lines.push(
        'AND READ THIS: a Debug device build with no dev client carries the JS bundle baked in when the artifact was ' +
          'built, so an unreachable Metro is silent. The app on screen is not broken -- it is running THAT bundle, ' +
          "which on a cache hit is another workspace's JS, not this workspace's.",
      );
    }
    lines.push(`Then check \`stim logs --source metro\`${mode ? ` (${mode})` : ''} for a bundle request.`);
    return lines;
  }
  if (platform === 'ios') {
    if (devClient) push(picker);
    if (url && udid) {
      push(`Retry the deep link: xcrun simctl openurl ${udid} '${url}'`);
    } else if (udid && bundleId) {
      push(`Re-launch: xcrun simctl launch --terminate-running-process ${udid} ${bundleId}`);
    }
  } else {
    if (url && serial) {
      push(
        `Re-send the dev-client deep link -- this is the command that points the app at THIS workspace's Metro: adb -s ${serial} shell am start -a android.intent.action.VIEW -d ${deviceShellArg(deviceShellArg(url))} --ez ${ANDROID_DISABLE_AUTO_LAUNCH_EXTRA} true`,
      );
    }
    if (devClient) push(picker);
    if (serial && bundleId) {
      const restart = component
        ? `adb -s ${serial} shell am force-stop ${bundleId} && adb -s ${serial} shell am start -n ${component}`
        : url
          ? `adb -s ${serial} shell am force-stop ${bundleId} && adb -s ${serial} shell am start -a android.intent.action.VIEW -d ${deviceShellArg(deviceShellArg(url))} --ez ${ANDROID_DISABLE_AUTO_LAUNCH_EXTRA} true`
          : `adb -s ${serial} shell am force-stop ${bundleId} && adb -s ${serial} shell monkey -p ${bundleId} 1`;
      push(`If the app is stuck, restart its process: ${restart}`);
    }
  }
  lines.push(`Then check \`stim logs --source metro\`${mode ? ` (${mode})` : ''} for a bundle request.`);
  return lines;
}
