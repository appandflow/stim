import type { StimContext } from '@stim-cli/core';
import { launchSlotScope, nativeRunCommand, siblingPlatformSlots } from '../../engine/slot-launch.ts';
import { androidPackageInstalled } from '../../engine/installed-artifact.ts';
import { deviceSlotPlatforms } from '../../devices/device-slots.ts';
import {
  androidDataFreeBytes,
  resetAdoptedAvd,
  trimAndroidCaches,
  type resolveOwnedAvdSerialAsync,
  type waitForBoot,
} from '../../devices/android.ts';
import { teardownOwnedAvd } from '../../devices/teardown.ts';
import { withDrainingCancellation } from '../../engine/operation-state.ts';
import { runCancellationSignal } from '../../engine/native-run.ts';
import { throwIfCancelled } from '../../cancellation.ts';
import { formatBytes } from '../../fs-util.ts';
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { availableParallelism, loadavg } from 'node:os';
import chalk from 'chalk';
import type { BuildPhase, BuildProgress, recordFinishedBuild } from '../../engine/build-progress.ts';
import type { ProviderCallResult } from '@stim-cli/cache';
import {
  verifyAndroidReleaseLaunch,
  verifyLaunch,
  LAUNCH_BUNDLING,
  LAUNCH_FATAL,
  LAUNCH_UNVERIFIED,
  manifestFailureLaunchLines,
  unattributedLaunchLines,
  unverifiedLaunchLines,
  RELEASE_VERIFY_WAIT_MS,
  VERIFY_TIMEOUT_MS,
  repackCompileRemedy,
  appErrorRecords,
} from '../../engine/launch-verify.ts';
import {
  DEFAULT_METRO_PORT,
  androidDevClientUrl,
  devClientUrl,
  androidAppProcess,
  installAndroidApp,
  launchAndroidApp,
  launchAndroidReleaseApp,
  reverseMetroPorts,
  ADB_INSTALL_TIMEOUT_MS,
  installConflictKind,
  transientAdbDeviceState,
  restartedAppNote,
} from '../../engine/app-install.ts';
import { appReadinessMessage, formatDuration, launchErrorReport, phaseLine, stepTimer } from '../../command-output.ts';
import { launchErrorPreview } from '../../diagnostics/launch-error-preview.ts';
import {
  workspaceDevServerMode,
  clearWorkspaceLaunchAsync,
  writeWorkspaceLaunchAsync,
  type LaunchDevServer,
  type LaunchedArtifact,
} from '../../stimd/metro/state.ts';
import { recordPhoneReverse } from '../../devices/phone-reverses.ts';
import { applyRecordedReverses } from '../../reverse-ports.ts';
import type {
  VerifyLaunchResultLike,
  RemoteUploadLike,
  FailExtra,
  AndroidRecord,
  RunAndroidResult,
  AndroidBootLike,
  AndroidWriter,
  InstallResultLike,
  LaunchResultLike,
} from './types.ts';
import {
  PLATFORM,
  androidDevClientScheme,
  NO_DEVICE,
  INSTALL_FAILED,
  LAUNCH_FAILED,
  noDeviceDiagnostic,
  displayPath,
} from './support.ts';
import type { CcacheActivity, WaitedForBuild } from '../../engine/build-facts.ts';
import { verifyCollectorOwnership } from '../../stimd/logs/ownership.ts';
import { pidExists } from '../../metro.ts';
import type { OwnedDeviceRecord } from '../../engine/device.ts';
import { remoteAndroidDeps } from '../../engine/device-remote.ts';
import { type RunLease, DEBUG_VERIFY_STEP_MS, lostLine, lostRefusal } from '../../engine/device-lease-run.ts';
import type { LoadProjectProviderResult } from '../../engine/remote-cache.ts';
import { type ReportAndroidResultArgs, finishAndroidUpload, reportAndroidResult, persistLastBuild } from './result.ts';
import { workspaceLinks } from '../../devices/stim-desktop.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkspaceProcessCleanupError } from '../../engine/workspace-process-lock.ts';
import { DeviceAdmissionRefusal, type DeviceSlotWaitPolicy } from '../../engine/device-capacity.ts';
import { ApkSimJnaError, ApkSimStartupCrash, launchApkSim, apkSimRemedy } from '../../apksim/runtime.ts';
import { apkSimState } from '../../apksim/state.ts';
import {
  getProject,
  loadConfig,
  saveConfig,
  setDevice,
  withConfigLockAsync,
  upsertProject,
} from '../../workspace/config.ts';
import { providerUploadOutcome } from '../../cache/build-cache.ts';
import { settleFingerprintCheck, type FingerprintCheck } from '../../fingerprint/operation.ts';
import {
  devServerReadiness,
  launchOutcomeRecord,
  type InstalledLaunch,
  type MobileRuntimePreparation,
  type RuntimeReadiness,
} from '../native-runtime.ts';
import type { RuntimePlan } from '../../engine/runtime-plan.ts';
import { stopPreviousDeviceLog, startCollector } from './collector.ts';
import {
  androidCrashClockOffset,
  captureNativeCrashes,
  printNativeCrashReport,
  readAndroidAnrKill,
  recordAndroidAnrKill,
} from '../../diagnostics/native-crash.ts';
import { errorDiagnostics } from '../../diagnostics/error-diagnostics.ts';
import type { HostedLaunchLogs } from '../../device-host/hosted-logs-sync.ts';
import { deviceLogReadinessWait } from '../../daemon/client.ts';

interface VerifyAndroidRunArgs {
  checkApkSimCrash?: () => void;
  operation?: StimContext;
  root: string;
  slot?: string;
  remoteDevice: boolean;
  verifyReleaseLaunched: typeof verifyAndroidReleaseLaunch;
  verifyLaunched: typeof verifyLaunch;
  serial: string;
  androidPackage: string;
  variant: string | null;
  metroCheck: boolean;
  logsDir: string;
  launchedAt: number;
  metroPort: number | null;
  physical: boolean;
  device: OwnedDeviceRecord;
  scheme?: string | null;
  component?: string | null;
  phase: (label: unknown, text: string) => void;
  enterActivity?: BuildProgress['activity'];
  hostedLogs?: Omit<HostedLaunchLogs, 'stop'>;
  hostedRunCommand?: string;
  deviceStreamId?: string | null;
}

interface AndroidRuntimeLaunchContext {
  serial: string;
  androidPackage: string;
  scheme?: string | null;
  physical: boolean;
  remoteDevice: ReturnType<typeof remoteAndroidDeps> | null;
  launch: typeof launchAndroidApp;
  launchRelease: typeof launchAndroidReleaseApp;
}

export type AndroidRuntimeKind = 'metro' | 'embedded-js' | 'process';

function androidLaunchOutcomeRecord(
  kind: AndroidRuntimeKind,
  args: Omit<Parameters<typeof launchOutcomeRecord>[0], 'release' | 'process'>,
): Record<string, unknown> {
  return launchOutcomeRecord({ ...args, release: kind === 'embedded-js', process: kind === 'process' });
}

export interface AndroidRuntimePlan extends RuntimePlan<
  MobileRuntimePreparation,
  AndroidRuntimeLaunchContext,
  LaunchResultLike,
  VerifyAndroidRunArgs,
  RuntimeReadiness
> {
  kind: AndroidRuntimeKind;
  /** The string extras every launch passes; the launch record holds them for a relaunch. */
  launchExtras: Readonly<Record<string, string>>;
  /** The plugin dev server the app loads its JavaScript from, once prepared; the launch record holds it. */
  devServer?: LaunchDevServer | null;
  scheme(
    root: string,
    apkPath: string | null,
    resolve: typeof androidDevClientScheme,
  ): string | null | undefined | Promise<string | null | undefined>;
  verificationWaitMs: number;
}

export function androidProcessRuntime(
  prepare: AndroidRuntimePlan['prepare'],
  kind: 'embedded-js' | 'process' = 'process',
  launchExtras: Readonly<Record<string, string>> = {},
  devServer: LaunchDevServer | null = null,
): AndroidRuntimePlan {
  const plan: AndroidRuntimePlan = {
    kind,
    prepare,
    launchExtras,
    devServer,
    scheme: () => undefined,
    verificationWaitMs: RELEASE_VERIFY_WAIT_MS,
    launch: async (_prepared, { serial, androidPackage, remoteDevice, launchRelease }) => {
      if (remoteDevice) return remoteDevice.launch({ serial, packageName: androidPackage, metroPort: null });
      // @ref LLP 0023#project-plugin-dev-server -- the emulator reaches the plugin's dev server through a reverse of its port
      const reversed = plan.devServer ? await reverseMetroPorts({ serial, metroPort: plan.devServer.port }) : null;
      if (reversed?.failed) return reversed;
      return launchRelease({ serial, packageName: androidPackage, launchExtras: plan.launchExtras });
    },
    verify: async (_prepared, context) =>
      devServerReadiness(
        await verifyAndroidProcessRun({ ...context, embeddedJavaScript: kind === 'embedded-js' }),
        plan.devServer ?? null,
        context.phase,
      ),
  };
  return plan;
}

export function androidMetroRuntime(prepare: AndroidRuntimePlan['prepare']): AndroidRuntimePlan {
  return {
    kind: 'metro',
    prepare,
    launchExtras: {},
    scheme: (root, apkPath, resolve) => resolve(root, apkPath),
    verificationWaitMs: DEBUG_VERIFY_STEP_MS,
    launch: async ({ metroPort }, { serial, androidPackage, scheme, physical, launch }) =>
      launch({
        serial,
        packageName: androidPackage,
        metroPort: metroPort ?? DEFAULT_METRO_PORT,
        devClientScheme: scheme,
        physical,
      }),
    verify: async ({ metroPort }, context) => verifyAndroidMetroRun({ ...context, metroPort }),
  };
}

async function reportAnrKill({
  operation,
  slot,
  logsDir,
  serial,
  androidPackage,
  launchedAt,
  physical,
  phase,
  clockOffsetMs,
  hostAdb,
  runCommand,
  waitedMs,
}: Pick<
  VerifyAndroidRunArgs,
  'operation' | 'serial' | 'androidPackage' | 'launchedAt' | 'physical' | 'phase' | 'slot' | 'logsDir'
> & {
  clockOffsetMs: number | null | undefined;
  hostAdb: boolean;
  runCommand: string;
  waitedMs: number | undefined;
}): Promise<boolean> {
  if (!hostAdb || clockOffsetMs === null || clockOffsetMs === undefined) return false;
  const anr = await readAndroidAnrKill(
    { deviceId: serial, appId: androidPackage, since: launchedAt },
    clockOffsetMs,
    operation?.signal,
  );
  if (!anr) return false;
  await recordAndroidAnrKill(anr, { slot, deviceId: serial, appId: androidPackage }, logsDir, operation?.signal);
  phase(
    'verify',
    chalk.red(`FATAL after ${formatDuration(waitedMs ?? 0)}: Android killed the app for not responding (ANR)`),
  );
  if (anr.reason) phase('', chalk.red(`ANR reason: ${anr.reason}`));
  if (!physical && process.platform !== 'win32')
    phase('load', `host load ${Math.round((loadavg()[0] ?? 0) * 10) / 10} on ${availableParallelism()} cores`);
  phase(
    'remedy',
    chalk.yellow(
      physical
        ? `An ANR while the device is busy is not an app bug: run \`${runCommand}\` again once it is idle. If it repeats on an idle device, the app blocks its main thread during startup; fix that, then run \`${runCommand}\` again.`
        : `An ANR while the host is overloaded is not an app bug: run \`${runCommand}\` again once the load drops. If it repeats while the host is idle, the app blocks its main thread during startup; fix that, then run \`${runCommand}\` again.`,
    ),
  );
  return true;
}

function apkSimAlive(root: string) {
  const instance = getProject(root)?.apksim;
  const state = instance && apkSimState(instance);
  return state === 'unverified' ? null : state === 'running';
}

async function verifyAndroidProcessRun({
  checkApkSimCrash,
  operation,
  root,
  slot,
  remoteDevice,
  verifyReleaseLaunched,
  serial,
  androidPackage,
  variant,
  logsDir,
  launchedAt,
  phase,
  embeddedJavaScript,
  physical,
}: VerifyAndroidRunArgs & { embeddedJavaScript: boolean }): Promise<RuntimeReadiness> {
  if (serial.startsWith('apksim:')) {
    await delay(1500, undefined, { signal: operation?.signal });
    const alive = apkSimAlive(root);
    checkApkSimCrash?.();
    phase('verify', alive ? 'APKSim engine alive after launch' : 'APKSim engine could not be confirmed alive.');
    return { state: alive === null ? LAUNCH_UNVERIFIED : alive ? true : LAUNCH_FATAL };
  }
  const readNativeCrashes = () =>
    remoteDevice
      ? []
      : captureNativeCrashes(
          { root, slot, platform: 'android', deviceId: serial, appId: androidPackage, since: launchedAt },
          logsDir,
          operation?.signal,
          operation?.env,
        );
  if (remoteDevice) {
    phase('verify', chalk.yellow('UNVERIFIED: remote adapter launch accepted; process verification is unavailable'));
    return { state: LAUNCH_UNVERIFIED };
  }
  const processCheck = await verifyReleaseLaunched({
    serial,
    packageName: androidPackage,
    signal: operation?.signal,
  });
  const crashes = await readNativeCrashes();
  if (processCheck?.verified && !crashes.length) {
    phase(
      'verify',
      `process alive ${formatDuration(processCheck.waitedMs ?? 0)} after launch (${variant ?? 'debug'}: no bundle fetch to observe)`,
    );
    const { lines } = launchErrorReport(appErrorRecords(logsDir, 'android', launchedAt, slot), root);
    for (const line of lines) phase('launch', chalk.yellow(line));
    return lines.length ? { state: true, warning: 'app errors detected; inspect the error above' } : { state: true };
  }
  if (processCheck?.reason === 'probe-failed' && !crashes.length) {
    phase('verify', chalk.yellow('UNVERIFIED: the app process check failed'));
    return { state: LAUNCH_UNVERIFIED };
  }
  if (
    !crashes.length &&
    (await reportAnrKill({
      operation,
      slot,
      logsDir,
      serial,
      androidPackage,
      launchedAt,
      physical,
      phase,
      clockOffsetMs: await androidCrashClockOffset(serial, operation?.signal),
      hostAdb: true,
      runCommand: nativeRunCommand('android', slot, { physical, deviceId: serial }),
      waitedMs: processCheck?.waitedMs,
    }))
  )
    return { state: LAUNCH_FATAL };
  for (const line of launchErrorPreview(crashes, root)) phase('launch', chalk.red(line));
  if (!crashes.length)
    phase(
      'logs',
      'Process missing; no attributable native crash report captured. Read `stim logs --source device` for available output.',
    );
  phase(
    'verify',
    chalk.yellow(
      crashes.length
        ? 'FATAL: the app reported a native crash'
        : `FATAL: no ${androidPackage} process on ${serial} ${formatDuration(processCheck?.waitedMs ?? 0)} after launch`,
    ),
  );
  phase(
    '',
    chalk.yellow(
      `${embeddedJavaScript ? 'A release process' : 'The app process'} exited before readiness. Run \`stim logs --errors\` for captured crash reports, or \`stim logs --source device\` for the full device output.`,
    ),
  );
  return { state: LAUNCH_FATAL };
}

// Android Bionic debuggerd_handler logs /proc/self/comm, which Linux TASK_COMM_LEN truncates to the last 15 chars of the package name.
const ANDROID_COMM_MAX = 15;

function isAppFatalSignal(record: { src?: unknown; level?: unknown; proc?: unknown; msg?: unknown }, appId: string) {
  if (
    !appId ||
    record.src !== 'device' ||
    record.level !== 'fatal' ||
    typeof record.proc !== 'string' ||
    typeof record.msg !== 'string'
  ) {
    return false;
  }
  const proc = /^libc\((\d+)\)$/.exec(record.proc);
  if (!proc) return false;
  const match = /^Fatal signal \d+ \([^)]+\), .*, pid (\d+) \(([^)]+)\)$/.exec(record.msg);
  if (!match || match[1] !== proc[1]) return false;
  const comm = appId.length > ANDROID_COMM_MAX ? appId.slice(-ANDROID_COMM_MAX) : appId;
  return match[2] === appId || match[2] === comm;
}

function hasNativeCrash(errors: readonly Record<string, unknown>[] | undefined): boolean {
  return Boolean(errors?.some((record) => record.event === 'native_crash'));
}

function hasAppFatalSignal(errors: readonly Record<string, unknown>[] | undefined, appId: string): boolean {
  return Boolean(errors?.some((record) => isAppFatalSignal(record, appId)));
}

function reloadRemedy(runCommand: string) {
  return `run \`stim reload android\`. Do not run \`${runCommand}\` unless native inputs changed or the app process exits.`;
}

export async function verifyAndroidMetroRun({
  checkApkSimCrash,
  operation,
  root,
  slot,
  remoteDevice,
  verifyLaunched,
  serial,
  androidPackage,
  metroCheck,
  logsDir,
  launchedAt,
  metroPort,
  physical,
  device,
  scheme,
  component = null,
  phase,
  enterActivity,
  hostedLogs,
  hostedRunCommand,
  deviceStreamId,
}: Omit<VerifyAndroidRunArgs, 'verifyReleaseLaunched' | 'variant'>): Promise<{
  state: boolean | string;
  warning?: string;
  unattributed?: boolean;
}> {
  const runCommand = hostedRunCommand ?? nativeRunCommand('android', slot, { physical, deviceId: serial });
  let clockOffsetMs: number | undefined;
  const apksim = serial.startsWith('apksim:');
  const readNativeCrashes = async () => {
    if (apksim) {
      checkApkSimCrash?.();
      return [];
    }
    if (hostedLogs) return hostedLogs.readNativeCrashes();
    if (remoteDevice) return [];
    // One verification keeps one clock offset; a guest clock step during it is not re-measured.
    const measured = clockOffsetMs ?? (await androidCrashClockOffset(serial, operation?.signal));
    if (measured !== null) clockOffsetMs = measured;
    return captureNativeCrashes(
      {
        root,
        slot,
        platform: 'android',
        deviceId: serial,
        appId: androidPackage,
        since: launchedAt,
        clockOffsetMs: measured,
      },
      logsDir,
      operation?.signal,
      operation?.env,
    );
  };

  const freshEmulator = Boolean((device.created || device.adoptionPending) && device.owned && !remoteDevice);
  const timeoutMs = freshEmulator ? 60000 : VERIFY_TIMEOUT_MS;
  if (metroCheck && freshEmulator)
    phase('verify', `waiting up to 60s for bundle load (${device.created ? 'new' : 'adopted'} emulator)`);
  const siblings = metroCheck ? await siblingPlatformSlots(root, 'android', slot) : [];
  const verification: VerifyLaunchResultLike = metroCheck
    ? await withDrainingCancellation(operation, operation?.signal, () =>
        verifyLaunched({
          signal: operation?.signal,
          ...(deviceStreamId
            ? {
                sleep: deviceLogReadinessWait(
                  root,
                  'android',
                  slot ?? 'default',
                  deviceStreamId,
                  launchedAt,
                  operation,
                ),
              }
            : {}),
          timeoutMs,
          requireBundleResponse: true,
          slot: launchSlotScope(root, slot),
          platformShared: siblings.length > 0,
          onReadinessPending: () => phase('readiness', 'waiting for app readiness (up to 30s after bundle load)'),
          onActivity: enterActivity,
          logsDir,
          since: launchedAt,
          metroPort,
          platform: 'android',
          mode: workspaceDevServerMode(root),
          readNativeCrashes,
          readDeviceRecords: hostedLogs?.readDeviceRecords,
          ...(apksim || hostedLogs || remoteDevice ? {} : { deviceStreamId }),
          deviceLogsThrough: hostedLogs?.deviceLogsThrough,
          processAlive:
            hostedLogs?.processAlive ??
            (async () => {
              if (apksim) return apkSimAlive(root);
              const running = await androidAppProcess(serial, androidPackage);
              return running.state === 'unknown' ? null : running.state === 'running';
            }),
        }),
      )
    : { verified: false, skipped: true };
  const nativeCrashes = verification.errors?.some((record) => record.event === 'native_crash')
    ? []
    : await readNativeCrashes();
  const fatalSignal = hasAppFatalSignal(verification.errors, androidPackage);
  if (nativeCrashes.length || fatalSignal) {
    verification.fatal = true;
  }
  verification.errors = await errorDiagnostics([...(verification.errors ?? []), ...nativeCrashes], {
    root,
    logsDir,
    port: metroPort,
    allowRequest: true,
  });
  if (verification.readiness)
    phase('readiness', appReadinessMessage(verification.readiness, verification.waitedMs ?? 0));
  if (verification?.fatal) {
    const nativeFatal = fatalSignal || hasNativeCrash(verification.errors);
    if (
      !nativeFatal &&
      !apksim &&
      verification.processAlive === false &&
      (await reportAnrKill({
        operation,
        slot,
        logsDir,
        serial,
        androidPackage,
        launchedAt,
        physical,
        phase,
        clockOffsetMs,
        hostAdb: !hostedLogs && !remoteDevice,
        runCommand,
        waitedMs: verification.waitedMs,
      }))
    )
      return { state: LAUNCH_FATAL };
    const deliveryFailed = verification.record?.event === 'bundle_response_failed';
    const reason = nativeFatal
      ? 'the app reported a native crash'
      : verification.processAlive === false
        ? 'the app process exited'
        : deliveryFailed
          ? 'Metro bundle delivery failed'
          : 'Metro could not build the bundle';
    phase('verify', chalk.red(`FATAL after ${formatDuration(verification.waitedMs ?? 0)}: ${reason}`));
    for (const line of launchErrorPreview(verification.errors ?? [], root)) phase('', chalk.red(line));
    if (verification.processAlive === false && !verification.errors?.some((record) => record.event === 'native_crash'))
      phase(
        'logs',
        'No attributable native crash report captured yet. Run `stim logs --errors` again for delayed reports, or `stim logs --source device` for available output.',
      );
    if (nativeFatal || verification.processAlive === false) {
      phase(
        'remedy',
        chalk.yellow(
          hostedRunCommand || apksim
            ? `Fix the crash, then run \`${runCommand}\` again. Metro reload cannot recover it.`
            : `Fix the crash, then run \`${runCommand}\` again; it force-stops a crashed process that remains alive behind the system crash dialog. Metro reload cannot recover it.`,
        ),
      );
    } else if (verification.processAlive === true && metroPort !== null) {
      phase(
        'remedy',
        chalk.yellow(
          `The native app is still running. ${deliveryFailed ? 'Check the Metro logs and device connection, then' : 'Fix the JavaScript or TypeScript error, then'} ${reloadRemedy(runCommand)}`,
        ),
      );
    }
    return { state: LAUNCH_FATAL };
  }
  if (verification?.verified) {
    phase(
      'verify',
      `bundle loaded` +
        (verification.processAlive === true ? ', process alive' : '') +
        (verification.readiness
          ? ''
          : verification.jsRunning
            ? ', app JavaScript running -- the first screen may still be rendering'
            : ', stable for 3s -- the first screen may still be rendering') +
        ` (${formatDuration(verification.waitedMs ?? 0)} total)`,
    );
    const report = launchErrorReport(verification.errors ?? [], root);
    if (report.summary) phase('launch', chalk.dim(report.summary));
    for (const line of report.lines) phase('launch', chalk.yellow(line));
    if (report.lines.length > 0 && verification.processAlive === true && metroPort !== null) {
      phase(
        'remedy',
        chalk.yellow(
          `The native app is still running. Fix the JavaScript or TypeScript error; Fast Refresh should apply the edit. If the error screen remains, ${reloadRemedy(runCommand)}`,
        ),
      );
    }
    return {
      state: true,
      warning:
        report.lines.length > 0
          ? 'app errors detected; inspect the error above'
          : verification.readiness === 'timed-out' || verification.readiness === 'error'
            ? 'app readiness not confirmed; inspect the UI and logs'
            : undefined,
    };
  }
  if (verification?.skipped) {
    phase('verify', 'skipped (--no-metro-check): the launch is reported as unverified');
    return { state: LAUNCH_UNVERIFIED };
  }
  if (verification?.requested) {
    phase(
      'verify',
      `BUNDLING: the app asked port ${metroPort} for its bundle; build, delivery, or JavaScript loading was still pending ` +
        `after ${formatDuration(verification.waitedMs ?? 0)} (a cold bundle on a large graph outlasts this window)`,
    );
    phase(
      '',
      chalk.dim('Nothing to do: `stim logs --source metro` shows the build finishing, usually within a minute.'),
    );
    return { state: LAUNCH_BUNDLING };
  }

  return reportUnverifiedAndroid({
    verification,
    root,
    slot,
    siblings,
    metroPort,
    phase,
    apksim,
    androidPackage,
    serial,
    component,
    scheme,
    physical,
    hostedLogs,
  });
}

function reportUnverifiedAndroid({
  verification,
  root,
  slot,
  siblings,
  metroPort,
  phase,
  apksim,
  androidPackage,
  serial,
  component,
  scheme,
  physical,
  hostedLogs,
}: Pick<
  VerifyAndroidRunArgs,
  'root' | 'slot' | 'phase' | 'androidPackage' | 'serial' | 'component' | 'scheme' | 'physical' | 'hostedLogs'
> & {
  verification: VerifyLaunchResultLike;
  siblings: string[];
  metroPort: number | null;
  apksim: boolean;
}): { state: string; warning?: string; unattributed?: boolean } {
  if (verification?.unattributed) {
    const [headline, ...lines] = unattributedLaunchLines({ platform: 'android', metroPort, slot, siblings });
    phase('verify', chalk.yellow(headline));
    for (const line of lines) phase('', chalk.yellow(line));
    return { state: LAUNCH_UNVERIFIED, unattributed: true };
  }

  if (verification?.compileErrors?.length) {
    phase('verify', chalk.yellow('UNVERIFIED: Re.Pack delivered a bundle whose compile logged errors'));
    for (const line of launchErrorPreview(verification.compileErrors, root)) phase('', chalk.yellow(line));
    phase('remedy', chalk.yellow(repackCompileRemedy('android')));
    return { state: LAUNCH_UNVERIFIED, warning: 'Re.Pack compile errors; inspect the error above' };
  }

  if (verification?.record) return unverifiedDeviceLogs(verification, root, phase, apksim);

  if (verification?.manifestFailure) {
    const [headline, ...lines] = manifestFailureLaunchLines({
      platform: PLATFORM,
      metroPort: metroPort ?? DEFAULT_METRO_PORT,
      manifestFailure: verification.manifestFailure,
      mode: workspaceDevServerMode(root),
    });
    phase('verify', chalk.yellow(headline));
    for (const line of lines) phase('', chalk.yellow(line));
    return { state: LAUNCH_UNVERIFIED };
  }

  phase('verify', chalk.yellow("UNVERIFIED: no bundle request reached this workspace's Metro"));
  if (apksim) {
    phase('', chalk.yellow('Check stim logs --source device and retry stim android.'));
    return { state: LAUNCH_UNVERIFIED };
  }
  for (const line of unverifiedLaunchLines({
    platform: PLATFORM,
    metroPort: metroPort ?? DEFAULT_METRO_PORT,
    waitedMs: verification?.waitedMs,
    bundleId: androidPackage,
    serial,
    component,
    devClientUrl: scheme ? androidDevClientUrl(scheme, metroPort ?? DEFAULT_METRO_PORT, physical) : null,
    devClient: Boolean(scheme),
    mode: workspaceDevServerMode(root),
    remote: Boolean(hostedLogs),
  }))
    phase('', chalk.yellow(line));
  return { state: LAUNCH_UNVERIFIED };
}

function unverifiedDeviceLogs(
  verification: VerifyLaunchResultLike,
  root: string,
  phase: VerifyAndroidRunArgs['phase'],
  apksim: boolean,
) {
  phase('verify', chalk.yellow('UNVERIFIED: bundle delivered, but device log evidence is unavailable'));
  const report = launchErrorReport(verification.errors ?? [], root);
  if (report.summary) phase('launch', chalk.dim(report.summary));
  for (const line of report.lines) phase('launch', chalk.yellow(line));
  phase(
    'remedy',
    chalk.yellow(
      apksim
        ? 'Check stim logs --source device and retry stim android.'
        : 'Run `stim status`; when it reports android-reverse-missing, run `stim reload android`.',
    ),
  );
  return {
    state: LAUNCH_UNVERIFIED,
    warning: report.lines.length ? 'app errors detected; inspect the error above' : undefined,
  };
}

interface FinishAndroidRunArgs {
  apkSimWait?: DeviceSlotWaitPolicy;
  reviveApkSim?: boolean;
  operation?: StimContext;
  runtime: AndroidRuntimePlan;
  runtimePreparation: MobileRuntimePreparation;
  lease: RunLease | null;
  releaseLease: () => void | Promise<void>;
  root: string;
  slot?: string;
  json: boolean;
  metroCheck: boolean;
  useBuildCache: boolean;
  variant: string | null;
  release: boolean;
  metroPort: number | null;
  logsDir: string;
  emuLog: string;
  device: OwnedDeviceRecord;
  physical: boolean;
  remoteDevice: ReturnType<typeof remoteAndroidDeps> | null;
  cleanAppState?: boolean;
  installedApp?: InstalledLaunch;
  bootPromise: Promise<AndroidBootLike>;
  resolveAvdSerial: typeof resolveOwnedAvdSerialAsync;
  waitForDeviceBoot: typeof waitForBoot;
  bootDuration: () => string;
  /** Whether the run's own simulator or emulator boot is still running. */
  bootPending: () => boolean;
  apkPath: string | null;
  androidPackage: string | null;
  androidPackageProblem?: string | null;
  record: AndroidRecord;
  waitedForBuild: WaitedForBuild | null;
  ccache: CcacheActivity;
  uploadPending: Promise<RemoteUploadLike> | null;
  fingerprintCheck?: FingerprintCheck | null;
  providerUpload: Promise<ProviderCallResult<void>> | null;
  providerName: string | null;
  remote: LoadProjectProviderResult | null;
  abandonedRemote: boolean;
  started: number;
  startedAt: string;
  writer: AndroidWriter;
  phase: (label: unknown, text: string) => void;
  fail: (
    code: string | undefined,
    message?: string | null,
    remedy?: string | null,
    extra?: FailExtra,
  ) => RunAndroidResult;
  readApkPackage: (apkPath: string | null) => string | null | Promise<string | null>;
  readProjectPackage: () => string | null | Promise<string | null>;
  packageRemedy: string;
  install: typeof installAndroidApp;
  launch: typeof launchAndroidApp;
  launchRelease: typeof launchAndroidReleaseApp;
  resolveDevClientScheme: typeof androidDevClientScheme;
  verifyLaunched: typeof verifyLaunch;
  verifyReleaseLaunched: typeof verifyAndroidReleaseLaunch;
  startLogStream: typeof import('../../daemon/client.ts').startDeviceLogStream;
  kill: (pid: number, signal: NodeJS.Signals) => boolean;
  pidAlive: typeof pidExists;
  verifyCollector: typeof verifyCollectorOwnership;
  clearLaunch: typeof clearWorkspaceLaunchAsync;
  writeLaunch: typeof writeWorkspaceLaunchAsync;
  recordBuild?: typeof recordFinishedBuild;
  now: () => number;
  out: (line: string) => void;
  emit: (line: string) => void;
  recordRun: ReportAndroidResultArgs['recordRun'];
  devServer: ReportAndroidResultArgs['devServer'];
  agentDriver?: ReportAndroidResultArgs['agentDriver'];
  enterPhase: (phase: BuildPhase) => void;
  enterActivity: BuildProgress['activity'];
  rebootDevice: () => Promise<AndroidBootLike>;
  dataFreeBytes?: typeof androidDataFreeBytes;
  trimCaches?: typeof trimAndroidCaches;
  wipeDevice?: typeof teardownOwnedAvd;
}

const ADOPTED_INSTALL_HEADROOM_BYTES = 512 * 1024 * 1024;
const INSUFFICIENT_STORAGE = /INSTALL_FAILED_INSUFFICIENT_STORAGE/;

interface AdoptedRoom {
  root: string;
  slot?: string;
  avdName: string;
  apkPath: string;
  phase: (label: unknown, text: string) => void;
  rebootDevice: () => Promise<AndroidBootLike>;
  dataFreeBytes: typeof androidDataFreeBytes;
  trimCaches: typeof trimAndroidCaches;
  wipeDevice: typeof teardownOwnedAvd;
  resolveAvdSerial: typeof resolveOwnedAvdSerialAsync;
}

async function wipeAdoptedAvd(room: AdoptedRoom, free: number | null): Promise<string> {
  room.phase(
    'device',
    chalk.yellow(
      `${room.avdName} has ${free === null ? 'too little space' : `${formatBytes(free)} free`} on /data after removing other apps and trimming caches; wiping its user data`,
    ),
  );
  const expectedRecord = deviceSlotPlatforms(loadConfig()?.projects?.[room.root], room.slot)?.android;
  if (!expectedRecord?.adoptionPending || expectedRecord.avdName !== room.avdName) {
    throw new Error('the emulator assignment changed before the wipe; its data was kept');
  }
  const wiped = await room.wipeDevice(room.avdName, {
    wipe: true,
    owner: { projectPath: room.root, slot: room.slot, expectedRecord },
    workspace: room.root,
  });
  if (wiped.status !== 'torn-down') throw new Error(`could not wipe it: ${wiped.reason ?? wiped.status}`);
  const rebooted = await room.rebootDevice();
  if (!rebooted.ok || !rebooted.serial) {
    throw new Error(`it did not boot after its user data was wiped: ${rebooted.reason ?? 'no serial'}`);
  }
  if ((await room.resolveAvdSerial(room.avdName, { preferredSerial: rebooted.serial })).serial !== rebooted.serial) {
    throw new Error(`${rebooted.serial} is not running ${room.avdName} after the wipe`);
  }
  room.phase('device', `${room.avdName} (${rebooted.serial}) booted with wiped user data`);
  return rebooted.serial;
}

async function installOnAdoptedAvd(
  room: AdoptedRoom,
  serial: string,
  installApk: (serial: string) => Promise<InstallResultLike>,
): Promise<{ serial: string; installed: InstallResultLike }> {
  const neededBytes = 2 * statSync(room.apkPath).size + ADOPTED_INSTALL_HEADROOM_BYTES;
  const roomy = (free: number | null) => free === null || free >= neededBytes;
  const outOfSpace = (result: InstallResultLike) =>
    Boolean(result.failed) && INSUFFICIENT_STORAGE.test(result.reason ?? '');
  let target = serial;
  let wiped = false;
  if (!roomy(await room.dataFreeBytes(target))) {
    await room.trimCaches(target, neededBytes);
    const free = await room.dataFreeBytes(target);
    if (roomy(free)) room.phase('install', `trimmed app caches on ${room.avdName} to make room for the APK`);
    else {
      target = await wipeAdoptedAvd(room, free);
      wiped = true;
    }
  }
  let installed = await installApk(target);
  if (wiped || !outOfSpace(installed)) return { serial: target, installed };
  await room.trimCaches(target, neededBytes);
  installed = await installApk(target);
  if (!outOfSpace(installed)) return { serial: target, installed };
  target = await wipeAdoptedAvd(room, await room.dataFreeBytes(target));
  return { serial: target, installed: await installApk(target) };
}

async function resolveInstallSerial({
  root,
  slot,
  device,
  physical,
  remoteDevice,
  serial,
  resolveAvdSerial,
  waitForDeviceBoot,
  phase,
}: Pick<
  FinishAndroidRunArgs,
  'root' | 'slot' | 'device' | 'physical' | 'remoteDevice' | 'resolveAvdSerial' | 'waitForDeviceBoot' | 'phase'
> & { serial: string }): Promise<string> {
  if (physical || remoteDevice || !device.owned || !device.avdName) return serial;
  const resolved = await resolveAvdSerial(device.avdName, { timeoutMs: 5000, preferredSerial: serial });
  if (!resolved.serial) throw new Error(`Could not verify a running owned AVD ${device.avdName} before installation.`);
  if (resolved.serial !== serial) {
    phase(
      'device',
      `${device.avdName} changed serial (${serial} -> ${resolved.serial}); checking readiness before installation`,
    );
    const ready = await waitForDeviceBoot(resolved.serial, 60000, { commandTimeoutMs: 5000 });
    if (!ready.ok)
      throw new Error(
        `Emulator ${resolved.serial} never reported boot completion. Diagnostic: ${JSON.stringify(ready.diagnostic)}`,
      );
    if (
      (await resolveAvdSerial(device.avdName, { timeoutMs: 5000, preferredSerial: resolved.serial })).serial !==
      resolved.serial
    )
      throw new Error(
        `Could not verify AVD ${device.avdName} still runs on ${resolved.serial} after checking readiness.`,
      );
    phase('device', `reopen agent-device on ${resolved.serial}`);
  }
  const consolePort = Number(resolved.serial.replace(/^emulator-/, ''));
  await withConfigLockAsync(() => {
    const current = deviceSlotPlatforms(loadConfig()?.projects?.[root], slot)?.android;
    if (!current?.owned || current.avdName !== device.avdName)
      throw new Error('The owned emulator assignment changed before installation.');
    if (current.consolePort !== consolePort) setDevice(root, PLATFORM, { ...current, consolePort }, slot);
  });
  return resolved.serial;
}

async function cleanEmulatorAppState(
  { avdName, owned }: OwnedDeviceRecord,
  serial: string,
  androidPackage: string | null,
  adopting: boolean,
  phase: (label: unknown, text: string) => void,
): Promise<{ code: string; message: string; remedy: string } | null> {
  if (!adopting && !owned)
    return {
      code: 'STIM_BAD_ARG',
      message: `cleanAppState clears only an emulator Stim owns, and ${avdName ?? serial} is not one.`,
      remedy:
        'Pass `--slot <name>` to create an owned emulator beside it. `stim worktree remove` clears the assignment too, but at a linked worktree root it also removes the worktree and its branch.',
    };
  const emulator = adopting ? 'adopted emulator' : 'emulator';
  if (!androidPackage || !avdName)
    return {
      code: LAUNCH_FAILED,
      message: `Cannot clean an ${emulator} without its app package and AVD name.`,
      remedy: 'Retry once the APK applicationId can be read.',
    };
  try {
    await resetAdoptedAvd(avdName, serial, androidPackage);
  } catch (error) {
    return {
      code: LAUNCH_FAILED,
      message: `Could not clean ${emulator} ${avdName}: ${String((error as Error)?.message || error)}`,
      remedy: adopting
        ? 'Fix the device cleanup error and retry; adoption remains pending and the app was not launched.'
        : 'Fix the device cleanup error and retry; the app was not launched.',
    };
  }
  if (!adopting) phase('install', `cleared app state on ${avdName}`);
  return null;
}

function launchedIdentity(
  device: { owned?: boolean; avdName?: string | null },
  apkPath: string | null | undefined,
  variant: string | null | undefined,
  record: AndroidRecord,
  installedApp: boolean,
): { avdName?: string; artifact?: LaunchedArtifact } {
  return {
    ...(device.owned && device.avdName ? { avdName: device.avdName } : {}),
    ...(apkPath || installedApp
      ? {
          artifact: {
            configuration: variant ?? 'debug',
            fingerprint: record.fingerprint ?? null,
            cacheKey: record.cacheKey ?? null,
            cacheHit: record.cacheHit === 'local' || record.cacheHit === 'remote' ? record.cacheHit : false,
          },
        }
      : {}),
  };
}

function readinessFailure(root: string, serial: string, logsDir: string) {
  const exit = serial.startsWith('apksim:') && getProject(root)?.apksim?.exit;
  if (exit && exit.code !== 0 && exit.missingJna) return new ApkSimJnaError();
  return {
    message:
      exit && exit.code !== 0
        ? 'APKSim crashed during launch verification.'
        : 'The app failed its launch readiness check.',
    remedy: `Read the launch error above or run \`stim logs --errors\`. The full timeline is in ${logsDir}.`,
  };
}

function apkSimLaunchFailure(error: unknown, cancelled: boolean, command: string) {
  if (error instanceof WorkspaceProcessCleanupError || cancelled) throw error;
  if (error instanceof DeviceAdmissionRefusal) return error;
  if (error instanceof ApkSimJnaError) return { code: LAUNCH_FAILED, message: error.message, remedy: error.remedy };
  if (error instanceof ApkSimStartupCrash && error.windowed)
    return {
      code: LAUNCH_FAILED,
      message: error.message,
      remedy:
        (error.relaunchesExhausted ? `Run \`${command}\` again. If it still crashes, run ` : 'Run ') +
        '`stim settings set androidEmulatorApp stim-desktop` for headless APKSim, then retry `stim android`.',
    };
  if (error instanceof ApkSimStartupCrash && error.relaunchesExhausted)
    return {
      code: LAUNCH_FAILED,
      message: error.message,
      remedy: `Run \`${command}\` again. If it still crashes, run \`stim settings set android.runtime emulator --scope workspace\`, then \`stim android\`.`,
    };
  return { code: LAUNCH_FAILED, message: error instanceof Error ? error.message : String(error), remedy: apkSimRemedy };
}

function unsupportedApkSimRuntime(runtime: AndroidRuntimePlan, apk: string | null, revive?: boolean) {
  return (!apk && !revive) || runtime.devServer || Object.keys(runtime.launchExtras).length;
}

export async function finishAndroidRun({
  apkSimWait,
  reviveApkSim,
  operation,
  runtime,
  runtimePreparation,
  lease,
  releaseLease,
  root,
  slot,
  json,
  metroCheck,
  useBuildCache,
  variant,
  release,
  metroPort,
  logsDir,
  emuLog,
  device,
  physical,
  remoteDevice,
  cleanAppState = false,
  installedApp,
  bootPromise,
  resolveAvdSerial,
  waitForDeviceBoot,
  bootDuration,
  bootPending,
  apkPath,
  androidPackage: initialPackage,
  androidPackageProblem,
  record,
  waitedForBuild,
  ccache,
  uploadPending,
  fingerprintCheck,
  providerUpload,
  providerName,
  remote,
  abandonedRemote: remoteWasAbandoned,
  started,
  startedAt,
  writer,
  phase,
  fail,
  readApkPackage,
  readProjectPackage,
  packageRemedy,
  install,
  launch,
  launchRelease,
  resolveDevClientScheme,
  verifyLaunched,
  verifyReleaseLaunched,
  startLogStream,
  kill,
  pidAlive,
  verifyCollector,
  clearLaunch,
  writeLaunch,
  recordBuild,
  now,
  out,
  emit,
  recordRun,
  devServer,
  agentDriver,
  enterPhase,
  enterActivity,
  rebootDevice,
  dataFreeBytes = androidDataFreeBytes,
  trimCaches = trimAndroidCaches,
  wipeDevice = teardownOwnedAvd,
}: FinishAndroidRunArgs): Promise<RunAndroidResult> {
  const { env, signal } = operation ?? {};
  let androidPackage = initialPackage;
  let leaseWarned = false;
  const raiseLeaseFor = (boundMs: number, beforeInstall: boolean): RunAndroidResult | null => {
    const step = lease?.raise(boundMs);
    if (!step || step.ok) return null;
    if (beforeInstall) {
      const refusal = lostRefusal(step.holder, step.expiresAt, now());
      return fail(refusal.code, refusal.message, refusal.remedy, { lease: refusal.lease });
    }
    if (!leaseWarned) {
      leaseWarned = true;
      phase('lease', chalk.yellow(lostLine(step.holder, step.expiresAt, now())));
    }
    return null;
  };

  enterPhase('device');
  if (bootPending()) enterActivity('booting');
  const booted = await bootPromise;
  enterActivity(null);
  const cancellation = runCancellationSignal(operation);
  throwIfCancelled(cancellation, 'Android launch');
  const runCommand = nativeRunCommand('android', slot, { physical, deviceId: booted.serial });
  if (booted.failed) {
    const diag = diagnoseBootFailure(booted, emuLog, runCommand, physical);
    return fail(diag.code, diag.message, diag.remedy, {
      lines: diag.lines,
      logPath: diag.logPath ? displayPath(root, diag.logPath) : null,
    });
  }
  let serial: string;
  try {
    serial = await resolveInstallSerial({
      root,
      slot,
      device,
      physical,
      remoteDevice,
      serial: booted.serial!,
      resolveAvdSerial,
      waitForDeviceBoot,
      phase,
    });
  } catch (error) {
    return fail(
      NO_DEVICE,
      error instanceof Error ? error.message : String(error),
      `Run \`stim status\` to inspect the owned AVD, then retry \`${runCommand}\`; the APK was not installed.`,
    );
  }
  phase(
    'device',
    apkSimWait
      ? 'experimental APKSim ' + serial
      : physical
        ? `${device.deviceName || serial} (${serial}) connected, not owned by Stim`
        : `${device.avdName || serial} (${serial}) ${device.adopted || device.adoptionPending ? 'adopted' : 'booted'} ${bootDuration()}`,
  );

  async function verifyInstalledApp(packageName: string) {
    const present = await androidPackageInstalled(serial, packageName, { signal: cancellation });
    throwIfCancelled(cancellation, 'Android launch');
    if (present === null) {
      return fail(
        NO_DEVICE,
        `Could not check whether ${packageName} is installed on ${serial}.`,
        'Check that the emulator responds to adb, then retry `stim revive`.',
      );
    }
    if (!present) {
      return fail(
        'STIM_NO_RECORDED_BUILD',
        `${packageName} is no longer installed on emulator ${serial}, so there is no app to relaunch without a build.`,
        `Run \`${runCommand}\` to build, install and launch it.`,
      );
    }
    return { installSkipped: true };
  }

  async function prepareInstall(): Promise<RunAndroidResult | { installSkipped: boolean }> {
    throwIfCancelled(cancellation, 'Android launch');
    if (installedApp) return verifyInstalledApp(installedApp.appId);
    const adopting = !physical && !remoteDevice && Boolean(device.adoptionPending);
    if (adopting || (cleanAppState && !physical && !remoteDevice)) {
      const cleanupFailure = await cleanEmulatorAppState(device, serial, androidPackage, adopting, phase);
      if (cleanupFailure) return fail(cleanupFailure.code, cleanupFailure.message, cleanupFailure.remedy);
    }

    throwIfCancelled(cancellation, 'Android launch');
    const lostBeforeInstall = physical ? raiseLeaseFor(ADB_INSTALL_TIMEOUT_MS, true) : null;
    if (lostBeforeInstall) return lostBeforeInstall;
    enterPhase('install');
    let installTimer = stepTimer(now);
    const installApk = (target: string) => {
      installTimer = stepTimer(now);
      writer.write({
        src: 'build',
        level: 'info',
        event: 'install_attempt',
        platform: 'android',
        appId: androidPackage,
        deviceId: target,
        remote: Boolean(remoteDevice),
        physical,
        msg: `installing APK on ${target}`,
      });
      return install(
        {
          serial: target,
          apkPath: apkPath!,
          packageName: androidPackage,
          allowUninstall: release || adopting,
        },
        ...(cancellation ? [{ signal: cancellation }] : []),
      );
    };
    let installed: InstallResultLike;
    if (adopting && device.avdName && apkPath) {
      const room = {
        root,
        slot,
        avdName: device.avdName,
        apkPath,
        phase,
        rebootDevice,
        dataFreeBytes,
        trimCaches,
        wipeDevice,
        resolveAvdSerial,
      };
      try {
        ({ serial, installed } = await installOnAdoptedAvd(room, serial, installApk));
      } catch (error) {
        throwIfCancelled(cancellation, 'Android launch');
        return fail(
          INSTALL_FAILED,
          `Could not make room on adopted emulator ${device.avdName}: ${String((error as Error)?.message || error)}`,
          `Run \`${runCommand}\` again; adoption remains pending, so it retries the cleanup.`,
        );
      }
    } else installed = await installApk(serial);
    if (installed.failed) {
      const installRemedy =
        remoteDevice?.failureRemedy() ??
        localInstallRemedy({
          reason: installed.reason,
          packageName: androidPackage,
          serial,
          physical,
          useBuildCache,
        });
      return fail(installed.code || INSTALL_FAILED, installed.reason, installRemedy, { lastBuildStatus: true });
    }
    if (adopting) {
      try {
        await withConfigLockAsync(() => {
          const config = loadConfig();
          const current = deviceSlotPlatforms(config?.projects?.[root], slot)?.android;
          if (!config || !current || current.avdName !== device.avdName)
            throw new Error('The adopted emulator assignment changed during installation.');
          delete current.adoptionPending;
          saveConfig(config);
        });
      } catch (error) {
        return fail(
          LAUNCH_FAILED,
          `Could not finish adopting emulator ${device.avdName}: ${String((error as Error)?.message || error)}`,
          'Retry to reconcile the emulator assignment; the app was not launched.',
        );
      }
    }
    const installSkipped = Boolean(installed.skipped);
    phase(
      'install',
      installSkipped
        ? `unchanged (${serial} already has this build) ${installTimer()}`
        : `${basename(apkPath!)} -> ${serial} ${installTimer()}`,
    );
    if (installed.note) {
      phase('install', chalk.yellow(installed.note));
      writer.write({ src: 'build', level: 'warn', event: 'install_uninstalled_first', msg: installed.note });
    }

    return { installSkipped };
  }

  const packageFromApk = installedApp ? null : await readApkPackage(apkPath);
  if (packageFromApk && androidPackage && packageFromApk !== androidPackage) {
    phase('install', chalk.dim(`applicationId ${packageFromApk} (from the APK; project files say ${androidPackage})`));
  }
  if (!installedApp) androidPackage = packageFromApk || androidPackage || (await readProjectPackage());
  if (!androidPackage && androidPackageProblem) {
    return fail(LAUNCH_FAILED, androidPackageProblem, packageRemedy, { lastBuildStatus: true });
  }

  const installation = apkSimWait ? { installSkipped: !!reviveApkSim } : await prepareInstall();
  if ('ok' in installation) return installation;
  const { installSkipped } = installation;

  if (androidPackage) await withConfigLockAsync(() => upsertProject(root, { androidPackage }));
  record.bundleId = androidPackage;
  if (!androidPackage) {
    return fail(
      LAUNCH_FAILED,
      "Could not determine this app's Android package name, so there is nothing to launch.",
      packageRemedy,
      { lastBuildStatus: true },
    );
  }

  if (physical) raiseLeaseFor(0, false);
  const scheme = await runtime.scheme(root, apkPath, resolveDevClientScheme);
  enterPhase('launch');
  const launchTimer = stepTimer(now);
  let launchedAt = now();
  writer.write({
    src: 'build',
    level: 'info',
    marker: true,
    event: 'launch_attempt',
    ts: launchedAt,
    platform: 'android',
    appId: androidPackage,
    deviceId: serial,
    remote: Boolean(remoteDevice),
    physical,
    msg: `launching ${androidPackage} on ${serial}`,
  });
  const recordLaunch = async (restartedPid?: LaunchResultLike['restartedPid']) => {
    writer.write({
      src: 'build',
      level: 'info',
      event: 'app_launched',
      msg:
        (runtime.kind === 'process'
          ? `launched ${androidPackage} on ${serial} (${variant ?? 'debug'}, native process, no Metro)`
          : runtime.kind === 'embedded-js'
            ? `launched ${androidPackage} on ${serial} (${variant}, embedded JS bundle, no Metro)`
            : `launched ${androidPackage} on ${serial} against Metro port ${metroPort}`) +
        restartedAppNote(restartedPid, '; '),
    });
    phase('launch', `${androidPackage}${restartedAppNote(restartedPid)} ${launchTimer()}`);

    if (physical && !remoteDevice) {
      try {
        await clearLaunch(root, 'android');
      } catch (error) {
        out(
          phaseLine(
            'state',
            chalk.yellow(`could not clear Android launch: ${error instanceof Error ? error.message : error}`),
          ),
        );
      }
    }
    if (!physical && !remoteDevice) {
      try {
        await writeLaunch(root, 'android', {
          appId: androidPackage,
          deviceId: serial,
          metroPort,
          release,
          ...(runtime.kind === 'process' ? { runtime: 'process' as const } : {}),
          launchedAt: new Date(launchedAt).toISOString(),
          ...launchedIdentity(device, apkPath, variant, record, Boolean(installedApp)),
          // @ref LLP 0023#project-plugin-launch-data -- a relaunch passes the recorded extras, never the manifest's
          ...(Object.keys(runtime.launchExtras).length ? { launchExtras: { ...runtime.launchExtras } } : {}),
          ...(runtime.devServer ? { devServer: runtime.devServer } : {}),
        });
      } catch (error) {
        out(phaseLine('state', chalk.yellow(`could not record Android launch: ${(error as Error)?.message || error}`)));
      }
    }
  };
  const verify = (component?: string | null, deviceStreamId?: string | null, checkApkSimCrash?: () => void) =>
    runtime.verify(runtimePreparation, {
      operation,
      root,
      slot,
      remoteDevice: Boolean(remoteDevice),
      verifyReleaseLaunched,
      verifyLaunched,
      serial,
      androidPackage,
      variant,
      metroCheck,
      logsDir,
      launchedAt,
      metroPort,
      physical,
      device,
      scheme,
      component: component ?? null,
      checkApkSimCrash,
      phase,
      enterActivity,
      deviceStreamId,
    });
  let apkSimReadiness: RuntimeReadiness | undefined;
  let launched: LaunchResultLike;
  if (apkSimWait) {
    if (!operation || unsupportedApkSimRuntime(runtime, apkPath, reviveApkSim))
      return fail(
        LAUNCH_FAILED,
        'APKSim needs a local APK without plugin launch extras or reverse ports.',
        apkSimRemedy,
      );
    try {
      await launchApkSim({
        root,
        name: serial.slice(7),
        appId: androidPackage,
        apk: reviveApkSim ? null : apkPath,
        port: metroPort,
        scheme,
        operation,
        wait: apkSimWait,
        verify: async (checkCrash) => {
          await recordLaunch();
          phase('logs', 'capturing APKSim output in device.ndjson');
          apkSimReadiness = await verify(null, null, checkCrash);
        },
        out,
        retry: (attempt, limit) => {
          launchedAt = now();
          const msg = 'APKSim crashed before resume (signal 11). Relaunch ' + attempt + ' of ' + limit + '.';
          phase('launch', msg);
          writer.write({ src: 'build', level: 'warn', event: 'apksim_retry', msg });
        },
      });
    } catch (error) {
      const failure = apkSimLaunchFailure(
        error,
        operation.signal.aborted,
        reviveApkSim ? 'stim revive' : 'stim android',
      );
      return fail(failure.code, failure.message, failure.remedy);
    }
    launched = {
      debugHttpHost: metroPort ? 'localhost:' + metroPort : null,
      devClientUrl: scheme && metroPort ? devClientUrl(scheme, metroPort, '127.0.0.1') : undefined,
    };
  } else {
    await notePhoneReverse({ root, slot, serial, metroPort, physical, remoteDevice, runtimeKind: runtime.kind }, out);
    await applyRecordedReverses(
      root,
      { slot: slot ?? 'default', serial, physical, remote: Boolean(remoteDevice) },
      (line) => out(phaseLine('reverse', chalk.yellow(line))),
    );
    launched = await runtime.launch(runtimePreparation, {
      serial,
      androidPackage,
      scheme,
      physical,
      remoteDevice,
      launch,
      launchRelease,
    });
  }
  if (launched.failed) {
    await printNativeCrashReport(
      { root, slot, platform: 'android', deviceId: serial, appId: androidPackage, since: launchedAt },
      logsDir,
      (line) => phase('launch', chalk.red(line)),
      Boolean(remoteDevice),
      signal,
      env,
    );
    return fail(
      launched.code || LAUNCH_FAILED,
      launched.reason,
      launched.remedy ?? launchRemedy(remoteDevice, serial, androidPackage),
      {
        lastBuildStatus: !installedApp,
      },
    );
  }
  if (!apkSimWait) await recordLaunch(launched.restartedPid);

  if (!apkSimWait && runtime.kind === 'metro')
    reportMetroRoute({ launched, remote: Boolean(remoteDevice), metroPort, androidPackage, serial, phase, writer });
  if (launched.devClientNote) {
    phase('metro', chalk.yellow(launched.devClientNote));
    writer.write({ src: 'build', level: 'warn', event: 'dev_client_link_failed', msg: launched.devClientNote });
  }

  const uploadWasAbandoned = await finishAndroidUpload(uploadPending, remote, phase);
  const providerOutcome = providerUploadOutcome(providerUpload ? await providerUpload : null, providerName, env);
  if (providerOutcome) phase('cache', providerOutcome.warn ? chalk.yellow(providerOutcome.line) : providerOutcome.line);
  await settleFingerprintCheck(
    fingerprintCheck,
    'android',
    (line) => phase('fingerprint', chalk.yellow(line)),
    (entry) => writer.write(entry),
  );

  if (!installedApp) {
    persistLastBuild({ recordBuild, root, record, startedAt, durationMs: now() - started, status: 'ok', out });
  }

  const remoteRelease = Boolean(remoteDevice && release);
  let deviceStreamId: string | null = null;
  if (remoteDevice || apkSimWait) {
    const previous = await stopPreviousDeviceLog(root, {
      slot,
      kill,
      alive: pidAlive,
      verify: verifyCollector,
      note: (line) => out(phaseLine('logs', line)),
      operation,
    });
    if (previous.error)
      out(phaseLine('logs', chalk.yellow(`could not stop the previous device log stream: ${previous.error}`)));
  }
  if (remoteDevice) {
    writer.write({
      src: 'build',
      level: 'info',
      event: 'collector_skipped',
      msg: `remote session ${serial}: device logs come from agent-device/EAS, so no adb logcat collector is attached`,
    });
  } else if (!apkSimWait) {
    if (physical) raiseLeaseFor(0, false);
    deviceStreamId = await startCollector({
      root,
      slot,
      serial,
      packageName: androidPackage,
      kill,
      alive: pidAlive,
      verify: verifyCollector,
      out,
      operation,
      startStream: startLogStream,
    });
    phase('logs', displayPath(root, logsDir));
  }

  if (physical) raiseLeaseFor(runtime.verificationWaitMs, false);
  const {
    state: launchState,
    warning: launchWarning,
    unattributed,
  } = apkSimReadiness ?? (await verify(launched.component, deviceStreamId));
  if (launchState === LAUNCH_FATAL) {
    const { message, remedy } = readinessFailure(root, serial, logsDir);
    return fail(LAUNCH_FAILED, message, remedy, {
      lastBuildStatus: !installedApp,
      logPath: displayPath(root, logsDir),
    });
  }
  writer.write(
    androidLaunchOutcomeRecord(runtime.kind, {
      launchState,
      bundleId: androidPackage,
      configuration: variant,
      metroPort,
      unattributed,
    }),
  );

  const leaseFacts = lease?.facts() ?? null;
  await releaseLease();

  const facts = reportAndroidResult({
    root,
    agentDevicePlacement: { physical, adapter: remoteDevice, device },
    agentDriver,
    slot,
    json,
    useBuildCache,
    variant,
    release,
    runtimeKind: runtime.kind,
    metroCheck,
    metroPort,
    logsDir: remoteRelease ? null : logsDir,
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
    durationMs: now() - started,
    writer,
    emit,
    out,
    lease: physical ? leaseFacts : undefined,
    recordRun,
    devServer,
    links: apkSimWait ? undefined : await workspaceLinks(root, { platform: 'android', slot }),
  });
  return { ok: true, facts, uploadsAbandoned: remoteWasAbandoned || uploadWasAbandoned };
}

function localInstallRemedy({
  reason,
  packageName,
  serial,
  physical,
  useBuildCache,
}: {
  reason: string | undefined;
  packageName: string | null | undefined;
  serial: string;
  physical: boolean;
  useBuildCache: boolean;
}): string {
  const conflict = installConflictKind(reason);
  if (!conflict) {
    const transient = transientAdbDeviceState(reason);
    if (transient === 'authorizing') {
      return physical
        ? `${serial} is still authorizing with adb. Unlock the device and accept the USB debugging prompt until \`adb -s ${serial} get-state\` reports \`device\`, then retry.`
        : `${serial} is still authorizing with adb. Wait for \`adb -s ${serial} get-state\` to report \`device\`, then retry.`;
    }
    if (transient === 'offline') {
      return physical
        ? `${serial} is offline in adb. Reconnect the device or run \`adb reconnect\` until \`adb -s ${serial} get-state\` reports \`device\`, then retry.`
        : `${serial} is offline in adb. Wait for \`adb -s ${serial} get-state\` to report \`device\` or restart the emulator with \`stim stop\` and \`stim android\`, then retry.`;
    }
    return `Check that ${serial} is still connected (\`adb devices\`) and has room for the APK.`;
  }
  const rerun = useBuildCache
    ? ' Then run this command again; it installs the APK from cache without building it again.'
    : ' Then run this command again.';
  return (
    `${packageName} is already installed on ${serial} ` +
    (conflict === 'signature' ? 'with a different signer' : 'at a higher versionCode') +
    `. Uninstall it first (\`adb -s ${serial} uninstall ${packageName}\`); its data goes with it.` +
    rerun
  );
}

function launchRemedy(
  remoteDevice: { failureRemedy: () => string } | null,
  serial: string,
  packageName: string,
): string {
  return (
    remoteDevice?.failureRemedy() ??
    `Check the app installed correctly (\`adb -s ${serial} shell pm list packages ${packageName}\`).`
  );
}

async function notePhoneReverse(
  args: {
    root: string;
    slot?: string;
    serial: string;
    metroPort: number | null;
    physical: boolean;
    remoteDevice: unknown;
    runtimeKind: string;
  },
  out: (line: string) => void,
): Promise<void> {
  const { root, slot = 'default', serial, metroPort } = args;
  if (!args.physical || args.remoteDevice || args.runtimeKind !== 'metro' || typeof metroPort !== 'number') return;
  try {
    await recordPhoneReverse(root, slot, serial, metroPort);
  } catch (error) {
    out(
      phaseLine(
        'state',
        chalk.yellow(
          `could not record the adb reverse on ${serial}: ${error instanceof Error ? error.message : error}`,
        ),
      ),
    );
  }
}

function reportMetroRoute({
  launched,
  remote,
  metroPort,
  androidPackage,
  serial,
  phase,
  writer,
}: {
  launched: LaunchResultLike;
  remote: boolean;
  metroPort: number | null;
  androidPackage: string;
  serial: string;
  phase: (name: string, text: string) => void;
  writer: AndroidWriter;
}): void {
  if (remote) {
    phase('metro', `public origin ${launched.jsLocation}`);
    return;
  }
  const reversedSummary = (launched.reversed ?? []).join(', ') || `tcp:${metroPort}->tcp:${metroPort}`;
  if (launched.debugHttpHost) {
    phase('metro', `debug_http_host ${launched.debugHttpHost} + adb reverse ${reversedSummary}`);
    return;
  }
  phase(
    'metro',
    chalk.yellow(`adb reverse ${reversedSummary}; ${launched.debugHttpHostNote || 'debug_http_host not written'}`),
  );
  writer.write({
    src: 'build',
    level: 'warn',
    event: 'debug_http_host_failed',
    msg: `debug_http_host was not written for ${androidPackage} on ${serial}: ${launched.debugHttpHostNote || 'unknown reason'}`,
  });
}

function diagnoseBootFailure(booted: AndroidBootLike, logFile: string, runCommand: string, physical: boolean) {
  if (booted.code) {
    return {
      code: booted.code,
      message: booted.reason ?? 'The emulator did not boot.',
      remedy: booted.remedy ?? null,
      lines: booted.lines ?? [],
      logPath: booted.logPath ?? null,
    };
  }
  const diag = noDeviceDiagnostic({
    reason: booted.reason ?? 'The emulator did not boot.',
    logFile,
    remedy:
      booted.remedy ??
      `Run \`stim status\` to see what Stim thinks it owns; re-running \`${runCommand}\` creates a fresh owned AVD.`,
    localEmulator: !physical,
  });
  return { code: NO_DEVICE, ...diag };
}
