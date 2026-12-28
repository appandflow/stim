import { createAppleServicesObserver } from '../apple-services.ts';
import { PREDICTION_WINDOW_MS } from './pacer.ts';
import { keepReserve } from '../disk-reserve.ts';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { LOG_ROTATE_BYTES, type StimContext } from '@stim-cli/core';
import {
  daemonNdjsonFile,
  readDaemonSnapshot,
  type DaemonLadderAction,
  type DaemonPressure,
  type DaemonMeasurement,
  type DaemonWorkspaceDecision,
  type PressureLevel,
} from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
import { readVolumeSpaceAsync } from '../stimd/passes/budget.ts';
import { runMaintenance } from '../stimd/passes/run.ts';
import { createTieredNdjsonWriter } from '../ndjson.ts';
import { forgetGitReads, openGitReads } from '../workspace/git-reads.ts';
import { loadConfig, type Config } from '../workspace/config.ts';
import { answered } from '../workspace/bounded-read.ts';
import { runBootedParkedPass } from './booted-parked.ts';
import { runDormantDependencies } from './dependencies.ts';
import { createFingerprintPrecompute, type PrecomputeInput } from './fingerprint-precompute.ts';
import { configuredDaemonMode, daemonMode } from './mode.ts';
import { runIdlePass, type IdlePassInput } from './idle.ts';
import { runServiceStopPass } from './service-stops.ts';
import { SIMS_UNLISTED } from '../policy/idle.ts';
import { watchedStep, type DaemonLog } from './step-timing.ts';
import { migrateNoindexFolders } from '../workspace/noindex-folders.ts';
import { idleOutputBytes, runLadder } from './ladder.ts';
import { freeDiskReadings } from './free-disk.ts';
import { measureDisk, measureMemory, measureTick, type TickMeasurement } from './measure.ts';
import type { OwnedDeviceActivity } from '../commands/gc/idle.ts';
import { classifyPressure, diskPressure, diskThresholds, shortVolumeDevices, type DiskThresholds } from './pressure.ts';
import { dormantAfterMs, runDormantPass, sourceDormantAfterMs } from './stages.ts';
import {
  acquireDisk,
  CRITICAL,
  HARD_FLOOR,
  joinablePass,
  LADDER,
  LADDER_CLOCK_SLOTS,
  LANE,
  passIsJoined,
} from './disk-owner.ts';
import { ladderRun } from '../stimd/passes/ladder-run.ts';
import type { LevelRunAction } from '../stimd/passes/level-run.ts';

const LADDER_PACE_FACTOR = 4;
const LADDER_PACE_MAX_MS = 15 * 60_000;
const LADDER_PACE_DISK_DROP_MB = 2048;
const LADDER_PACE_CRITICAL_DROP_MB = 256;
/** A pass that starts and ends with the disk at high and removed less than this counts as one that freed nothing. */
const LADDER_PACE_FREED_BYTES = 100 * 1024 ** 2;
const LADDER_CRITICAL_WAIT_MS = 60_000;
const observeAppleServices = createAppleServicesObserver();
const predictiveClocks = new Map<number, BigInt64Array>();
const RANK: Record<PressureLevel, number> = { normal: 0, high: 1, critical: 2 };

/** What the tick hands the disk owner for one ladder pass; every field crosses to the passes thread. */
export interface DiskPassInput {
  act: boolean;
  pressure: DaemonPressure;
  devices: OwnedDeviceActivity[];
  sims: TickMeasurement['sims'];
  /** A command at the hard floor asked for this tick, so the pass goes first. */
  requested: boolean;
  target?: { device: number; freeMb: number; observedAt: number };
}

export interface DiskPassResult {
  actions: DaemonLadderAction[];
  pressure: DaemonPressure;
  firstFree?: { device: number; startedAt: number; observedAt: number }[];
  predictive?: { device: number; targetFreeMb: number; admittedAt?: number; freeMb: number | null; checkedAt: number };
}

/** Measures disk and memory again and classifies them, carrying the memory warning clock. */
function remeasurer(
  config: Config,
  operation: StimContext,
  classify: (measurement: Pick<TickMeasurement['measurement'], 'disk' | 'memory'>) => DaemonPressure,
): () => Promise<DaemonPressure> {
  return async () => {
    const results = await Promise.allSettled([
      measureDisk(config, operation.signal),
      measureMemory(operation.signal, operation),
    ]);
    const cleanup = results.find((result) => result.status === 'rejected' && isClaimUnavailable(result.reason));
    if (cleanup?.status === 'rejected') throw cleanup.reason;
    operation.signal.throwIfAborted();
    if (results[0].status === 'rejected') throw results[0].reason;
    if (results[1].status === 'rejected') throw results[1].reason;
    return classify({ disk: results[0].value, memory: results[1].value });
  };
}

/**
 * One ladder pass for disk on the disk owner's turn, which every gc deletion of the stim-daemon takes: it waits for the
 * maintenance lane to finish its current unit, or at high its minute, a hard-floor pass first, and measures again before each rung.
 */
export async function runDiskPass(
  input: DiskPassInput,
  log: IdlePassInput['log'],
  operation: StimContext,
  clocks?: BigInt64Array,
): Promise<DiskPassResult> {
  const config = loadConfig();
  if (!config) return { actions: [], pressure: input.pressure };
  const startedAt = Date.now();
  // @ref LLP 0001#one-task-runs-every-gc-deletion -- the ladder and the lane never delete at the same time
  const turn = await acquireDisk(input.requested ? HARD_FLOOR : input.pressure.disk === 'critical' ? CRITICAL : LADDER);
  const closeGitReads = openGitReads(operation);
  try {
    operation.signal.throwIfAborted();
    const { thresholds } = diskThresholds(config);
    let warningSince = input.pressure.memoryWarningSince;
    let latestDisk: DaemonMeasurement['disk'] = [];
    let diskObservedAt = startedAt;
    const readings = freeDiskReadings();
    const remeasure = remeasurer(config, operation, (measurement) => {
      latestDisk = measurement.disk;
      readings.observe(measurement.disk);
      diskObservedAt = Date.now();
      const pressure = classifyPressure({
        ...measurement,
        thresholds,
        previousWarningSince: warningSince,
        now: Date.now(),
      });
      warningSince = pressure.memoryWarningSince;
      return pressure;
    });
    let forecastExpired = false;
    const expired = () => input.target !== undefined && Date.now() - input.target.observedAt >= PREDICTION_WINDOW_MS;
    const available = () =>
      forecastExpired ? null : (latestDisk.find(({ device }) => device === input.target?.device)?.freeMb ?? null);
    let passClocks = clocks;
    const firstFree = new Map<number, number>();
    let admittedAt: number | undefined;
    let pressure = input.pressure;
    const predictive = () =>
      input.target
        ? {
            device: input.target.device,
            targetFreeMb: input.target.freeMb,
            freeMb: available(),
            checkedAt: diskObservedAt,
            ...(admittedAt === undefined ? {} : { admittedAt }),
          }
        : undefined;
    if (input.target) {
      pressure = await remeasure();
      forecastExpired = expired();
      for (const device of predictiveClocks.keys())
        if (!latestDisk.some((reading) => reading.device === device)) predictiveClocks.delete(device);
      const freeMb = available();
      if (pressure.level !== 'normal' || freeMb === null || freeMb >= input.target.freeMb)
        return { actions: [], pressure, predictive: predictive() };
      if (input.act) admittedAt = Date.now();
      passClocks = predictiveClocks.get(input.target.device);
      if (!passClocks) {
        passClocks = new BigInt64Array(Object.keys(LADDER_CLOCK_SLOTS).length);
        predictiveClocks.set(input.target.device, passClocks);
      }
    }
    const pass = runLadder(
      {
        config,
        act: input.act,
        log,
        devices: input.devices,
        sims: input.sims,
        simsFailed: input.sims === null,
        operation,
        only: 'disk',
        restsCleanups: async () =>
          !input.requested &&
          !passIsJoined() &&
          !(await measureDisk(config, operation.signal)).some(({ freeMb }) => freeMb < thresholds.hardFloorMb),
        between: input.target
          ? async () => {
              await turn.boundary();
              forecastExpired = expired();
            }
          : turn.boundary,
        ...(input.act
          ? {
              firstFree: {
                pending: (device: number) => !firstFree.has(device),
                observed: (device: number, at: number) => {
                  if (!firstFree.has(device)) firstFree.set(device, at);
                },
              },
            }
          : {}),
        ...(input.target ? { target: { ...input.target, available }, lastRung: 8 } : {}),
        ...(passClocks ? { clocks: passClocks } : {}),
        remeasure,
      },
      pressure,
    );
    const result =
      !input.act || input.target
        ? await pass
        : await joinablePass(
            input.pressure.disk,
            'pressure',
            () => pass,
            ({ actions, pressure: measuredPressure }) => ladderRun(input.pressure.disk, measuredPressure, actions),
          );
    // @ref LLP 0001#a-pass-logs-its-measured-free-disk -- one record per pass, from readings the ladder took
    readings.logPass(log, { act: input.act, level: input.pressure.disk, actions: result.actions });
    return {
      ...result,
      ...(firstFree.size
        ? { firstFree: [...firstFree].map(([device, observedAt]) => ({ device, startedAt, observedAt })) }
        : {}),
      ...(input.target ? { predictive: predictive() } : {}),
    };
  } finally {
    closeGitReads();
    if (input.act && input.target) keepReserve();
    turn.release();
  }
}

interface HomePassPhases {
  measureMs: number;
  idleMs: number;
  dormantMs: number;
  ladderMs: number;
}

/**
 * The last pressure ladder pass: the disk and memory levels and each measured volume's free disk and level it started
 * at, keyed by device id, whether its actions freed enough to run the next at once, how long it took and when it ended.
 */
export interface LadderPass {
  disk: PressureLevel;
  memory: PressureLevel;
  volumes: Record<string, { freeMb: number; level: PressureLevel }>;
  freed: boolean;
  durationMs: number;
  endedAt: number;
}

export interface HomePasses {
  config: Config | null;
  now: number;
  measured: TickMeasurement;
  workspaces: DaemonWorkspaceDecision[];
  pressure: DaemonPressure;
  actions: DaemonLadderAction[];
  phases: HomePassPhases;
  operation: StimContext;
  /** The ladder pass to hand to the next tick as `lastLadder`; null while the level is normal. */
  ladder: LadderPass | null;
  firstFree?: DiskPassResult['firstFree'];
}

function volumeReadings(
  measurement: TickMeasurement['measurement'],
  thresholds: DiskThresholds,
): LadderPass['volumes'] {
  return Object.fromEntries(
    measurement.disk.map((volume) => [
      String(volume.device ?? volume.volume),
      { freeMb: volume.freeMb, level: diskPressure([volume], thresholds).level },
    ]),
  );
}

function ladderDue(last: LadderPass, pressure: DaemonPressure, volumes: LadderPass['volumes'], now: number): boolean {
  if (last.freed || RANK[pressure.disk] > RANK[last.disk] || RANK[pressure.memory] > RANK[last.memory]) return true;
  for (const [key, volume] of Object.entries(volumes)) {
    const before = last.volumes[key];
    const dropMb = volume.level === 'critical' ? LADDER_PACE_CRITICAL_DROP_MB : LADDER_PACE_DISK_DROP_MB;
    if (!before || before.freeMb - volume.freeMb >= dropMb || RANK[volume.level] > RANK[before.level]) return true;
  }
  const maxWaitMs = pressure.level === 'critical' ? LADDER_CRITICAL_WAIT_MS : LADDER_PACE_MAX_MS;
  return now - last.endedAt >= Math.min(maxWaitMs, LADDER_PACE_FACTOR * last.durationMs);
}

/**
 * One measurement, the activity pass (the idle stage, taking every workspace idle 2 minutes while the memory level is
 * high or critical and deleting only outputs on a short volume while disk alone is, then the dormant stage) and the
 * pressure ladder while the level stays above normal, in this process, as the daemon runs them each tick. `act: false` decides and logs without acting. `memoryWarningSince` carries the
 * memory warning clock from the last tick. After a ladder pass that freed nothing (`lastLadder`), the ladder waits
 * four times that pass's duration, at most 15 minutes or, while the level is critical, one minute, before it runs again,
 * unless the disk or memory level rose, a measured volume is new, reached a higher level or lost free space since that
 * pass (256 MB on a critical volume, 2 GB on any other), or `requested` says a command asked for this tick.
 * The tick runs the rungs that relieve memory; the disk rungs run on the disk owner through `diskPass`
 * (`runDiskPass`), and the tick waits for them.
 */
export async function runHomePasses(input: HomePassesInput): Promise<HomePasses> {
  const operation = processContext(process.cwd(), input.signal ?? new AbortController().signal);
  const closeGitReads = openGitReads(operation);
  try {
    return await homePasses(input, operation);
  } finally {
    closeGitReads();
  }
}

interface HomePassesInput {
  act: boolean;
  log: IdlePassInput['log'];
  memoryWarningSince?: string | null;
  signal?: AbortSignal;
  lastLadder?: LadderPass | null;
  requested?: boolean;
  /** Runs the disk pass on the disk owner, the passes thread; without it the pass runs in this thread. */
  diskPass?: (input: DiskPassInput) => Promise<DiskPassResult>;
  /**
   * Runs after the dormant stage and before the ladder, so what a waiting command needs, such as boot reclaim, never
   * waits for a disk pass that waits for the maintenance lane.
   */
  beforeLadder?: (reading: { measured: TickMeasurement; operation: StimContext }) => Promise<void>;
}

async function homePasses(
  {
    act,
    log,
    memoryWarningSince = null,
    lastLadder = null,
    requested = false,
    diskPass,
    beforeLadder,
  }: HomePassesInput,
  operation: StimContext,
): Promise<HomePasses> {
  let mark = performance.now();
  const lap = () => {
    const at = performance.now();
    const ms = Math.round(at - mark);
    mark = at;
    return ms;
  };
  const config = loadConfig();
  const now = Date.now();
  const measured = await watchedStep(log, 'measure', () =>
    measureTick(config, now, { signal: operation.signal, operation, appleServices: true }),
  );
  operation.signal.throwIfAborted();
  const measureMs = lap();
  if (measured.measurement.appleServices) {
    const observed = observeAppleServices(measured.measurement.appleServices);
    measured.measurement.appleServices = observed.status;
    for (const line of observed.lines) log('info', 'apple_service', line);
  }
  const { thresholds, error } = diskThresholds(config);
  if (error) log('warn', 'pressure_settings_invalid', `${error}; that disk threshold is off until it is fixed`);
  let warningSince = memoryWarningSince;
  const classify = (measurement: Pick<TickMeasurement['measurement'], 'disk' | 'memory'>): DaemonPressure => {
    const pressure = classifyPressure({
      ...measurement,
      thresholds,
      previousWarningSince: warningSince,
      now: Date.now(),
    });
    warningSince = pressure.memoryWarningSince;
    return pressure;
  };
  let pressure = classify(measured.measurement);
  const memoryLevel = measured.measurement.memory.level;
  const parkedActions = await watchedStep(log, 'booted_parked', () =>
    runBootedParkedPass({
      sims: measured.sims,
      memory: memoryLevel !== 'normal' ? memoryLevel : pressure.memory !== 'normal' ? 'warning' : memoryLevel,
      act,
      log,
      operation,
    }),
  );
  operation.signal.throwIfAborted();
  const workspaces = await watchedStep(log, 'idle_stage', () =>
    runIdlePass({
      config,
      now,
      sims: measured.sims,
      simsError: measured.simsError,
      devices: measured.devices,
      act,
      log,
      operation,
      // @ref LLP 0001#the-2-minute-idle-stop-is-for-memory -- a stop frees memory, not disk
      ...(pressure.memory !== 'normal' ? { pressure: { level: pressure.memory, reasons: pressure.reasons } } : {}),
      // @ref LLP 0001#each-rung-frees-only-the-volumes-under-pressure -- the idle stage deletes outputs on short volumes only
      ...(pressure.disk !== 'normal'
        ? {
            disk: {
              volumes: shortVolumeDevices(measured.measurement.disk, thresholds, 'high'),
              critical: shortVolumeDevices(measured.measurement.disk, thresholds, 'critical'),
            },
          }
        : {}),
    }),
  );
  operation.signal.throwIfAborted();
  // @ref LLP 0027#the-idle-pass-stops-services -- a stopped service frees memory; Stim cannot see its clients
  await watchedStep(log, 'service_stops', () => runServiceStopPass({ config, act, log, operation }));
  operation.signal.throwIfAborted();
  const actions: DaemonLadderAction[] = [
    ...parkedActions,
    ...(pressure.memory === 'normal'
      ? []
      : workspaces.flatMap((entry) =>
          entry.outcome === 'idle' || entry.outcome === 'would-idle'
            ? [
                {
                  rung: 1,
                  kind: 'idle-stage',
                  target: entry.path,
                  workspace: entry.path,
                  outcome: entry.outcome === 'idle' ? ('done' as const) : ('would' as const),
                  bytes: entry.freedBytes ?? 0,
                  ...(entry.freedPartial ? { partial: true as const } : {}),
                  detail: entry.detail,
                  ...(entry.outcome === 'idle' ? { restore: 'stim revive' } : {}),
                },
              ]
            : [],
        )),
  ];
  const idleMs = lap();
  if (act) forgetGitReads(operation);
  const reading = { devices: measured.devices, simsFailed: measured.sims === null, operation };
  actions.push(...(await runDormantPass({ config, act, log, ...reading })));
  operation.signal.throwIfAborted();
  const dormantMs = lap();
  await beforeLadder?.({ measured, operation });
  operation.signal.throwIfAborted();
  lap();
  let ladderPass: LadderPass | null = null;
  const firstFree: NonNullable<DiskPassResult['firstFree']> = [];
  const level = pressure.level;
  const volumes = volumeReadings(measured.measurement, thresholds);
  if (
    config &&
    level !== 'normal' &&
    lastLadder &&
    !requested &&
    !ladderDue(lastLadder, pressure, volumes, Date.now())
  ) {
    ladderPass = lastLadder;
    log(
      'debug',
      'pressure_ladder_paced',
      `the pressure ladder waits: its last pass freed nothing in ${lastLadder.durationMs}ms`,
      { level, lastDurationMs: lastLadder.durationMs, lastEndedAt: new Date(lastLadder.endedAt).toISOString() },
    );
  } else if (config && level !== 'normal') {
    const before = pressure;
    const started = Date.now();
    const ladderActions: DaemonLadderAction[] = [];
    if (pressure.memory !== 'normal') {
      const memory = await runLadder(
        {
          config,
          act,
          log,
          ...reading,
          sims: measured.sims,
          only: 'memory',
          remeasure: remeasurer(config, operation, classify),
        },
        pressure,
      );
      ladderActions.push(...memory.actions);
      pressure = memory.pressure;
    }
    if (pressure.disk !== 'normal')
      try {
        const request: DiskPassInput = {
          act,
          pressure,
          devices: measured.devices,
          sims: measured.sims,
          requested,
        };
        const disk = await (diskPass ? diskPass(request) : runDiskPass(request, log, operation));
        ladderActions.push(...disk.actions);
        firstFree.push(...(disk.firstFree ?? []));
        pressure = disk.pressure;
      } catch (failure) {
        if (isClaimUnavailable(failure) || (failure instanceof Error && 'reportCleanup' in failure)) throw failure;
        operation.signal.throwIfAborted();
        log(
          'warn',
          'pressure_ladder_failed',
          `the disk pass failed: ${failure instanceof Error ? failure.message : String(failure)}`,
        );
      }
    actions.push(...ladderActions);
    const endedAt = Date.now();
    const freedBytes = ladderActions
      .filter((action) => action.outcome === 'done' || action.outcome === 'failed')
      .reduce((bytes, action) => bytes + action.bytes, 0);
    const heldAtHigh = [before, pressure].every(({ disk, memory }) => disk === 'high' && memory === 'normal');
    ladderPass = {
      disk: before.disk,
      memory: before.memory,
      volumes,
      // @ref LLP 0001#a-ladder-pass-that-frees-nothing-waits -- actions that freed next to nothing are no progress
      freed: freedBytes >= (heldAtHigh ? LADDER_PACE_FREED_BYTES : 1),
      durationMs: endedAt - started,
      endedAt,
    };
  }
  operation.signal.throwIfAborted();
  const ladderMs = lap();
  return {
    config,
    now,
    measured,
    workspaces,
    pressure,
    actions,
    phases: { measureMs, idleMs, dormantMs, ladderMs },
    operation,
    ladder: ladderPass,
    ...(firstFree.length ? { firstFree } : {}),
  };
}

export interface MaintenanceLane {
  /** Starts the slow passes from this tick's passes, unless the last ones still run. */
  start(passes: Pick<HomePasses, 'config' | 'measured' | 'operation' | 'workspaces' | 'pressure'>, act: boolean): void;
  running(): boolean;
  /** The actions the slow passes took since the last call. */
  take(): DaemonLadderAction[];
  /** Resolves once no slow pass runs. */
  settled(): Promise<void>;
}

/**
 * The daemon's slow passes, beside its tick instead of in it: the fingerprint precompute of the live workspaces whose
 * HEAD, lockfile or install stamp changed, then on a disk owner's turn each an automatic maintenance pass and the
 * dormant stage's dependency step, which give the turn to a waiting ladder pass between units, from the
 * measurement of the tick that started them, one at a time, so a slow git fetch, `gh` call or size scan never holds
 * the tick that serves waiting runs. Each logs a `daemon_maintenance` record with its phases; one that throws is
 * logged and the next tick starts them again.
 */
export function createMaintenanceLane(
  log: (
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    msg: string,
    fields?: Record<string, unknown>,
  ) => void,
  precompute: { run(input: PrecomputeInput, act: boolean): Promise<void> } = createFingerprintPrecompute(log),
  dependencyCadence: BigInt64Array = new BigInt64Array(1),
): MaintenanceLane {
  let current: Promise<void> | null = null;
  let failure: unknown;
  let taken: DaemonLadderAction[] = [];
  return {
    start({ config, measured, operation, workspaces, pressure }, act) {
      if (current) return;
      const started = performance.now();
      let mark = started;
      const lap = () => {
        const at = performance.now();
        const ms = Math.round(at - mark);
        mark = at;
        return ms;
      };
      const loopDelay = monitorEventLoopDelay();
      loopDelay.enable();
      current = (async () => {
        // @ref LLP 0028#an-existing-home-renames-each-folder-once-nothing-holds-it -- report mode writes nothing
        if (act)
          try {
            for (const rename of migrateNoindexFolders())
              log(
                rename.moved ? 'info' : 'debug',
                'noindex_rename',
                rename.moved ? `renamed ${rename.from} to ${rename.to}` : `kept ${rename.from}: ${rename.kept}`,
              );
          } catch (error) {
            log('warn', 'noindex_rename', error instanceof Error ? error.message : String(error));
          }
        const reading = { devices: measured.devices, simsFailed: measured.sims === null, operation };
        await watchedStep(log, 'fingerprint_precompute', () =>
          precompute.run({ config, workspaces, pressure, operation }, act),
        ).catch((error: unknown) => {
          if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
          operation.signal.throwIfAborted();
          log('warn', 'daemon_fingerprint_precompute', error instanceof Error ? error.message : String(error));
        });
        const fingerprintMs = lap();
        // @ref LLP 0001#one-task-runs-every-gc-deletion -- maintenance first; each step takes its own turn
        const turn = await acquireDisk(LANE);
        let holding = true;
        const release = () => {
          if (holding) turn.release();
          holding = false;
        };
        try {
          operation.signal.throwIfAborted();
          const maintain = (onAction?: (action: LevelRunAction) => void) =>
            runMaintenance('daemon', {
              report: !act,
              tick: { operation, measured },
              between: turn.boundary,
              deleted: release,
              ...(onAction ? { onAction } : {}),
            });
          const done: LevelRunAction[] = [];
          // @ref LLP 0001#every-gc-joins-a-pass-under-way -- a gc at normal joins the lane's acting maintenance pass
          await watchedStep(log, 'maintenance', () =>
            act
              ? joinablePass(
                  'normal',
                  'maintenance',
                  (emit) =>
                    maintain((action) => {
                      done.push(action);
                      emit(action);
                    }),
                  () => ({ ...ladderRun('normal', pressure, []), actions: done }),
                  'lane',
                )
              : maintain(),
          );
        } finally {
          release();
        }
        const maintenanceMs = lap();
        const dependencyTurn = await acquireDisk(LANE);
        try {
          operation.signal.throwIfAborted();
          const closeGitReads = openGitReads(operation);
          try {
            taken.push(
              ...(await runDormantDependencies({
                config,
                act,
                log,
                ...reading,
                cadence: dependencyCadence,
                between: dependencyTurn.boundary,
                marks: true,
              })),
            );
          } finally {
            closeGitReads();
          }
        } finally {
          if (act) keepReserve();
          dependencyTurn.release();
        }
        const dependenciesMs = lap();
        const tookMs = Math.round(performance.now() - started);
        log('debug', 'daemon_maintenance', `maintenance ${tookMs}ms`, {
          tookMs,
          phases: { fingerprintMs, maintenanceMs, dependenciesMs },
          eventLoopDelay: {
            maxMs: Math.round(loopDelay.max / 1e6),
            p99Ms: Math.round(loopDelay.percentile(99) / 1e6),
          },
        });
      })()
        .catch((error: unknown) => {
          const cleanup = error instanceof Error && 'reportCleanup' in error;
          if (cleanup) failure = error;
          if (operation.signal.aborted && !cleanup)
            log('debug', 'daemon_maintenance_aborted', 'the maintenance pass was stopped');
          else log('warn', 'daemon_maintenance_failed', error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          loopDelay.disable();
          current = null;
        });
    },
    running: () => current !== null,
    take() {
      const actions = taken;
      taken = [];
      return actions;
    },
    settled: async () => {
      await current;
      if (failure) throw failure;
    },
  };
}

/**
 * The pressure ladder in this process, for a command with no daemon holding the home: from rung 2, because rung 1's
 * idle stage is the daemon's activity pass. Measures and lists devices only when the level is above normal, and
 * nothing while `daemon.mode` is off. Logs to `daemon.ndjson` under `trigger`.
 */
async function runCommandLadder(
  trigger: string,
  env: NodeJS.ProcessEnv,
  protectedRoot?: string,
  headroom?: HeadroomRun,
): Promise<void> {
  const mode = daemonMode(env);
  const config = loadConfig();
  if (!config || (!headroom && mode === 'off')) return;
  const { thresholds } = diskThresholds(config, env);
  let warningSince = readDaemonSnapshot()?.pressure?.memoryWarningSince ?? null;
  const readings = freeDiskReadings();
  const classify = async (): Promise<DaemonPressure> => {
    if (headroom) {
      const pressure = await headroomPressure(config, headroom, protectedRoot);
      if (headroom.disk) readings.observe(headroom.disk);
      return pressure;
    }
    const [disk, memory] = await Promise.all([measureDisk(config), measureMemory()]);
    readings.observe(disk);
    const pressure = classifyPressure({
      disk,
      memory,
      thresholds,
      previousWarningSince: warningSince,
      now: Date.now(),
    });
    warningSince = pressure.memoryWarningSince;
    return pressure;
  };
  const pressure = await classify();
  if (pressure.level === 'normal') return;
  const measured = await measureTick(
    config,
    Date.now(),
    headroom ? { probe: false, signal: headroom.stop, operation: headroom.operation, disk: headroom.disk } : {},
  );
  const writer = createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES });
  const act = headroom?.act ?? mode === 'on';
  const log: DaemonLog = (level, event, msg, fields = {}) => {
    if (headroom && event === 'pressure_action' && (fields.outcome === 'done' || fields.outcome === 'failed'))
      headroom.acted = true;
    writer.write({ src: trigger, level, event, msg, ...fields });
  };
  try {
    const { actions } = await runLadder(
      {
        config,
        act,
        log,
        devices: measured.devices,
        sims: measured.sims,
        simsFailed: measured.sims === null,
        remeasure: classify,
        fromRung: 2,
        // @ref LLP 0003#never-from-a-build-command -- the build is about to read those caches
        lastRung: 8,
        ...(protectedRoot ? { protectedRoot } : {}),
        ...(headroom
          ? {
              headroom,
              operation: headroom.operation,
              stop: headroom.stop,
              volume: headroom.device,
              between: headroom.between,
            }
          : {}),
      },
      pressure,
    );
    readings.logPass(log, { act, level: pressure.level, actions });
  } finally {
    writer.close();
  }
}

/** What a ladder run for a build's headroom judges by: the build's device, the target there, and when to stop. */
interface HeadroomRun {
  disk?: DaemonMeasurement['disk'];
  act: boolean;
  deadline: number;
  device: number;
  freeMb: number;
  operation: StimContext;
  /** Aborts when the build is cancelled or the run's deadline passes. */
  stop: AbortSignal;
  between?: () => Promise<void>;
  /** An action that removed something, or failed, has been logged since the build device was last measured. */
  acted: boolean;
  /** The build device's free space at the last measurement. */
  lastFreeMb: number | null;
  /** Such an action left the build device's free space no higher: the rungs cannot help it, so the run ends. */
  helpless: boolean;
}

const NORMAL_PRESSURE: DaemonPressure = {
  level: 'normal',
  disk: 'normal',
  memory: 'normal',
  reasons: [],
  memoryWarningSince: null,
};

/**
 * The level of a headroom run: high while the build's device has less free than the target, else normal. It ignores
 * every other volume and memory, and is normal once `stop` aborts or once an action that removed something left the
 * build device's free space no higher, which ends the run between two rungs or two actions.
 */
async function headroomPressure(
  config: Config,
  headroom: HeadroomRun,
  protectedRoot?: string,
): Promise<DaemonPressure> {
  if (headroom.stop.aborted || Date.now() >= headroom.deadline || headroom.helpless) return NORMAL_PRESSURE;
  let disk;
  try {
    disk = await answered(
      'headroom volumes',
      () => measureDisk(config, headroom.stop),
      Math.max(0, headroom.deadline - Date.now()),
      headroom.stop,
    );
    if (protectedRoot && !disk.some((entry) => entry.device === headroom.device)) {
      disk = await readVolumeSpaceAsync([protectedRoot], headroom.stop, { deadline: headroom.deadline });
    }
    headroom.disk = disk;
  } catch (error) {
    if (headroom.stop.aborted) return NORMAL_PRESSURE;
    throw error;
  }
  // @ref LLP 0006#only-the-builds-own-device-counts -- other volumes do not help this build
  const volume = disk.find((entry) => entry.device === headroom.device);
  if (!volume) return NORMAL_PRESSURE;
  if (headroom.acted && headroom.lastFreeMb !== null && volume.freeMb <= headroom.lastFreeMb) headroom.helpless = true;
  headroom.acted = false;
  headroom.lastFreeMb = volume.freeMb;
  if (volume.freeMb >= headroom.freeMb || headroom.helpless) return NORMAL_PRESSURE;
  return {
    ...NORMAL_PRESSURE,
    level: 'high',
    disk: 'high',
    reasons: [
      `${(volume.freeMb / 1024).toFixed(1)} GB free on ${volume.volume}, under the ${(headroom.freeMb / 1024).toFixed(1)} GB the next build needs`,
    ],
  };
}

/**
 * The idle stage's decisions as rung 1 actions: each workspace it stopped, would stop or failed to stop, with the build
 * output bytes it freed or, in a dry run, would delete under `disk`, the pressure input the idle pass ran with.
 */
async function idleStageActions(
  entries: readonly DaemonWorkspaceDecision[],
  config: Config,
  disk: IdlePassInput['disk'],
  operation: StimContext | undefined,
): Promise<DaemonLadderAction[]> {
  const actions: DaemonLadderAction[] = [];
  for (const entry of entries) {
    if (entry.outcome !== 'idle' && entry.outcome !== 'would-idle' && entry.outcome !== 'failed') continue;
    actions.push({
      rung: 1,
      kind: 'idle-stage',
      target: entry.path,
      workspace: entry.path,
      outcome: entry.outcome === 'idle' ? 'done' : entry.outcome === 'would-idle' ? 'would' : 'failed',
      bytes:
        entry.freedBytes ??
        (entry.outcome === 'would-idle' ? await idleOutputBytes(entry.path, config, disk, operation) : 0),
      ...(entry.freedPartial ? { partial: true as const } : {}),
      detail: entry.detail,
      ...(entry.outcome === 'idle' ? { restore: 'stim revive' } : {}),
    });
  }
  return actions;
}

/**
 * What the idle stage of the next daemon tick at normal pressure would do, from its dry run: each workspace idle past
 * `idle.minutes` that it would stop; it keeps their build outputs, so each row frees 0 bytes. Empty without a Stim
 * config or unless `daemon.mode` is on, since no other mode stops anything.
 */
export async function previewIdleStage(operation?: StimContext): Promise<DaemonLadderAction[]> {
  const config = loadConfig();
  if (!config || daemonMode(operation?.env ?? process.env, config) !== 'on') return [];
  const now = Date.now();
  const measured = await measureTick(config, now, { record: false, signal: operation?.signal, operation });
  const entries = await runIdlePass({
    config,
    now,
    sims: measured.sims,
    simsError: measured.simsError,
    devices: measured.devices,
    focused: measured.focused ?? [],
    act: false,
    log: () => {},
    ...(operation ? { operation } : {}),
  });
  for (const entry of entries)
    if (entry.outcome === 'kept' && entry.detail.startsWith(SIMS_UNLISTED)) entry.outcome = 'failed';
  return idleStageActions(entries, config, undefined, operation);
}

export interface ForcedLadder {
  /** The level the machine measures now; the forced run ignores it. */
  pressure: DaemonPressure;
  /** Each workspace with something running, as the activity pass decides at `idle.minutes`; empty when acting. */
  running: DaemonWorkspaceDecision[];
  levels: { level: 'high' | 'critical'; actions: DaemonLadderAction[] }[];
}

/**
 * The pressure ladder forced to each of `levels` whatever the machine measures, every rung in order without stopping
 * once the level clears: the idle stage (for every workspace idle 2 minutes or more while the measured memory level is
 * above normal, else at `idle.minutes`), then each ladder rung (rungs 8, 9 and 10 only at critical). `stim gc` runs one
 * level with `act`; `stim gc --dry-run` previews it, measuring what each action would free. Logs to `daemon.ndjson`
 * under `trigger` when acting. Null without a Stim config.
 */
export async function runForcedLadder({
  levels,
  act,
  why,
  trigger,
  operation,
  protectedRoot,
  measured: atMeasuredLevel = false,
  between,
}: {
  levels: readonly ('high' | 'critical')[];
  act: boolean;
  why: string;
  trigger: string;
  operation?: StimContext;
  /** The workspace of the command that runs the ladder, which no rung takes. */
  protectedRoot?: string;
  /** The level is the one the machine measured, not one the caller chose, so critical disk rungs recheck free space. */
  measured?: boolean;
  between?: () => Promise<void>;
}): Promise<ForcedLadder | null> {
  const config = loadConfig();
  if (!config) return null;
  const now = Date.now();
  const measured = await measureTick(config, now, { record: act });
  const { thresholds } = diskThresholds(config);
  const pressure = classifyPressure({
    ...measured.measurement,
    thresholds,
    previousWarningSince: readDaemonSnapshot()?.pressure?.memoryWarningSince ?? null,
    now,
  });
  const writer = act ? createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES }) : null;
  const log: IdlePassInput['log'] = (logLevel, event, msg, fields = {}) =>
    writer?.write({ src: trigger, level: logLevel, event, msg, ...fields });
  try {
    const reading = {
      config,
      now,
      sims: measured.sims,
      simsError: measured.simsError,
      devices: measured.devices,
      focused: measured.focused ?? [],
      log,
      ...(protectedRoot ? { protectedRoot } : {}),
      ...(operation ? { operation } : {}),
    };
    const running = act ? [] : await runIdlePass({ ...reading, act: false });
    const disk = atMeasuredLevel ? { volumes: shortVolumeDevices(measured.measurement.disk, thresholds, 'high') } : {};
    const result: ForcedLadder['levels'] = [];
    for (const level of levels) {
      const actions = await idleStageActions(
        await runIdlePass({
          ...reading,
          act,
          disk: atMeasuredLevel
            ? { ...disk, critical: shortVolumeDevices(measured.measurement.disk, thresholds, 'critical') }
            : level === 'critical'
              ? { ...disk, critical: true as const }
              : disk,
          // @ref LLP 0001#the-2-minute-idle-stop-is-for-memory -- a stop frees memory, not disk
          ...(pressure.memory === 'normal' ? {} : { pressure: { level, reasons: [why] } }),
        }),
        config,
        disk,
        operation,
      );
      const ladder = await runLadder(
        {
          config,
          act,
          log,
          devices: measured.devices,
          sims: measured.sims,
          simsFailed: measured.sims === null,
          remeasure: async () => pressure,
          force: { level, why, measured: atMeasuredLevel },
          measure: !act,
          operation,
          ...(act && between ? { between } : {}),
          ...(protectedRoot ? { protectedRoot } : {}),
        },
        pressure,
      );
      result.push({ level, actions: [...actions, ...ladder.actions] });
    }
    return { pressure, running, levels: result };
  } finally {
    writer?.close();
  }
}

/**
 * What `stim gc` runs at every level for each workspace with no activity for `idle.dormantDays`: the dormant stage (its
 * owned devices deleted, its logs archived), then the dormant step the daemon runs hourly: its regenerable build
 * outputs, then the node_modules and Pods of linked worktrees. Logs to `daemon.ndjson` under `trigger` when acting. Empty without a Stim config or
 * with the stage off.
 */
export async function runDormantReduction({
  act,
  trigger,
  operation,
  protectedRoot,
  walkUnknown,
  between,
  throttleOutputs = true,
}: {
  act: boolean;
  trigger: string;
  operation?: StimContext;
  protectedRoot?: string;
  walkUnknown?: false;
  between?: () => Promise<void>;
  throttleOutputs?: boolean;
}): Promise<DaemonLadderAction[]> {
  const config = loadConfig();
  const afterMs = dormantAfterMs(config);
  if (!config || (afterMs <= 0 && sourceDormantAfterMs(config) <= 0)) return [];
  const measured = await measureTick(config, Date.now(), {
    probe: act,
    signal: operation?.signal,
    operation,
  });
  const writer = act ? createTieredNdjsonWriter(daemonNdjsonFile(), { maxBytes: LOG_ROTATE_BYTES }) : null;
  const log: IdlePassInput['log'] = (logLevel, event, msg, fields = {}) =>
    writer?.write({ src: trigger, level: logLevel, event, msg, ...fields });
  const reading = {
    devices: measured.devices,
    simsFailed: measured.sims === null,
    operation,
    ...(protectedRoot ? { protectedRoot } : {}),
  };
  try {
    const actions: DaemonLadderAction[] = [];
    if (afterMs > 0) actions.push(...(await runDormantPass({ config, act, log, ...reading })));
    actions.push(
      ...(await runDormantDependencies({
        config,
        act,
        log,
        ...reading,
        force: true,
        ...(act && between ? { between } : {}),
        throttleOutputs,
        ...(walkUnknown === false ? { walkUnknown } : {}),
      })),
    );
    return actions;
  } finally {
    writer?.close();
  }
}

export interface HeadroomRequest {
  headroom: {
    device: number;
    freeMb: number;
    protectedRoot: string;
    deadline: number;
  };
}

export interface HeadroomReply {
  headroom: true;
}

/**
 * Runs a build's headroom ladder on its disk-owner turn, high rungs 2-8 on the build device only. It remeasures
 * before acting and stops at the target, deadline or cancellation, leaving an in-flight unit to settle.
 */
export async function runLadderToFree({
  operation,
  signal,
  device,
  freeMb,
  protectedRoot,
  between,
  deadline = Date.now() + 60_000,
  act = daemonMode(operation.env) === 'on',
}: {
  operation: StimContext;
  signal: AbortSignal;
  device: number;
  freeMb: number;
  protectedRoot: string;
  between?: () => Promise<void>;
  deadline?: number;
  act?: boolean;
}): Promise<void> {
  if (Date.now() >= deadline) return;
  const stop = AbortSignal.any([
    signal,
    operation.signal,
    AbortSignal.timeout(Math.max(0, Math.ceil(deadline - Date.now()))),
  ]);
  try {
    await runCommandLadder('command', operation.env, protectedRoot, {
      device,
      freeMb,
      operation,
      stop,
      act: act && (configuredDaemonMode() ?? 'on') === 'on',
      deadline,
      acted: false,
      lastFreeMb: null,
      helpless: false,
      ...(between ? { between } : {}),
    });
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    signal.throwIfAborted();
  }
}
