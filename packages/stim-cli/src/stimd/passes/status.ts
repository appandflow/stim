import {
  readMaintenanceState,
  daemonClaimRoot,
  isJsonObject,
  readDaemonSnapshot,
  type CleanupQueueStatus,
  type MaintenanceCheck,
  type MaintenanceStatus,
} from '@stim-cli/core/state';
import { readClaimSet } from '@stim-cli/core/ownership-claim';
import { formatBytes } from '../../fs-util.ts';
import { resolveMaintenanceSettings } from './settings.ts';
import { diskPacerVolumes } from '../../daemon/pacer.ts';

const CHECKS: readonly MaintenanceCheck[] = ['pressure', 'size', 'worktree', 'sweep', 'idle'];

function parseQueue(value: unknown): CleanupQueueStatus | null {
  if (!isJsonObject(value) || typeof value.queued !== 'number' || !Number.isInteger(value.queued) || value.queued < 0)
    return null;
  const running = value.running;
  if (running === null) return { running: null, queued: value.queued };
  if (!isJsonObject(running) || typeof running.startedAt !== 'string' || typeof running.trigger !== 'string')
    return null;
  return { running: { startedAt: running.startedAt, trigger: running.trigger }, queued: value.queued };
}

export function maintenanceStatus(env: NodeJS.ProcessEnv = process.env): MaintenanceStatus {
  const state = readMaintenanceState();
  const snapshot = readDaemonSnapshot();
  const history = snapshot?.history;
  const holder = readClaimSet(daemonClaimRoot()).live.find((entry) => entry.mode === 'shared');
  const queue = parseQueue(holder?.details.cleanup);
  const diskPacer = holder && snapshot?.pid === holder.owner.pid ? diskPacerVolumes(snapshot.diskPacer) : [];
  const settings = resolveMaintenanceSettings(undefined, env);
  const deferred = CHECKS.flatMap((check) => {
    const since = state?.deferredSince?.[check];
    return since === undefined ? [] : [{ check, since }];
  });
  return {
    mode: settings.mode,
    ...(settings.invalid ? { invalid: settings.invalid } : {}),
    lastChecks: {
      pressure: state?.lastAt.pressure ?? null,
      size: state?.lastAt.size ?? null,
      worktree: state?.lastAt.worktree ?? null,
      sweep: state?.lastAt.sweep ?? null,
    },
    pressure: state?.pressure ?? null,
    sizes: state?.sizes ?? [],
    lastPass: state?.lastPass ?? null,
    running: queue?.running ?? null,
    queued: queue?.queued ?? 0,
    ...(deferred.length ? { deferred } : {}),
    recent: state?.recent ?? [],
    plan: state?.plan ?? [],
    ...(history ? { history } : {}),
    ...(diskPacer.length ? { diskPacer } : {}),
  };
}

export function maintenanceLine(status: MaintenanceStatus, includeLabel = true): string | null {
  if (status.mode === 'off' && !status.lastPass && !status.running && !status.invalid) return null;
  const at = status.lastPass
    ? new Date(status.lastPass.startedAt).toLocaleTimeString('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;
  const outputs = status.plan.filter((action) => action.kind === 'would-clear-outputs');
  const summary =
    status.mode === 'on' && status.lastPass
      ? `${status.lastPass.actions} actions, ${status.lastPass.freedPartial ? 'at least ' : ''}${(status.lastPass.freedBytes / 1024 ** 3).toFixed(1)} GB removed`
      : outputs.length
        ? `would clear build outputs of ${outputs.length} ${outputs.length === 1 ? 'workspace' : 'workspaces'} (${(outputs.reduce((sum, action) => sum + action.bytes, 0) / 1024 ** 3).toFixed(1)} GB)`
        : `${status.plan.length} planned actions`;
  const disk = status.pressure?.disk
    .map((volume) => `disk ${(volume.freeMb / 1024).toFixed(1)} GB free on ${volume.volume}`)
    .join(', ');
  const fill = status.diskPacer
    ?.map(
      (volume) =>
        `${volume.volume} ${volume.fillMbPerSecond === null ? 'fill rate unknown' : `filling ${((volume.fillMbPerSecond * 60) / 1024).toFixed(2)} GB/min`}`,
    )
    .join(', ');
  const devices = status.sizes.filter((size) => size.category === 'owned-devices');
  const deviceDisk = devices.length
    ? `owned devices ${formatBytes(devices.reduce((sum, size) => sum + size.bytes, 0))}`
    : null;
  const culprits = (status.mode === 'off' ? undefined : status.pressure?.memory.culprits)
    ?.map(
      (culprit) =>
        `${culprit.name} uses ${formatBytes(culprit.bytes)}${culprit.command ? ` (\`${culprit.command}\`)` : ''}`,
    )
    .join(', ');
  return `${includeLabel ? 'Automatic maintenance: ' : ''}${at ? `${at}: ` : ''}${status.lastPass ? summary : 'no pass has run yet'}${heldNote(status)}${disk ? `; ${disk}` : ''}${fill ? `; ${fill}` : ''}${deviceDisk ? `; ${deviceDisk}` : ''}${culprits ? `; memory: ${culprits}` : ''}${status.running ? '; running' : ''}${deferredNote(status)}${status.lastPass?.blocked.length ? `; ${status.lastPass.blocked.join('; ')}` : ''}${status.invalid ? `; invalid: ${status.invalid}` : ''}${status.queued ? `; ${status.queued} queued` : ''}`;
}

function heldNote(status: MaintenanceStatus): string {
  if (status.mode !== 'on' || status.lastPass?.mode !== 'on') return '';
  const counts = new Map<string, number>();
  for (const { held } of status.plan) if (held) counts.set(held, (counts.get(held) ?? 0) + 1);
  let total = 0;
  let top = { reason: '', count: 0 };
  for (const [reason, count] of counts) {
    total += count;
    if (count > top.count) top = { reason, count };
  }
  return total ? `; ${total} planned actions held: ${top.reason}` : '';
}

function deferredNote(status: MaintenanceStatus): string {
  const first = status.deferred?.toSorted((a, b) => a.since - b.since)[0];
  if (!first) return '';
  const since = new Date(first.since).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `; ${status.deferred?.map(({ check }) => check).join(', ')} checks deferred for host load since ${since}`;
}

export function maintenanceLines(status: MaintenanceStatus): string[] {
  const line = maintenanceLine(status);
  const pending = status.pendingDelete;
  return [
    ...(line === null ? [] : [line]),
    ...(pending?.count ? [`Pending deletion: about ${formatBytes(pending.bytes)} in ${pending.count} entries`] : []),
  ];
}
