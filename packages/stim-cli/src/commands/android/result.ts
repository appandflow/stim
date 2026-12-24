import { remoteProfilePath } from '../../engine/agent-device.ts';
import chalk from 'chalk';
import type { AndroidRuntimeKind } from './launch.ts';
import { workspaceAgentDeviceDir } from '../../workspace/paths.ts';
import type { AndroidFacts, CcacheActivity, DevServerStart, WaitedForBuild } from '../../engine/build-facts.ts';
import { LAUNCH_BUNDLING, LAUNCH_UNVERIFIED } from '../../engine/launch-verify.ts';
import {
  cacheLevel,
  UPLOAD_TIMEOUT_MS,
  easAuthNote,
  isEasAuthFailureText,
  type LoadProjectProviderResult,
} from '../../engine/remote-cache.ts';
import { CCACHE_UNAVAILABLE, ccacheActivityLine } from '../../engine/ccache.ts';
import { PLATFORM } from './support.ts';
import { formatDuration, phaseLine, mobileAgentOpenCommand, mobileArgentCommand } from '../../command-output.ts';
import type { RemoteUploadLike, LaunchResultLike, AndroidRecord, AndroidWriter } from './types.ts';
import type { RunRecorder } from '../../engine/stats.ts';
import { type WorkspaceLinks, workspaceLinkLine } from '../../devices/stim-desktop.ts';
import { buildDiagnostics, type BuildMissReason, type LocalAgentDriverId } from '@stim-cli/core/state';
import { recordFinishedBuild } from '../../engine/build-progress.ts';
import type { BuildLedgerExtras } from '../../engine/build-ledger.ts';

export function androidFacts({
  root,
  slot,
  serial,
  avdName = null,
  deviceName = null,
  systemImage = null,
  deviceProfile = null,
  fingerprint,
  cacheKey = null,
  variant = null,
  metroPort = null,
  cacheHit,
  cacheSkipped = false,
  waitedForBuild = null,
  appPath,
  bundleId,
  installSkipped = false,
  launched,
  ccache = CCACHE_UNAVAILABLE,
  logs,
  debugHttpHost = null,
  debugHttpHostNote = null,
  devClientUrl = null,
  durationMs,
  lease,
  devServer = null,
  buildMachine = 'auto',
  builtOn,
  offloadedTo = null,
  offloadFallback = null,
  offloadReason = null,
  host,
}: {
  host?: import('@stim-cli/core/state').HostedAndroidStatus;
  buildMachine?: string;
  builtOn?: string;
  offloadedTo?: string | null;
  offloadFallback?: string | null;
  offloadReason?: string | null;
  root?: string;
  slot?: string;
  serial?: string | null;
  avdName?: string | null;
  deviceName?: string | null;
  systemImage?: string | null;
  deviceProfile?: string | null;
  fingerprint?: string | null;
  cacheKey?: string | null;
  variant?: string | null;
  metroPort?: number | null;
  cacheHit?: boolean | string;
  cacheSkipped?: boolean;
  waitedForBuild?: WaitedForBuild | null;
  appPath?: string | null;
  bundleId?: string | null;
  installSkipped?: boolean;
  launched?: boolean | string;
  ccache?: CcacheActivity;
  logs?: string | null;
  debugHttpHost?: string | null;
  debugHttpHostNote?: string | null;
  devClientUrl?: string | null;
  durationMs?: number;
  lease?: { kind: string; expiresAt: string } | null;
  devServer?: DevServerStart | null;
}): AndroidFacts {
  return {
    platform: PLATFORM,
    ...(host ? { host } : {}),
    ...(slot && slot !== 'default' ? { slot } : {}),
    serial: serial ?? null,
    avdName: avdName ?? null,
    deviceName: deviceName ?? avdName ?? null,
    systemImage: systemImage ?? null,
    deviceProfile: deviceProfile ?? null,
    fingerprint: fingerprint ?? null,
    cacheKey: cacheKey ?? null,
    variant: variant ?? null,
    metroPort: metroPort ?? null,
    cacheHit: cacheLevel(cacheHit),
    cacheSkipped: Boolean(cacheSkipped),
    buildMachine,
    ...(builtOn ? { builtOn } : {}),
    ...(offloadedTo ? { offloadedTo } : {}),
    ...(offloadFallback ? { offloadFallback } : {}),
    ...(offloadedTo && offloadReason ? { offloadReason } : {}),
    waitedForBuild: waitedForBuild ? { pid: waitedForBuild.pid ?? null, ms: waitedForBuild.ms ?? 0 } : null,
    appPath: appPath ?? null,
    bundleId: bundleId ?? null,
    installSkipped: Boolean(installSkipped),
    launched: launched === LAUNCH_UNVERIFIED || launched === LAUNCH_BUNDLING ? launched : Boolean(launched),
    ccache,
    debugHttpHost: debugHttpHost ?? null,
    debugHttpHostNote: debugHttpHostNote ?? null,
    devClientUrl: devClientUrl ?? null,
    logs: logs ?? null,
    ...(root && !host && !serial?.startsWith('apksim:')
      ? { agentDevice: { stateDir: workspaceAgentDeviceDir(root) } }
      : {}),
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : null,
    ...(lease === undefined ? {} : { lease }),
    ...(devServer ? { devServer } : {}),
  };
}

export function lastBuildRecord({
  devicePlacement,
  fingerprint,
  cacheKey,
  cacheHit,
  cacheSkipped = false,
  durationMs,
  appPath,
  bundleId,
  startedAt,
  status,
  errorCode = null,
  avdName = null,
  deviceName = null,
  missReason = null,
  diagnostics = null,
  configuration = null,
  buildMachine = 'auto',
  builtOn,
  offloadedTo = null,
  offloadFallback = null,
  offloadReason = null,
  message = null,
  remedy = null,
  deviceSerial = null,
  compilerCache,
  gradleTasks,
}: {
  compilerCache?: BuildLedgerExtras['compilerCache'];
  gradleTasks?: BuildLedgerExtras['gradleTasks'];
  deviceSerial?: string | null;
  message?: string | null;
  remedy?: string | null;
  devicePlacement?: import('@stim-cli/core/state').DevicePlacement;
  buildMachine?: string;
  builtOn?: string;
  offloadedTo?: string | null;
  offloadFallback?: string | null;
  offloadReason?: string | null;
  configuration?: string | null;
  missReason?: BuildMissReason | null;
  diagnostics?: readonly unknown[] | null;
  fingerprint?: string | null;
  cacheKey?: string | null;
  cacheHit?: boolean | string;
  cacheSkipped?: boolean;
  durationMs?: number;
  appPath?: string | null;
  bundleId?: string | null;
  startedAt: string;
  status: 'ok' | 'failed';
  errorCode?: string | null;
  avdName?: string | null;
  deviceName?: string | null;
}): Record<string, unknown> {
  const record: Record<string, unknown> = {
    platform: PLATFORM,
    avdName: avdName ?? null,
    deviceName: deviceName ?? avdName ?? null,
    fingerprint: fingerprint ?? null,
    cacheKey: cacheKey ?? null,
    cacheHit: cacheLevel(cacheHit),
    cacheSkipped: Boolean(cacheSkipped),
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    appPath: appPath ?? null,
    bundleId: bundleId ?? null,
    startedAt,
    status,
    configuration: configuration ?? null,
  };
  if (errorCode) record.errorCode = errorCode;
  if (devicePlacement) record.devicePlacement = devicePlacement;
  record.buildMachine = buildMachine;
  if (builtOn) record.builtOn = builtOn;
  if (offloadedTo) record.offloadedTo = offloadedTo;
  if (offloadFallback) record.offloadFallback = offloadFallback;
  if (offloadedTo && offloadReason) record.offloadReason = offloadReason;
  if (missReason && !cacheLevel(cacheHit)) record.missReason = missReason;
  const recorded = status === 'failed' ? buildDiagnostics(diagnostics) : [];
  if (recorded.length) record.diagnostics = recorded;
  const device = deviceName ?? avdName;
  const ledger: BuildLedgerExtras = {
    ...(device && device !== deviceSerial ? { device: { name: device } } : {}),
    ...(message ? { message } : {}),
    ...(remedy ? { remedy } : {}),
    ...(compilerCache ? { compilerCache } : {}),
    ...(gradleTasks ? { gradleTasks } : {}),
  };
  if (Object.keys(ledger).length) record.ledger = ledger;
  return record;
}

export async function finishAndroidUpload(
  uploadPending: Promise<RemoteUploadLike> | null,
  remote: LoadProjectProviderResult | null,
  phase: (label: unknown, text: string) => void,
): Promise<boolean> {
  if (!uploadPending) return false;
  const upload = await uploadPending;
  if (upload?.uploaded) {
    phase('cache', `uploaded (${remote?.name})`);
  } else if (upload?.timedOut) {
    phase(
      'cache',
      chalk.yellow(`${remote?.name} upload still running after ${formatDuration(UPLOAD_TIMEOUT_MS)}; not waiting`),
    );
    return true;
  } else if (upload?.failed) {
    const authNote =
      remote?.name === 'eas' && isEasAuthFailureText(upload.failed)
        ? easAuthNote({ code: 'logged-out', reason: upload.failed, phase: 'upload' })
        : null;
    phase('cache', chalk.yellow(authNote || `${remote?.name} upload failed: ${upload.failed}`));
  }
  return false;
}

export interface ReportAndroidResultArgs {
  host?: import('@stim-cli/core/state').HostedAndroidStatus;
  root: string;
  agentDevicePlacement?: { physical: boolean; adapter: unknown; device: { owned?: boolean } | null | undefined };
  agentDriver?: () => LocalAgentDriverId;
  slot?: string;
  lease?: { kind: string; expiresAt: string } | null;
  json: boolean;
  useBuildCache: boolean;
  variant: string | null;
  release: boolean;
  runtimeKind?: AndroidRuntimeKind;
  metroCheck: boolean;
  metroPort: number | null;
  logsDir: string | null;
  serial: string | null;
  apkPath: string | null;
  androidPackage: string;
  installSkipped: boolean;
  record: AndroidRecord;
  waitedForBuild: WaitedForBuild | null;
  remote: LoadProjectProviderResult | null;
  providerName: string | null;
  launchState: boolean | string;
  launchWarning?: string;
  launched: LaunchResultLike;
  ccache: CcacheActivity;
  durationMs: number;
  writer: AndroidWriter;
  emit: (line: string) => void;
  out: (line: string) => void;
  recordRun: RunRecorder['record'];
  devServer?: DevServerStart | null;
  links?: WorkspaceLinks;
}

export function reportAndroidResult({
  host,
  root,
  agentDevicePlacement,
  agentDriver = () => 'agent-device',
  slot,
  json,
  useBuildCache,
  variant,
  release,
  runtimeKind = release ? 'embedded-js' : 'metro',
  metroCheck,
  metroPort,
  logsDir,
  serial,
  apkPath,
  androidPackage,
  installSkipped,
  record,
  waitedForBuild,
  remote,
  providerName,
  launchState,
  launchWarning,
  launched,
  ccache,
  durationMs,
  writer,
  emit,
  out,
  lease,
  recordRun,
  devServer = null,
  links,
}: ReportAndroidResultArgs): AndroidFacts {
  const offloadedTo = record.offloadedTo ?? null;
  recordRun({ failed: false, cacheHit: cacheLevel(record.cacheHit), waited: waitedForBuild, durationMs, offloadedTo });
  const facts = androidFacts({
    host,
    root,
    slot,
    serial,
    avdName: record.avdName,
    deviceName: record.deviceName,
    systemImage: record.systemImage,
    deviceProfile: record.deviceProfile,
    debugHttpHost: launched.debugHttpHost ?? null,
    debugHttpHostNote: launched.debugHttpHostNote ?? null,
    devClientUrl: launched.devClientUrl ?? null,
    fingerprint: record.fingerprint,
    cacheKey: record.cacheKey,
    variant,
    metroPort,
    cacheHit: record.cacheHit,
    cacheSkipped: record.cacheSkipped || !useBuildCache,
    waitedForBuild,
    appPath: apkPath,
    bundleId: androidPackage,
    installSkipped,
    launched: launchState,
    ccache,
    logs: logsDir,
    durationMs,
    lease,
    devServer,
    buildMachine: record.buildMachine,
    builtOn: record.builtOn ?? undefined,
    offloadedTo,
    offloadFallback: record.offloadFallback ?? null,
    offloadReason: record.offloadReason ?? null,
  });
  writer.close();

  if (record.devicePlacement) facts.devicePlacement = record.devicePlacement;
  if (record.devicePlacement?.decision === 'eas')
    facts.agent = {
      driver: 'agent-device',
      remoteConfig: remoteProfilePath(root),
      command: 'stim agent-device <command>',
    };
  const { physical, adapter, device: localDevice } = agentDevicePlacement ?? {};
  const apksim = serial?.startsWith('apksim:');
  const openCommand =
    launchState === true && !apksim && !host && !physical && !adapter && localDevice?.owned && serial
      ? mobileAgentOpenCommand('android', androidPackage, serial, slot)
      : null;
  const argentCommand =
    (!json || launchState === true) &&
    !host &&
    !facts.agent &&
    !physical &&
    !adapter &&
    localDevice?.owned &&
    serial &&
    !apksim &&
    agentDriver() === 'argent'
      ? mobileArgentCommand('android', serial, slot)
      : null;
  const argentLine = argentCommand ? phaseLine('argent', argentCommand) : null;
  if (json) {
    emit(JSON.stringify({ ...facts, ...(links ? { links } : {}) }));
    if (launchState === true) {
      if (argentLine) out(argentLine);
      else if (openCommand) out(phaseLine('agent-device', openCommand));
    }
  } else {
    const summary =
      `${launchWarning ? 'WARNING' : 'OK'}: ${androidPackage} launched on ${host ? `${host.device?.name ?? 'Android emulator'} on ${host.machine}` : serial}, ` +
      `${runtimeKind === 'process' ? `${variant ?? 'debug'} (native process, no Metro)` : runtimeKind === 'embedded-js' ? `${variant} (embedded JS, no Metro)` : `Metro port ${metroPort}`} ` +
      `(${cacheOutcome(record.cacheHit, remote?.name ?? providerName, offloadedTo)})`;
    const outcome = launchWarning
      ? chalk.yellow(`${summary} -- ${launchWarning}`)
      : launchState === LAUNCH_UNVERIFIED
        ? chalk.yellow(`${summary} -- launch UNVERIFIED`)
        : launchState === LAUNCH_BUNDLING
          ? chalk.green(`${summary} -- bundle requested, still building`)
          : chalk.green(summary);
    const deviceName = record.avdName || record.deviceName || serial;
    const cacheResult = useBuildCache
      ? cacheOutcome(record.cacheHit, remote?.name ?? providerName, offloadedTo)
      : `bypassed; ${cacheOutcome(false, null, offloadedTo)}`;
    const metroResult =
      runtimeKind === 'process'
        ? 'native process (no Metro)'
        : runtimeKind === 'embedded-js'
          ? `embedded (${variant})`
          : !metroCheck
            ? `check skipped on port ${metroPort}`
            : launchState === LAUNCH_UNVERIFIED
              ? `state unverified on port ${metroPort}`
              : `running on port ${metroPort}${devServer ? ` (started: ${devServer.reason})` : ''}`;
    emit(
      [
        outcome,
        phaseLine('device', host ? `${deviceName} on ${host.machine}` : `${deviceName} (${serial})`),
        phaseLine('app', androidPackage),
        phaseLine(runtimeKind === 'process' ? 'runtime' : 'metro', metroResult),
        phaseLine('cache', cacheResult),
        ...(ccache.status === 'not-run' ? [phaseLine('compilation cache', ccacheActivityLine(ccache))] : []),
        phaseLine('logs', logsDir || 'unavailable (remote device)'),
        ...(apksim
          ? []
          : host
            ? 'command' in host.agent
              ? [phaseLine(host.agent.driver === 'argent' ? 'argent' : 'agent-device', host.agent.command)]
              : []
            : [
                argentLine ??
                  phaseLine(
                    'agent-device',
                    facts.agent?.command ?? openCommand ?? `AGENT_DEVICE_STATE_DIR=${workspaceAgentDeviceDir(root)}`,
                  ),
              ]),
      ].join('\n'),
    );
    if (links) out(chalk.dim(workspaceLinkLine(links)));
  }
  return facts;
}

function cacheOutcome(
  cacheHit: unknown,
  providerName: string | null = null,
  offloadedTo: string | null = null,
): string {
  if (cacheHit === 'remote') return `cache hit from ${providerName || 'the remote cache'}`;
  if (cacheHit === 'local') return 'cache hit';
  return offloadedTo ? `built on ${offloadedTo}` : 'built';
}

export function persistLastBuild({
  recordBuild = recordFinishedBuild,
  root,
  record,
  startedAt,
  durationMs,
  status,
  errorCode = null,
  diagnostics = null,
  message = null,
  remedy = null,
  out,
}: {
  message?: string | null;
  remedy?: string | null;
  recordBuild?: typeof recordFinishedBuild;
  root: string;
  record: AndroidRecord;
  startedAt: string;
  durationMs: number;
  status: 'ok' | 'failed';
  errorCode?: string | null;
  diagnostics?: readonly unknown[] | null;
  out: (line: string) => void;
}): Record<string, unknown> {
  const lastBuild = lastBuildRecord({
    ...record,
    startedAt,
    durationMs,
    status,
    errorCode,
    diagnostics,
    message,
    remedy,
  });
  try {
    recordBuild(root, lastBuild);
  } catch (err) {
    out(phaseLine('state', chalk.yellow(`could not record lastBuild: ${(err as Error)?.message || err}`)));
  }
  return lastBuild;
}

export function logPostBuildFailure(acquired: boolean, writer: AndroidWriter, record: Record<string, unknown>): void {
  if (acquired) writer.write(record);
}

export function persistThrownBuild({
  acquired,
  error,
  ...args
}: Omit<Parameters<typeof persistLastBuild>[0], 'status' | 'errorCode' | 'diagnostics' | 'message' | 'remedy'> & {
  acquired: boolean;
  error: unknown;
}): void {
  if (!acquired) return;
  const { code } = error as { code?: unknown };
  persistLastBuild({
    ...args,
    status: 'failed',
    errorCode: typeof code === 'string' ? code : undefined,
    message: error instanceof Error ? error.message : String(error),
  });
}
