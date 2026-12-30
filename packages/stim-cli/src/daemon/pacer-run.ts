import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import type { DiskPacerVolume } from '@stim-cli/core/state';
import { createDiskPacer } from './pacer.ts';
import { diskPressure, diskThresholds, volumeThresholds } from './pressure.ts';
import type { DiskPassInput, DiskPassResult, HomePasses } from './passes.ts';
import type { IdlePassInput } from './idle.ts';

export async function runDiskPacer({
  pacer,
  passes,
  intervalMs,
  epoch = pacer.epoch(),
  pending = null,
  act,
  diskPass,
  log,
}: {
  pacer: ReturnType<typeof createDiskPacer>;
  passes: HomePasses;
  intervalMs: number;
  epoch?: number;
  pending?: string | null;
  act: boolean;
  diskPass?: (input: DiskPassInput) => Promise<DiskPassResult>;
  log: IdlePassInput['log'];
}): Promise<{
  pressure: HomePasses['pressure'];
  intervalMs: number;
  pending: string | null;
  status: DiskPacerVolume[];
}> {
  const { config, measured, now, operation } = passes;
  const { thresholds } = diskThresholds(config, operation.env);
  let pressure = passes.pressure;
  if (pacer.epoch() !== epoch) {
    pacer.endPredictive();
  } else {
    pacer.observe(
      measured.measurement.disk.map((volume) => ({
        ...volume,
        level: diskPressure([volume], thresholds).level,
      })),
      now,
    );
    for (const point of passes.firstFree ?? []) pacer.recordFirstFree(point.device, point.startedAt, point.observedAt);
    if (passes.ladder || !act || !config || !diskPass || pressure.level !== 'normal') pacer.endPredictive();
    if (config && diskPass && pressure.level === 'normal') {
      const targetFor = (device: number) =>
        volumeThresholds(
          thresholds,
          measured.measurement.disk.find((entry) => entry.device === device),
        ).highMb;
      const batchEpoch = pacer.epoch();
      for (const target of pacer.targets(targetFor, intervalMs)) {
        if (pacer.epoch() !== batchEpoch) break;
        operation.signal.throwIfAborted();
        try {
          const result = await diskPass({
            act,
            pressure,
            devices: measured.devices,
            sims: measured.sims,
            requested: false,
            target: { device: target.device, freeMb: target.freeMb, observedAt: now },
          });
          passes.actions.push(...result.actions);
          const wokeDuringPass = pacer.epoch() !== batchEpoch;
          if (!wokeDuringPass)
            for (const point of result.firstFree ?? [])
              pacer.recordFirstFree(point.device, point.startedAt, point.observedAt);
          pressure = result.pressure;
          const attempt = result.predictive;
          if (pressure.level !== 'normal') {
            pacer.endPredictive();
            intervalMs = 0;
            pending = 'measured pressure awaits its cleanup turn';
            break;
          }
          if (wokeDuringPass) {
            pacer.endPredictive();
            break;
          }
          if (attempt?.admittedAt !== undefined && attempt.freeMb !== null && attempt.freeMb < attempt.targetFreeMb)
            pacer.recordPredictive(
              attempt.device,
              attempt.freeMb,
              attempt.targetFreeMb,
              attempt.admittedAt,
              attempt.checkedAt,
            );
          else pacer.endPredictive(target.device);
        } catch (error) {
          if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
          operation.signal.throwIfAborted();
          pacer.endPredictive(target.device);
          log(
            'warn',
            'pressure_ladder_failed',
            `predictive disk pass failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }
      }
    }
  }
  const status = pacer.status().flatMap((entry) => {
    const volume = measured.measurement.disk.find(({ device }) => device === entry.device);
    if (!volume) return [];
    const { highMb, criticalMb } = volumeThresholds(thresholds, volume);
    return [
      {
        ...entry,
        volume: volume.volume,
        ...(highMb > 0 ? { highMb } : {}),
        ...(criticalMb > 0 ? { criticalMb } : {}),
      },
    ];
  });
  return { pressure, intervalMs, pending, status };
}
