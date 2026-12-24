import { readJsonObject, isJsonObject } from './json-file.ts';
import { maintenanceStateFile } from './paths.ts';
import type { DiskPacerVolume, GcHistoryStatus } from './daemon.ts';
import type { NdjsonRecord } from './ndjson.ts';

export type MaintenanceMode = 'off' | 'report' | 'on';
export type MaintenanceCheck = 'pressure' | 'size' | 'worktree' | 'sweep' | 'idle';
export type MaintenanceActionKind =
  | 'would-clear-outputs'
  | 'would-trim-cache'
  | 'would-empty-cache'
  | 'would-shutdown-device'
  | 'would-stop-workspace'
  | 'would-remove-worktree'
  | 'would-remove-orphan'
  | 'would-unregister-cache'
  | 'would-delete-parked-device'
  | 'would-delete-devices'
  | 'would-clear-build-dirs'
  | 'would-delete-dependencies'
  | 'would-stop-gradle-daemons'
  | 'would-stop-watchman'
  | 'would-delete-gradle-version'
  | 'would-delete-temp-leftovers'
  | 'would-delete-temp-folders'
  | 'would-delete-derived-data'
  | 'would-delete-test-clones'
  | 'would-delete-trash'
  | 'would-delete-status-caches'
  | 'would-delete-process-locks'
  | 'would-delete-device-lease'
  | 'would-delete-expired-archives'
  | 'would-dormant-stage'
  | 'would-prune-project'
  | 'would-delete-orphaned-devices'
  | 'would-forget-stale-records'
  | 'would-trim-workspace-logs'
  | 'would-delete-recordings'
  | 'would-delete-hosted-devices'
  | 'would-delete-eas-sessions'
  | 'would-delete-archives'
  | 'would-delete-runtime'
  | 'would-delete-system-image'
  | 'would-delete-unavailable-sim';

/** Disk pressure: 0 above every threshold, 1 under the budget floor, 2 under the urgent threshold, 3 under the critical threshold or the hard floor. */
export type DiskPressureLevel = 0 | 1 | 2 | 3;

export interface MaintenanceAction {
  kind: MaintenanceActionKind;
  target: string;
  bytes: number;
  reason: string;
  workspace?: string;
  dir?: string;
  olderThanDays?: number;
  /** For a Cargo target trim: the bytes the target is over its cap, which the trim still covers after its first steps. */
  overBytes?: number;
  check?: 'worktree' | 'sweep' | 'disk' | 'idle';
  /** The disk level that planned a Cargo target trim, a runtime or a DerivedData deletion, 2 for high and 3 for critical, which selects what it removes. */
  level?: 2 | 3;
  /** Why the last acting pass that ran this action kept its target. */
  held?: string;
}

export interface MaintenanceSize {
  name: string;
  dir: string;
  bytes: number;
  measuredAt: number;
  category:
    | 'workspace-outputs'
    | 'build-cache'
    | 'metro-cache'
    | 'compilation-cache'
    | 'ccache'
    | 'owned-devices'
    | 'other';
  workspace?: string;
  idleDays?: number | null;
  blocked?: string;
}

/**
 * A process whose physical footprint, as `top` reports it, is abnormally large. `command` is the one command that
 * safely restarts or stops it, null when Stim knows none; `note` says what that command does.
 */
export interface MemoryCulprit {
  pid: number;
  name: string;
  bytes: number;
  command: string | null;
  note: string | null;
}

export interface MaintenancePressure {
  disk: { volume: string; freeMb: number; totalMb?: number }[];
  memory: {
    level: 'normal' | 'warning' | 'critical' | null;
    availableBytes: number | null;
    pressured: boolean;
    /** Read only while the level is warning or critical; absent otherwise. */
    culprits?: MemoryCulprit[];
  };
  warningSince: number | null;
  diskLevel?: DiskPressureLevel;
}

export interface MaintenancePass {
  startedAt: number;
  durationMs: number;
  trigger: string;
  mode: 'report' | 'on';
  freedBytes: number;
  freedPartial?: true;
  actions: number;
  stopped: 0;
  blocked: string[];
}

export interface MaintenanceRecord extends NdjsonRecord {
  ts: number;
  src: 'maintenance';
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
  event: 'maintenance_pass' | 'maintenance_action' | 'maintenance_skip' | 'maintenance_failure' | 'maintenance_check';
  pass: string;
  trigger: string;
  mode: 'report' | 'on';
}

export type MaintenancePlanPart = 'caps' | 'sweep' | 'worktree' | 'idle';

export interface MaintenanceState {
  version: 1;
  lastAt: Partial<Record<MaintenanceCheck, number>>;
  deferredAt?: Partial<Record<MaintenanceCheck, number>>;
  /** When each check was first deferred for host load, until it next runs. */
  deferredSince?: Partial<Record<MaintenanceCheck, number>>;
  /** When the Cargo target cap last measured its targets on its own, while the size scan was deferred. */
  capAt?: number;
  pressure: MaintenancePressure | null;
  sizes: MaintenanceSize[];
  lastPass: MaintenancePass | null;
  recent: MaintenanceRecord[];
  plan: MaintenanceAction[];
  skipKeys?: string[];
  /**
   * The blocked reasons and skipped targets of each part of the plan, from the last pass that planned it: the cap trims
   * and the sweep, worktree and idle checks. A pass keeps the entries of the parts it does not plan.
   */
  byCheck?: Partial<Record<MaintenancePlanPart, { blocked: string[]; skipKeys: string[] }>>;
  /**
   * The finished worktree the last worktree check kept only for its grace period that becomes removable first, and
   * when. The daemon stays alive until a later check removes it or keeps it for another reason.
   */
  nextRemoval?: { target: string; at: number };
}

export interface CleanupQueueStatus {
  running: { startedAt: string; trigger: string } | null;
  queued: number;
}

export interface MaintenanceStatus {
  diskPacer?: DiskPacerVolume[];
  /** Items moved aside whose estimated disk bytes have not yet been reclaimed. */
  pendingDelete?: { count: number; bytes: number };
  mode: MaintenanceMode;
  invalid?: string;
  lastChecks: { pressure: number | null; size: number | null; worktree: number | null; sweep: number | null };
  pressure: MaintenancePressure | null;
  sizes: MaintenanceSize[];
  lastPass: MaintenancePass | null;
  running: CleanupQueueStatus['running'];
  queued?: number;
  /** The checks deferred for host load now, and since when (epoch ms). Absent when none is. */
  deferred?: { check: MaintenanceCheck; since: number }[];
  recent: MaintenanceRecord[];
  plan: MaintenanceAction[];
  /** The last daemon tick's filesystem-change source. */
  history?: GcHistoryStatus;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nullableNumber = (value: unknown) => value === null || finite(value);
const strings = (value: unknown) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const KINDS: readonly string[] = [
  'would-clear-outputs',
  'would-trim-cache',
  'would-empty-cache',
  'would-shutdown-device',
  'would-stop-workspace',
  'would-remove-worktree',
  'would-remove-orphan',
  'would-unregister-cache',
  'would-delete-parked-device',
  'would-delete-devices',
  'would-clear-build-dirs',
  'would-delete-dependencies',
  'would-stop-gradle-daemons',
  'would-stop-watchman',
  'would-delete-gradle-version',
  'would-delete-temp-leftovers',
  'would-delete-temp-folders',
  'would-delete-derived-data',
  'would-delete-test-clones',
  'would-delete-trash',
  'would-delete-status-caches',
  'would-delete-process-locks',
  'would-delete-device-lease',
  'would-delete-expired-archives',
  'would-dormant-stage',
  'would-prune-project',
  'would-delete-orphaned-devices',
  'would-forget-stale-records',
  'would-trim-workspace-logs',
  'would-delete-recordings',
  'would-delete-hosted-devices',
  'would-delete-eas-sessions',
  'would-delete-archives',
  'would-delete-runtime',
  'would-delete-system-image',
  'would-delete-unavailable-sim',
];

/** Rejects missing, corrupt or unsupported payloads without throwing. */
export function parseMaintenanceState(value: unknown): MaintenanceState | null {
  if (!isJsonObject(value) || value.version !== 1 || !isJsonObject(value.lastAt)) return null;
  if (!Object.values(value.lastAt).every(finite)) return null;
  if (value.skipKeys !== undefined && !strings(value.skipKeys)) return null;
  if (
    value.byCheck !== undefined &&
    (!isJsonObject(value.byCheck) ||
      !Object.values(value.byCheck).every(
        (part) => isJsonObject(part) && strings(part.blocked) && strings(part.skipKeys),
      ))
  )
    return null;
  if (
    value.nextRemoval !== undefined &&
    (!isJsonObject(value.nextRemoval) || typeof value.nextRemoval.target !== 'string' || !finite(value.nextRemoval.at))
  )
    return null;
  if (
    value.deferredAt !== undefined &&
    (!isJsonObject(value.deferredAt) || !Object.values(value.deferredAt).every(finite))
  )
    return null;
  if (
    value.deferredSince !== undefined &&
    (!isJsonObject(value.deferredSince) || !Object.values(value.deferredSince).every(finite))
  )
    return null;
  if (value.capAt !== undefined && !finite(value.capAt)) return null;
  if (
    !Array.isArray(value.sizes) ||
    !value.sizes.every(
      (size) =>
        isJsonObject(size) &&
        typeof size.name === 'string' &&
        typeof size.dir === 'string' &&
        finite(size.bytes) &&
        finite(size.measuredAt) &&
        [
          'workspace-outputs',
          'build-cache',
          'metro-cache',
          'compilation-cache',
          'ccache',
          'owned-devices',
          'other',
        ].includes(String(size.category)) &&
        (size.workspace === undefined || typeof size.workspace === 'string') &&
        (size.blocked === undefined || typeof size.blocked === 'string') &&
        (size.idleDays === undefined || nullableNumber(size.idleDays)),
    )
  )
    return null;
  if (
    !Array.isArray(value.plan) ||
    !value.plan.every(
      (action) =>
        isJsonObject(action) &&
        KINDS.includes(String(action.kind)) &&
        typeof action.target === 'string' &&
        finite(action.bytes) &&
        typeof action.reason === 'string' &&
        (action.workspace === undefined || typeof action.workspace === 'string') &&
        (action.dir === undefined || typeof action.dir === 'string') &&
        (action.olderThanDays === undefined || finite(action.olderThanDays)) &&
        (action.overBytes === undefined || finite(action.overBytes)) &&
        (action.check === undefined || ['worktree', 'sweep', 'disk', 'idle'].includes(String(action.check))) &&
        (action.level === undefined || action.level === 2 || action.level === 3) &&
        (action.held === undefined || typeof action.held === 'string'),
    )
  )
    return null;
  if (
    !Array.isArray(value.recent) ||
    !value.recent.every(
      (record) =>
        isJsonObject(record) &&
        record.src === 'maintenance' &&
        finite(record.ts) &&
        typeof record.msg === 'string' &&
        ['debug', 'info', 'warn', 'error'].includes(String(record.level)) &&
        [
          'maintenance_pass',
          'maintenance_action',
          'maintenance_skip',
          'maintenance_failure',
          'maintenance_check',
        ].includes(String(record.event)) &&
        typeof record.pass === 'string' &&
        typeof record.trigger === 'string' &&
        (record.mode === 'report' || record.mode === 'on'),
    )
  )
    return null;
  if (
    value.lastPass !== null &&
    (!isJsonObject(value.lastPass) ||
      !finite(value.lastPass.startedAt) ||
      !finite(value.lastPass.durationMs) ||
      typeof value.lastPass.trigger !== 'string' ||
      (value.lastPass.mode !== 'report' && value.lastPass.mode !== 'on') ||
      !finite(value.lastPass.freedBytes) ||
      value.lastPass.stopped !== 0 ||
      !finite(value.lastPass.actions) ||
      !strings(value.lastPass.blocked))
  )
    return null;
  if (value.pressure !== null) {
    const pressure = value.pressure;
    if (
      !isJsonObject(pressure) ||
      !Array.isArray(pressure.disk) ||
      !pressure.disk.every(
        (disk) =>
          isJsonObject(disk) &&
          typeof disk.volume === 'string' &&
          finite(disk.freeMb) &&
          (disk.totalMb === undefined || finite(disk.totalMb)),
      ) ||
      !nullableNumber(pressure.warningSince) ||
      (pressure.diskLevel !== undefined && ![0, 1, 2, 3].some((level) => level === pressure.diskLevel)) ||
      !isJsonObject(pressure.memory) ||
      ![null, 'normal', 'warning', 'critical'].includes(pressure.memory.level as string | null) ||
      !nullableNumber(pressure.memory.availableBytes) ||
      typeof pressure.memory.pressured !== 'boolean'
    )
      return null;
  }
  return value as unknown as MaintenanceState;
}

export function readMaintenanceState(): MaintenanceState | null {
  return parseMaintenanceState(readJsonObject(maintenanceStateFile()));
}
