import type { ReclaimObserver } from '../stimd/passes/budget.ts';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { formatElapsed, plural } from '../command-output.ts';
import { readClaimSet, type ClaimHandle, type ClaimSurvey } from '../ownership-claim.ts';
import { clearWorkspaceStateKey, updateWorkspaceState } from '../workspace/workspace-state.ts';
import { readStats, type RunHistory, type RunOutcomeKind, type RunSample } from './stats.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import { createBuildDetailParser } from './build-detail.ts';
import { takeBuildBytes } from './build-bytes.ts';
import { writeBuildLedger } from './build-ledger.ts';
import {
  BUILD_HISTORY_KEY,
  BUILD_HISTORY_LIMIT,
  BUILD_PHASES,
  LAST_BUILD_KEYS,
  isJsonObject,
  loadPerCore,
  parseMissReason,
  workspaceBuildDetailFile,
  type ActiveBuildState,
  type BuildActivity,
  type BuildDetail,
  type BuildMissReason,
  type BuildPhase,
  type BuildPlacement,
  type BuildPlatform,
  type BuildReport,
  type BuildWaitingFor,
  type BuildResult,
  type MetroBundleState,
  type PlannedPhase,
  trace,
  type WorkspaceState,
} from '@stim-cli/core/state';

export type { ActiveBuildState, BuildPhase, BuildReport } from '@stim-cli/core/state';

export const ACTIVE_BUILD_KEY = 'activeBuild';

export interface ActiveBuildClaim {
  root: string;
  path: string;
  claimId: string;
  pid: number;
}

export interface ActiveBuildRecord {
  platform: BuildPlatform;
  slot: string;
  startedAt: string;
  phase: BuildPhase;
  phaseStartedAt: string;
  phases: { phase: BuildPhase; startedAt: string }[];
  claim: ActiveBuildClaim;
  missReason?: BuildMissReason;
  missProvisional?: true;
  placement?: Exclude<BuildPlacement, 'local'>;
  /** The build machine the run offloaded to and the time spent in each of its finished phases there. */
  offload?: { host: string; phaseMs: Record<string, number> };
  /** The workspace whose identical build this run waits on, while its phase is `wait`. */
  waitingOn?: { path: string };
  waitingFor?: BuildWaitingFor;
  /** Whether the run created, adopted or cold-booted its device, once `ensureOwnedDevice`/`ensureDevice` returned. */
  deviceSetup?: boolean;
  /** Whether the run's uncached build compiles on output an earlier build left, once its project integration said. */
  incremental?: boolean;
  /** The run's cache outcome, once it entered a phase that settles it. */
  outcome?: RunOutcomeKind;
  /** The estimate the run made when it knew its project, and again when it knew its outcome. */
  estimate?: BuildEstimate;
  /** What the current `device` or `launch` phase waits on; a phase change clears it. */
  activity?: Omit<BuildActivity, 'percent'>;
  /** This machine's 5-minute load per core when the run started. */
  loadPerCore?: number;
  /** When the run's first owned-device boot started, and the load per core then. */
  boot?: { startedAt: string; loadPerCore: number };
  /** The build cache key of the app the run installs, once acquired; cleanup keeps that entry while the run's claim is not stale. */
  cacheKey?: string;
}

/**
 * A run's estimate from its project's recent comparable runs: their median duration, how many there were, the median
 * of each phase they entered, and the phases at least half of them entered, in phase order.
 */
export interface BuildEstimate {
  outcome: RunOutcomeKind | null;
  expectedMs: number | null;
  basis: number;
  phaseMs: Partial<Record<BuildPhase, number>>;
  planned: BuildPhase[];
}

export interface BuildProgress {
  step(phase: BuildPhase): void;
  /** Records what the current phase waits on, from the evidence recorded at `at`; null when it no longer waits on one. */
  activity(name: BuildActivity['name'] | null, at?: number): void;
  /** Estimates the run from the recent runs of the project with `projectKey`, and again once its outcome is known. */
  estimate(projectKey: string): void;
  /**
   * Records why the run's cache lookup missed. `provisional` marks a miss of the pre-mutation key that prebuild or
   * pod install will re-check; the run counts as a cold one unless `hit` says otherwise.
   */
  miss(reason: BuildMissReason, provisional?: boolean): void;
  /** Records a resolved cache hit, replacing any earlier miss of the lookup or pre-mutation key. */
  hit(): void;
  /** Records whether the run set up its device (created, adopted or cold-booted) rather than reusing a booted one. */
  deviceSetup(setup: boolean | undefined): void;
  /** What `deviceSetup` recorded, or undefined before the run knows. */
  deviceSetupKnown(): boolean | undefined;
  /** Records whether the run's uncached build compiles on output an earlier build left; its estimate then uses only such runs. */
  incremental(incremental: boolean): void;
  incrementalKnown(): boolean | undefined;
  /** Records the remote machine the run compiles on and its phase there; null when it compiles here again. */
  place(remote: { host: string; phase: string } | null): void;
  /** Records the workspace root whose build of the same artifact the run waits on; null when it is not known. */
  waitingOn(root: string | null): void;
  waitingFor(info: BuildWaitingFor | null, kind?: BuildWaitingFor['kind']): void;
  /** Records that the run's owned-device boot starts now; a later boot of the same run keeps the first. */
  bootStarted(): void;
  /** Records the build cache key of the app the run acquired; null or undefined when the app has no cache entry. */
  cacheEntry(key: string | null | undefined): void;
  /** Reads one record the run writes to its build log, for the native tool's progress. */
  output(record: unknown): void;
  durations(): Record<string, number>;
  /** The phase the run is in, or null when the run reports no progress. */
  phase(): BuildPhase | null;
  /** The SwiftPM step total the build reported, or null when it reported none. */
  steps(): number | null;
  clear(): void;
}

export function observeBuildCleanup(progress: BuildProgress): ReclaimObserver {
  let interrupted: BuildPhase | null = null;
  return (state) => {
    if (state === 'start') {
      interrupted = progress.phase();
      progress.step('cleanup');
    } else if (state === 'complete' && interrupted) {
      progress.step(interrupted);
    }
  };
}

export const NO_BUILD_PROGRESS: BuildProgress = {
  step: () => {},
  activity: () => {},
  estimate: () => {},
  miss: () => {},
  hit: () => {},
  deviceSetup: () => {},
  deviceSetupKnown: () => undefined,
  incremental: () => {},
  incrementalKnown: () => undefined,
  place: () => {},
  waitingOn: () => {},
  waitingFor: () => {},
  bootStarted: () => {},
  cacheEntry: () => {},
  output: () => {},
  durations: () => ({}),
  phase: () => null,
  steps: () => null,
  clear: () => {},
};

/** `writer`, with each record it writes also passed to `progress.output`. */
export function tapBuildLog(writer: NdjsonWriter, progress: BuildProgress): NdjsonWriter {
  if (progress === NO_BUILD_PROGRESS) return writer;
  return {
    get file() {
      return writer.file;
    },
    write(record) {
      progress.output(record);
      return writer.write(record);
    },
    close: () => writer.close(),
    get written() {
      return writer.written;
    },
    get dropped() {
      return writer.dropped;
    },
    get lastError() {
      return writer.lastError;
    },
  };
}

export function runFailureRecord({
  code,
  message,
  phase,
}: {
  code?: string | null;
  message?: string | null;
  phase: BuildPhase | null;
}): Record<string, unknown> {
  return {
    src: 'build',
    level: 'error',
    event: 'run_failed',
    ...(code ? { code } : {}),
    ...(phase ? { phase } : {}),
    msg: [code, message].filter(Boolean).join(': ') || 'the run failed',
  };
}

export function thrownRunFailureRecord(error: unknown, phase: BuildPhase | null): Record<string, unknown> {
  return runFailureRecord({
    code:
      typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined,
    message: error instanceof Error ? error.message : String(error),
    phase,
  });
}

const DETAIL_WRITE_MS = 2000;

function toolLine(record: unknown): string | null {
  if (!record || typeof record !== 'object') return null;
  const { src, level, msg } = record as Record<string, unknown>;
  return src === 'build' && level === 'debug' && typeof msg === 'string' ? msg : null;
}

function writeBuildDetail(root: string, claimId: string, detail: BuildDetail): void {
  const file = workspaceBuildDetailFile(root);
  const tmp = `${file}.tmp-${process.pid}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(tmp, JSON.stringify({ claimId, detail }));
  renameSync(tmp, file);
}

const COLD_PHASES: readonly BuildPhase[] = ['prebuild', 'pods', 'compile'];
const HIT_PHASES: readonly BuildPhase[] = ['install', 'launch'];

function settledOutcome(phase: BuildPhase, entered: ActiveBuildRecord['phases']): RunOutcomeKind | null {
  if (COLD_PHASES.includes(phase)) return 'cold';
  if (phase === 'device') return entered.some((entry) => entry.phase === 'cache-lookup') ? 'hit' : null;
  return HIT_PHASES.includes(phase) ? 'hit' : null;
}

function projectHistory(projectKey: string): RunHistory | undefined {
  try {
    return readStats().record?.history?.[projectKey];
  } catch {
    return undefined;
  }
}

export function startBuildProgress({
  root,
  platform,
  slot,
  claim,
  now = Date.now,
  load = () => loadPerCore().loadPerCore,
  note = () => {},
}: {
  root: string;
  platform: BuildPlatform;
  slot: string;
  claim: ClaimHandle;
  now?: () => number;
  load?: () => number;
  note?: (line: string) => void;
}): BuildProgress {
  const startedAt = new Date(now()).toISOString();
  const record: ActiveBuildRecord = {
    platform,
    slot,
    startedAt,
    phase: 'prepare',
    phaseStartedAt: startedAt,
    phases: [{ phase: 'prepare', startedAt }],
    claim: { root: claim.root, path: claim.path, claimId: claim.claimId, pid: claim.owner.pid },
    loadPerCore: load(),
  };
  let warned = false;
  const guard = (fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      if (warned) return;
      warned = true;
      note(`Build progress could not be recorded in the workspace state: ${(error as Error)?.message || error}`);
    }
  };
  let written = false;
  const write = (before: (state: WorkspaceState) => WorkspaceState = (state) => state) => {
    written = false;
    guard(() => {
      updateWorkspaceState(root, (state) => ({ ...before(state), [ACTIVE_BUILD_KEY]: record }));
      written = true;
    });
  };
  write(withInterruptedBuild);
  const phases = trace.phases(`${platform} build`);
  phases.enter('prepare');
  let projectKey: string | null = null;
  const parser = createBuildDetailParser();
  let detailWrittenAt = -Infinity;
  let detailTimer: ReturnType<typeof setTimeout> | null = null;
  const flushDetail = () => {
    detailTimer = null;
    detailWrittenAt = now();
    const detail = parser.detail(new Date(detailWrittenAt).toISOString());
    if (detail) guard(() => writeBuildDetail(root, record.claim.claimId, detail));
  };
  const settle = (outcome: RunOutcomeKind): void => {
    record.outcome = outcome;
    if (projectKey && platform !== 'macos' && platform !== 'windows' && platform !== 'linux')
      record.estimate = estimateBuild(
        projectHistory(projectKey),
        platform,
        outcome,
        record.deviceSetup,
        record.incremental,
      );
  };
  const waits = new Map<BuildWaitingFor['kind'], BuildWaitingFor>();
  return {
    step(phase) {
      if (phase === record.phase) return;
      const at = new Date(now()).toISOString();
      record.phase = phase;
      record.phaseStartedAt = at;
      record.phases.push({ phase, startedAt: at });
      phases.enter(phase);
      if (phase !== 'wait') delete record.waitingOn;
      delete record.activity;
      const outcome =
        record.outcome || platform === 'macos' || platform === 'windows' || platform === 'linux'
          ? null
          : settledOutcome(phase, record.phases);
      if (outcome) settle(outcome);
      write();
    },
    activity(name, at) {
      if ((record.activity?.name ?? null) === name) return;
      if (name) record.activity = { name, startedAt: new Date(at ?? now()).toISOString() };
      else delete record.activity;
      write();
    },
    estimate(key) {
      if (platform === 'macos' || platform === 'windows' || platform === 'linux') return;
      projectKey = key;
      record.estimate = estimateBuild(
        projectHistory(key),
        platform,
        record.outcome ?? null,
        record.outcome ? record.deviceSetup : undefined,
        record.incremental,
      );
      write();
    },
    miss(reason, provisional = false) {
      record.missReason = reason;
      settle('cold');
      if (provisional) {
        record.missProvisional = true;
      } else {
        delete record.missProvisional;
      }
      write();
    },
    hit() {
      delete record.missReason;
      delete record.missProvisional;
      settle('hit');
      write();
    },
    deviceSetup(setup) {
      if (setup === undefined) return;
      record.deviceSetup = setup;
      write();
    },
    deviceSetupKnown() {
      return record.deviceSetup;
    },
    incremental(incremental) {
      record.incremental = incremental;
      if (record.outcome) settle(record.outcome);
      write();
    },
    incrementalKnown() {
      return record.incremental;
    },
    place(remote) {
      const current = record.placement;
      if (remote && current?.host === remote.host && current.phase === remote.phase) return;
      if (current) record.offload = withOffloadPhase(record.offload, current, now());
      if (!remote) {
        if (!current) return;
        delete record.placement;
        return write();
      }
      const at = new Date(now()).toISOString();
      record.placement = {
        host: remote.host,
        phase: remote.phase,
        startedAt: current?.host === remote.host ? current.startedAt : at,
        phaseStartedAt: at,
      };
      write();
    },
    waitingFor(info, kind) {
      if (info) waits.set(info.kind, info);
      else if (kind) waits.delete(kind);
      else waits.clear();
      const first = [...waits.values()].toSorted((a, b) => Date.parse(a.since) - Date.parse(b.since))[0];
      if (written && isDeepStrictEqual(first, record.waitingFor)) return;
      if (first) record.waitingFor = first;
      else delete record.waitingFor;
      write();
    },
    bootStarted() {
      if (record.boot) return;
      record.boot = { startedAt: new Date(now()).toISOString(), loadPerCore: load() };
      write();
    },
    cacheEntry(key) {
      if (record.cacheKey === (key || undefined)) return;
      if (key) record.cacheKey = key;
      else delete record.cacheKey;
      write();
    },
    waitingOn(holder) {
      if (holder === null) {
        if (!record.waitingOn) return;
        delete record.waitingOn;
      } else {
        if (record.waitingOn?.path === holder) return;
        record.waitingOn = { path: holder };
      }
      write();
    },
    output(line) {
      const msg = toolLine(line);
      if (msg === null || !parser.push(msg) || detailTimer) return;
      const wait = detailWrittenAt + DETAIL_WRITE_MS - now();
      if (wait <= 0) return flushDetail();
      detailTimer = setTimeout(flushDetail, wait);
      detailTimer.unref?.();
    },
    durations() {
      return phaseDurations(record.phases, now());
    },
    phase() {
      return record.phase;
    },
    steps() {
      const detail = parser.detail('');
      return detail?.unit === 'steps' ? detail.total : null;
    },
    clear() {
      phases.end();
      if (detailTimer) clearTimeout(detailTimer);
      detailTimer = null;
      guard(() => rmSync(workspaceBuildDetailFile(root), { force: true }));
      guard(() => {
        clearWorkspaceStateKey(
          root,
          ACTIVE_BUILD_KEY,
          (value) => parseActiveBuild(value)?.claim.claimId === record.claim.claimId,
        );
      });
    },
  };
}

function withOffloadPhase(
  offload: ActiveBuildRecord['offload'],
  placement: Exclude<BuildPlacement, 'local'>,
  now: number,
): NonNullable<ActiveBuildRecord['offload']> {
  const phaseMs = { ...offload?.phaseMs };
  const ms = Math.max(0, now - Date.parse(placement.phaseStartedAt));
  if (Number.isFinite(ms)) phaseMs[placement.phase] = (phaseMs[placement.phase] ?? 0) + ms;
  return { host: placement.host, phaseMs };
}

function phaseDurations(phases: ActiveBuildRecord['phases'], now: number): Record<string, number> {
  const out: Record<string, number> = {};
  phases.forEach(({ phase, startedAt }, index) => {
    const start = Date.parse(startedAt);
    const next = phases[index + 1];
    const end = next ? Date.parse(next.startedAt) : now;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    out[phase] = (out[phase] ?? 0) + Math.max(0, end - start);
  });
  return out;
}

function completedPhaseDurations(phases: ActiveBuildRecord['phases']): BuildReport['completedPhaseMs'] {
  if (phases.length < 2) return undefined;
  const durations = phaseDurations(phases.slice(0, -1), Date.parse(phases.at(-1)!.startedAt));
  return Object.keys(durations).length ? durations : undefined;
}

const HISTORY_FIELDS = [
  'devicePlacement',
  'platform',
  'status',
  'configuration',
  'fingerprint',
  'cacheKey',
  'cacheHit',
  'cacheSkipped',
  'durationMs',
  'startedAt',
  'errorCode',
  'missReason',
  'buildMachine',
  'builtOn',
  'offloadedTo',
  'offloadFallback',
  'offloadReason',
  'diagnostics',
  'compileSteps',
] as const;

function withHistoryEntry(
  state: WorkspaceState,
  platform: BuildPlatform,
  entry: Record<string, unknown>,
): WorkspaceState {
  const saved = state[BUILD_HISTORY_KEY];
  const history = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
  const list = Array.isArray(history[platform]) ? (history[platform] as unknown[]) : [];
  return {
    ...state,
    [BUILD_HISTORY_KEY]: { ...history, [platform]: [entry, ...list].slice(0, BUILD_HISTORY_LIMIT) },
  };
}

function finishedResult(record: Record<string, unknown>): BuildResult {
  if (record.status === 'ok') return 'succeeded';
  return record.errorCode === 'STIM_CANCELLED' ? 'cancelled' : 'failed';
}

export function recordFinishedBuild(
  root: string,
  recorded: Record<string, unknown>,
  {
    update = updateWorkspaceState,
    now = Date.now,
    artifactOnly = false,
    ledger = writeBuildLedger,
  }: {
    update?: typeof updateWorkspaceState;
    now?: () => number;
    artifactOnly?: boolean;
    ledger?: typeof writeBuildLedger;
  } = {},
): void {
  const { ledger: extras, ...record } = recorded;
  const ran: Partial<Parameters<typeof writeBuildLedger>[1]> = {};
  const platform =
    record.platform === 'ios' ||
    record.platform === 'android' ||
    record.platform === 'windows' ||
    record.platform === 'linux'
      ? record.platform
      : 'macos';
  const bytes = takeBuildBytes(root, platform);
  try {
    updateFinishedBuild(root, record, ran, { update, now, artifactOnly });
  } finally {
    ledger(root, {
      now: now(),
      outcome: finishedResult(record),
      ...(bytes === undefined || record.status !== 'ok' ? {} : { bytesWritten: bytes }),
      record,
      extras: isJsonObject(extras) ? extras : {},
      phases: {},
      phase: null,
      ...ran,
    });
  }
}

function updateFinishedBuild(
  root: string,
  record: Record<string, unknown>,
  ran: Partial<Parameters<typeof writeBuildLedger>[1]>,
  { update, now, artifactOnly }: { update: typeof updateWorkspaceState; now: () => number; artifactOnly: boolean },
): void {
  const platform = record.platform as BuildPlatform;
  update(root, (state) => {
    const active = parseActiveBuild(state[ACTIVE_BUILD_KEY]);
    const own = active?.platform === platform ? active : null;
    const phases = own ? phaseDurations(own.phases, now()) : {};
    if (own) {
      const offload = own.placement ? withOffloadPhase(own.offload, own.placement, now()) : own.offload;
      Object.assign(ran, {
        id: own.claim.claimId,
        phases,
        phase: own.phase,
        ...(offload ? { offload } : {}),
        ...(own.loadPerCore === undefined ? {} : { loadPerCore: own.loadPerCore }),
        ...(own.boot ? { boot: own.boot } : {}),
      });
    }
    const entry: Record<string, unknown> = {
      ...Object.fromEntries(HISTORY_FIELDS.filter((key) => key in record).map((key) => [key, record[key]])),
      result: finishedResult(record),
      slot: own?.slot ?? 'default',
      phases,
    };
    if (artifactOnly || platform === 'macos' || platform === 'windows' || platform === 'linux')
      return withHistoryEntry(state, platform, entry);
    const slot = own?.slot ?? 'default';
    const slots = isJsonObject(state.deviceSlots) ? state.deviceSlots : {};
    const savedSlot = isJsonObject(slots[slot]) ? slots[slot] : {};
    const savedDevice = slot === 'default' ? state[platform] : savedSlot[platform];
    if (record.devicePlacement || isJsonObject(savedDevice)) {
      const device = isJsonObject(savedDevice) ? { ...savedDevice } : {};
      if (record.devicePlacement) device.devicePlacement = record.devicePlacement;
      else delete device.devicePlacement;
      state =
        slot === 'default'
          ? { ...state, [platform]: device }
          : { ...state, deviceSlots: { ...slots, [slot]: { ...savedSlot, [platform]: device } } };
    }
    return withHistoryEntry({ ...state, lastBuild: record, [LAST_BUILD_KEYS[platform]]: record }, platform, entry);
  });
}

/** Adds one phase's duration to the recorded run of `platform` that started at `startedAt`. */
export function recordBuildPhase(
  root: string,
  platform: BuildPlatform,
  startedAt: string,
  phase: BuildPhase,
  ms: number,
): void {
  updateWorkspaceState(root, (state) => {
    const saved = state[BUILD_HISTORY_KEY];
    const list = isJsonObject(saved) && Array.isArray(saved[platform]) ? (saved[platform] as unknown[]) : [];
    const index = list.findIndex((entry) => isJsonObject(entry) && entry.startedAt === startedAt);
    const entry = list[index];
    if (!isJsonObject(entry)) return state;
    const phases = isJsonObject(entry.phases) ? entry.phases : {};
    const next = [...list];
    next[index] = { ...entry, phases: { ...phases, [phase]: Math.round(ms) } };
    return { ...state, [BUILD_HISTORY_KEY]: { ...(saved as Record<string, unknown>), [platform]: next } };
  });
}

function withInterruptedBuild(state: WorkspaceState): WorkspaceState {
  const left = parseActiveBuild(state[ACTIVE_BUILD_KEY]);
  if (!left) return state;
  const last = (state[BUILD_HISTORY_KEY] as Record<string, unknown[]> | undefined)?.[left.platform]?.[0] as
    | { startedAt?: unknown }
    | undefined;
  if (Date.parse(String(last?.startedAt)) >= Date.parse(left.startedAt)) return state;
  return withHistoryEntry(state, left.platform, {
    platform: left.platform,
    status: 'failed',
    result: 'interrupted',
    slot: left.slot,
    configuration: null,
    fingerprint: null,
    cacheKey: null,
    cacheHit: false,
    cacheSkipped: false,
    durationMs: null,
    startedAt: left.startedAt,
    phases: { ...phaseDurations(left.phases, Date.parse(left.phaseStartedAt)), [left.phase]: 0 },
  });
}

export function parseActiveBuild(value: unknown): ActiveBuildRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Partial<ActiveBuildRecord>;
  const claim = record.claim as Partial<ActiveBuildClaim> | undefined;
  if (
    record.platform !== 'ios' &&
    record.platform !== 'android' &&
    record.platform !== 'macos' &&
    record.platform !== 'windows' &&
    record.platform !== 'linux'
  )
    return null;
  if (!isPhase(record.phase)) return null;
  if (typeof record.startedAt !== 'string' || typeof record.phaseStartedAt !== 'string') return null;
  if (!claim || typeof claim.root !== 'string' || typeof claim.claimId !== 'string') return null;
  const phases = Array.isArray(record.phases)
    ? record.phases.filter((entry) => isPhase(entry?.phase) && typeof entry?.startedAt === 'string')
    : [];
  const missReason = parseMissReason(record.missReason);
  const placement = parsePlacement(record.placement);
  const waitingOn = parseWaitingOn(record.waitingOn);
  const waitingFor = parseWaitingFor(record.waitingFor);
  const estimate = parseEstimate(record.estimate);
  const activity = parseActivity(record.activity);
  const offload = parseOffload(record.offload);
  const boot = parseBoot(record.boot);
  return {
    platform: record.platform,
    slot: typeof record.slot === 'string' ? record.slot : 'default',
    startedAt: record.startedAt,
    phase: record.phase,
    phaseStartedAt: record.phaseStartedAt,
    phases,
    ...(missReason ? { missReason } : {}),
    ...(missReason && record.missProvisional === true ? { missProvisional: true as const } : {}),
    ...(placement ? { placement } : {}),
    ...(offload ? { offload } : {}),
    ...(waitingOn ? { waitingOn } : {}),
    ...(waitingFor ? { waitingFor } : {}),
    ...(typeof record.deviceSetup === 'boolean' ? { deviceSetup: record.deviceSetup } : {}),
    ...(typeof record.incremental === 'boolean' ? { incremental: record.incremental } : {}),
    ...(record.outcome === 'hit' || record.outcome === 'cold' ? { outcome: record.outcome } : {}),
    ...(estimate ? { estimate } : {}),
    ...(activity ? { activity } : {}),
    ...(isLoad(record.loadPerCore) ? { loadPerCore: record.loadPerCore } : {}),
    ...(boot ? { boot } : {}),
    ...(typeof record.cacheKey === 'string' ? { cacheKey: record.cacheKey } : {}),
    claim: {
      root: claim.root,
      path: typeof claim.path === 'string' ? claim.path : '',
      claimId: claim.claimId,
      pid: typeof claim.pid === 'number' ? claim.pid : 0,
    },
  };
}

function isLoad(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseBoot(value: unknown): ActiveBuildRecord['boot'] | null {
  if (!isJsonObject(value) || typeof value.startedAt !== 'string' || !isLoad(value.loadPerCore)) return null;
  return { startedAt: value.startedAt, loadPerCore: value.loadPerCore };
}

function parseOffload(value: unknown): ActiveBuildRecord['offload'] | null {
  if (!isJsonObject(value) || typeof value.host !== 'string' || !isJsonObject(value.phaseMs)) return null;
  const phaseMs: Record<string, number> = {};
  for (const [phase, ms] of Object.entries(value.phaseMs)) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) phaseMs[phase] = ms;
  }
  return { host: value.host, phaseMs };
}

function parsePlacement(value: unknown): ActiveBuildRecord['placement'] | null {
  if (!value || typeof value !== 'object') return null;
  const { host, phase, startedAt, phaseStartedAt } = value as Record<string, unknown>;
  if ([host, phase, startedAt, phaseStartedAt].some((field) => typeof field !== 'string')) return null;
  return {
    host: host as string,
    phase: phase as string,
    startedAt: startedAt as string,
    phaseStartedAt: phaseStartedAt as string,
  };
}

function parseWaitingFor(value: unknown): BuildWaitingFor | null {
  if (!value || typeof value !== 'object') return null;
  const { kind, inUse, max, since, position, resource } = value as BuildWaitingFor;
  if (kind !== 'build-slot' && kind !== 'device-slot') return null;
  if (!Number.isInteger(inUse) || inUse < 0 || !Number.isInteger(max) || max <= 0) return null;
  if (typeof since !== 'string' || !Number.isFinite(Date.parse(since))) return null;
  return {
    kind,
    inUse,
    max,
    since,
    ...(Number.isInteger(position) && position! > 0 ? { position } : {}),
    ...(typeof resource === 'string' ? { resource } : {}),
  };
}

function parseActivity(value: unknown): ActiveBuildRecord['activity'] | null {
  if (!value || typeof value !== 'object') return null;
  const { name, startedAt } = value as Record<string, unknown>;
  if (name !== 'booting' && name !== 'bundling' && name !== 'waiting-ready') return null;
  return typeof startedAt === 'string' ? { name, startedAt } : null;
}

function parseWaitingOn(value: unknown): ActiveBuildRecord['waitingOn'] | null {
  const path = (value as { path?: unknown } | null | undefined)?.path;
  return typeof path === 'string' && path ? { path } : null;
}

function parseEstimate(value: unknown): BuildEstimate | null {
  if (!value || typeof value !== 'object') return null;
  const { outcome, expectedMs, basis, phaseMs, planned } = value as Record<string, unknown>;
  if (outcome !== null && outcome !== 'hit' && outcome !== 'cold') return null;
  if (expectedMs !== null && typeof expectedMs !== 'number') return null;
  if (typeof basis !== 'number' || !Array.isArray(planned) || !phaseMs || typeof phaseMs !== 'object') return null;
  const durations = Object.entries(phaseMs).filter(
    (entry): entry is [BuildPhase, number] => isPhase(entry[0]) && typeof entry[1] === 'number',
  );
  return {
    outcome,
    expectedMs,
    basis,
    phaseMs: Object.fromEntries(durations),
    planned: planned.filter(isPhase),
  };
}

function isPhase(value: unknown): value is BuildPhase {
  return (BUILD_PHASES as readonly unknown[]).includes(value);
}

export function activeBuildState(
  claim: ActiveBuildClaim,
  survey: ClaimSurvey = readClaimSet(claim.root),
): ActiveBuildState {
  if (survey.live.some((holder) => holder.claimId === claim.claimId)) return 'running';
  if (survey.dead.some((holder) => holder.claimId === claim.claimId)) return 'stale';
  return survey.unresolved.length ? 'unknown' : 'stale';
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function estimateBuild(
  history: RunHistory | undefined,
  platform: BuildPlatform,
  known: RunOutcomeKind | null,
  deviceSetup?: boolean,
  incremental?: boolean,
): BuildEstimate {
  const lists =
    platform === 'macos' || platform === 'windows' || platform === 'linux' ? undefined : history?.[platform];
  const outcome = known ?? latestOutcome(lists);
  const comparable = ((outcome && lists?.[outcome]) || []).filter(
    (sample) => incremental === undefined || sample.incremental === incremental,
  );
  const samples = matchDeviceSetup(comparable, deviceSetup);
  const phaseMs: Partial<Record<BuildPhase, number>> = {};
  const planned: BuildPhase[] = [];
  for (const phase of BUILD_PHASES) {
    if (phase === 'cleanup') continue;
    const durations = samples.flatMap((sample) => (phase in sample.phases ? [sample.phases[phase]!] : []));
    const ms = median(durations);
    if (ms === null) continue;
    phaseMs[phase] = ms;
    if (durations.length * 2 >= samples.length) planned.push(phase);
  }
  return {
    outcome,
    expectedMs: median(samples.map((sample) => Math.max(0, sample.durationMs - (sample.phases.cleanup ?? 0)))),
    basis: samples.length,
    phaseMs,
    planned,
  };
}

const MIN_TAGGED_SAMPLES = 3;

function matchDeviceSetup(samples: RunSample[], deviceSetup: boolean | undefined): RunSample[] {
  if (deviceSetup === undefined) return samples;
  const tagged = samples.filter((sample) => sample.deviceSetup === deviceSetup);
  if (deviceSetup || tagged.length >= MIN_TAGGED_SAMPLES) return tagged;
  return samples.filter((sample) => sample.deviceSetup !== true);
}

function latestOutcome(lists: Partial<Record<RunOutcomeKind, RunSample[]>> | undefined): RunOutcomeKind | null {
  let latest: { outcome: RunOutcomeKind; at: number } | null = null;
  for (const outcome of ['hit', 'cold'] as const) {
    const last = lists?.[outcome]?.at(-1);
    const at = last ? Date.parse(last.at) : Number.NaN;
    if (Number.isFinite(at) && (!latest || at > latest.at)) latest = { outcome, at };
  }
  return latest?.outcome ?? null;
}

export function buildReport(
  record: ActiveBuildRecord,
  { state, history }: { state: ActiveBuildState; history: RunHistory | undefined },
): BuildReport {
  const estimate =
    record.estimate ??
    estimateBuild(
      history,
      record.platform,
      record.outcome ?? null,
      record.outcome ? record.deviceSetup : undefined,
      record.incremental,
    );
  const plannedPhases: PlannedPhase[] = estimate.planned.flatMap((phase) => {
    const expectedMs = estimate.phaseMs[phase];
    return expectedMs === undefined ? [] : [{ phase, expectedMs }];
  });
  const completedPhaseMs = completedPhaseDurations(record.phases);
  return {
    platform: record.platform,
    slot: record.slot,
    state,
    phase: record.phase,
    startedAt: record.startedAt,
    phaseStartedAt: record.phaseStartedAt,
    outcome: estimate.outcome,
    outcomeKnown: record.outcome !== undefined,
    ...(record.outcome && record.phases.some(({ phase }) => phase === 'cache-lookup')
      ? { cacheLookupOutcome: record.outcome === 'hit' ? ('hit' as const) : ('miss' as const) }
      : {}),
    expectedMs: estimate.expectedMs,
    expectedPhaseMs: estimate.phaseMs[record.phase] ?? null,
    ...(completedPhaseMs ? { completedPhaseMs } : {}),
    basis: estimate.basis,
    plannedPhases: plannedPhases.length ? plannedPhases : null,
    ...(record.missReason ? { missReason: record.missReason } : {}),
    ...(record.missReason && record.missProvisional ? { missProvisional: true as const } : {}),
    placement: record.placement ?? 'local',
    ...(record.waitingOn ? { waitingOn: record.waitingOn } : {}),
    ...(record.waitingFor ? { waitingFor: record.waitingFor } : {}),
    ...(record.activity ? { activity: { ...record.activity } } : {}),
  };
}

/**
 * The run's `bundling` activity with Metro's percent, when the request Metro reports in flight is the one the activity
 * started on: same platform and same start, since both come from the request's `bundle_response_started` record.
 */
export function bundlingActivity(
  activity: BuildActivity | undefined,
  platform: BuildPlatform,
  bundle: MetroBundleState | undefined,
): BuildActivity | undefined {
  if (activity?.name !== 'bundling' || !bundle?.bundling || bundle.percent === undefined) return activity;
  if (bundle.platform !== platform || bundle.startedAt !== activity.startedAt) return activity;
  return { ...activity, percent: bundle.percent };
}

function remainingText(remainingMs: number): string {
  return remainingMs < 60_000 ? 'under a minute left' : `about ${Math.ceil(remainingMs / 60_000)} min left`;
}

function activityText({ name, percent, startedAt }: BuildActivity, now: number): string {
  const what =
    name === 'booting'
      ? 'booting'
      : name === 'waiting-ready'
        ? 'waiting for app ready'
        : percent === undefined
          ? 'bundling JS'
          : `bundling JS ${percent}%`;
  return `${what}, ${formatElapsed(Math.max(0, now - Date.parse(startedAt)))}`;
}

export function buildStatusLine(report: BuildReport, now: number): string {
  const slot = report.slot === 'default' ? '' : ` [${report.slot}]`;
  if (report.state === 'stale') {
    return `build: stale ${report.platform}${slot} record from ${report.startedAt} (its run is gone; the next run replaces it)`;
  }
  const elapsedMs = Math.max(0, now - Date.parse(report.startedAt));
  const remote =
    typeof report.placement === 'object'
      ? ` on ${report.placement.host} (${report.placement.phase}, ${formatElapsed(Math.max(0, now - Date.parse(report.placement.phaseStartedAt)))})`
      : '';
  const waiting = report.waitingOn ? ` on ${report.waitingOn.path}` : '';
  const activity = report.activity ? ` (${activityText(report.activity, now)})` : '';
  const head = `build: ${report.platform}${slot} ${report.phase}${activity}${waiting}${remote}, ${formatElapsed(elapsedMs)} elapsed`;
  if (report.state === 'unknown') return `${head} (its native-run claim cannot be resolved, so it may not be running)`;
  if (report.expectedMs === null || report.phase === 'cleanup') return head;
  const basis = `median of ${plural(report.basis, `${report.outcome} run`)}`;
  const remainingMs = report.expectedMs - Math.max(0, elapsedMs - (report.completedPhaseMs?.cleanup ?? 0));
  return remainingMs > 0
    ? `${head} -- ${remainingText(remainingMs)} (${basis})`
    : `${head} (usually ~${formatElapsed(report.expectedMs)}, ${basis})`;
}
