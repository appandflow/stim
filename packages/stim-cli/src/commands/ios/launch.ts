import type { PreparedIosArtifact } from './artifact.ts';
import type { StimContext, StimOutput } from '@stim-cli/core';
import { launchSlotScope, nativeRunCommand, siblingPlatformSlots } from '../../engine/slot-launch.ts';
import { withDrainingCancellation } from '../../engine/operation-state.ts';
import { basename } from 'node:path';
import chalk from 'chalk';
import type { BuildPhase, BuildProgress } from '../../engine/build-progress.ts';
import {
  DEFAULT_METRO_PORT,
  IOS_DEV_MENU_OFF_DEFAULTS_PLIST,
  devClientUrl,
  iosAppProcess,
  restartedAppNote,
} from '../../engine/app-install.ts';
import {
  LAUNCH_BUNDLING,
  LAUNCH_FATAL,
  LAUNCH_UNVERIFIED,
  readCollectorRecords,
  appErrorRecords,
  manifestFailureLaunchLines,
  unattributedLaunchLines,
  unverifiedLaunchLines,
  RELEASE_VERIFY_WAIT_MS,
  repackCompileRemedy,
} from '../../engine/launch-verify.ts';
import type { IosDeps } from './dependencies.ts';
import { writeAgentDeviceBootHook } from '../../engine/agent-device.ts';
import {
  formatDuration,
  appReadinessMessage,
  phaseLine,
  launchErrorReport,
  type LaunchErrorRecord,
  stepTimer,
} from '../../command-output.ts';
import { localNetworkPending, iosDeviceBounds, isWirelessIosDevice } from '../../engine/ios-device.ts';
import { launchErrorPreview } from '../../diagnostics/launch-error-preview.ts';
import { workspaceDevServerMode, type LaunchDevServer, type LaunchedArtifact } from '../../stimd/metro/state.ts';
import type { VerifyLaunchResultLike, DeviceLike, IosBootLike, FailArgs } from './types.ts';
import { PLATFORM, deviceLabel, deviceShortName, appNameFromPath } from './support.ts';
import { type RunLease, DEBUG_VERIFY_STEP_MS, lostLine, lostRefusal } from '../../engine/device-lease-run.ts';
import type { CacheHitLevel, IosFacts } from '../../engine/build-facts.ts';
import type { NdjsonRecord, NdjsonWriter } from '../../ndjson.ts';
import { type ReportIosResultArgs, reportIosResult } from './result.ts';
import { workspaceLinks } from '../../devices/stim-desktop.ts';
import {
  devServerReadiness,
  launchOutcomeRecord,
  type MobileRuntimePreparation,
  type RuntimeReadiness,
} from '../native-runtime.ts';
import type { RuntimePlan } from '../../engine/runtime-plan.ts';
import { COLLECTOR_EXIT_WAIT_MS } from './collector.ts';
import {
  bundleBindFailure,
  captureNativeCrashes,
  IOS_CRASH_REPORT_RETRY,
  noSceneLifecycleTrap,
  printNativeCrashReport,
  simulatorConsolePaths,
} from '../../diagnostics/native-crash.ts';
import { errorDiagnostics } from '../../diagnostics/error-diagnostics.ts';
import type { HostedLaunchLogs } from '../../device-host/hosted-logs-sync.ts';
import { deviceLogReadinessWait } from '../../daemon/client.ts';
import { pickDefaultIosCreation } from '../../devices/ios.ts';
import { shellQuoted } from '../../workspace/git.ts';

interface VerifyIosRunArgs {
  operation?: StimContext;
  root: string;
  slot?: string;
  appPath: string | null;
  d: IosDeps;
  launched: Awaited<ReturnType<IosDeps['launchIosApp']>>;
  configuration: string | null;
  phase: (name: unknown, text: string) => void;
  note: (line: string) => void;
  metroCheck: boolean;
  logsDir: string;
  launchedAt: number;
  metroPort: number | null;
  bundleId: string;
  udid: string;
  scheme?: string;
  physical: boolean;
  appName: string | null;
  lanAddress: string | null;
  lanOrigin: string | null;
  remoteDevice: boolean;
  metroOrigin: string | null;
  enterActivity?: BuildProgress['activity'];
  hostedLogs?: Omit<HostedLaunchLogs, 'stop'>;
  deviceStreamId?: string | null;
}

interface IosRuntimeRoute {
  metroPort: number | null;
  devClientScheme?: string;
  devMenuParams: boolean;
  payloadUrl: string | null;
  launchArguments?: readonly string[];
}

type IosRuntimeLaunchResult = Awaited<ReturnType<IosDeps['launchIosApp']>> | { error: FailArgs };

interface IosRuntimeLaunchContext {
  scheme?: string;
  devMenuParams: boolean;
  lanAddress: string | null;
  launch(route: IosRuntimeRoute): Promise<IosRuntimeLaunchResult>;
}

export type IosRuntimeKind = 'metro' | 'embedded-js' | 'process';

export interface IosRuntimePlan extends RuntimePlan<
  MobileRuntimePreparation,
  IosRuntimeLaunchContext,
  IosRuntimeLaunchResult,
  VerifyIosRunArgs,
  RuntimeReadiness
> {
  kind: IosRuntimeKind;
  /** The arguments every launch passes after the bundle id; the launch record holds them for a relaunch. */
  launchArguments: readonly string[];
  /** The plugin dev server the app loads its JavaScript from, once prepared; the launch record holds it. */
  devServer?: LaunchDevServer | null;
  devMenuParams(root: string, d: IosDeps): boolean;
  scheme(root: string, appPath: string | null, d: IosDeps): string | undefined;
  verificationWaitMs: number;
}

export function iosProcessRuntime(
  prepare: IosRuntimePlan['prepare'],
  kind: 'embedded-js' | 'process' = 'process',
  launchArguments: readonly string[] = [],
  devServer: LaunchDevServer | null = null,
): IosRuntimePlan {
  const plan: IosRuntimePlan = {
    kind,
    prepare,
    launchArguments,
    devServer,
    devMenuParams: () => false,
    scheme: () => undefined,
    verificationWaitMs: RELEASE_VERIFY_WAIT_MS,
    launch: async (_prepared, { launch }) =>
      launch({ metroPort: null, devMenuParams: false, payloadUrl: null, launchArguments: plan.launchArguments }),
    verify: async (_prepared, context) =>
      devServerReadiness(
        await verifyIosProcessRun({ ...context, embeddedJavaScript: kind === 'embedded-js' }),
        plan.devServer ?? null,
        context.phase,
      ),
  };
  return plan;
}

export function iosMetroRuntime(prepare: IosRuntimePlan['prepare']): IosRuntimePlan {
  return {
    kind: 'metro',
    prepare,
    launchArguments: [],
    devMenuParams: (root, d) => d.devClientTakesDevMenuParams(root),
    scheme: (root, appPath, d) => d.devClientScheme(root, appPath),
    verificationWaitMs: DEBUG_VERIFY_STEP_MS,
    launch: async ({ metroPort }, { launch, scheme, devMenuParams, lanAddress }) =>
      launch({
        metroPort,
        devClientScheme: scheme,
        devMenuParams,
        payloadUrl: scheme && metroPort !== null && lanAddress ? devClientUrl(scheme, metroPort, lanAddress) : null,
      }),
    verify: async ({ metroPort }, context) => verifyIosMetroRun({ ...context, metroPort }),
  };
}

function missingCrashReportHint({
  physical,
  remote,
  crashed,
}: {
  physical: boolean;
  remote: boolean;
  crashed: boolean;
}): string {
  return crashed && !physical && !remote
    ? `No attributable native crash report captured yet. ${IOS_CRASH_REPORT_RETRY}`
    : 'No attributable native crash report captured. Read `stim logs --source device` for available output.';
}

async function verifyIosProcessRun({
  operation,
  root,
  slot,
  appPath,
  d,
  launched,
  configuration,
  phase,
  note,
  logsDir,
  launchedAt,
  bundleId,
  udid,
  physical,
  appName,
  remoteDevice,
  embeddedJavaScript,
}: VerifyIosRunArgs & { embeddedJavaScript: boolean }): Promise<RuntimeReadiness> {
  if (remoteDevice) {
    phase('verify', chalk.yellow('UNVERIFIED: remote adapter launch accepted; process verification is unavailable'));
    return { state: LAUNCH_UNVERIFIED };
  }
  const readNativeCrashes = () =>
    remoteDevice
      ? []
      : captureNativeCrashes(
          { root, slot, platform: 'ios', deviceId: udid, appId: bundleId, since: launchedAt, appPath, physical },
          logsDir,
          operation?.signal,
          operation?.env,
        );
  const processCheck = physical
    ? await d.verifyIosDeviceReleaseLaunch({ udid, appName: appName ?? bundleId })
    : await d.verifyReleaseLaunch({ pid: launched?.pid ?? null });
  const crashes = await readNativeCrashes();
  if (processCheck?.verified && !crashes.length) {
    phase(
      'verify',
      `process alive ${formatDuration(processCheck.waitedMs ?? 0)} after launch (${configuration}: no bundle fetch to observe)`,
    );
    return reportLaunchErrors(appErrorRecords(logsDir, 'ios', launchedAt, slot), note, root)
      ? { state: true, warning: 'app errors detected; inspect the error above' }
      : { state: true };
  }
  const noSceneLifecycle = [
    ...crashes,
    ...readCollectorRecords(logsDir).filter(
      (entry) => Number(entry.ts) >= launchedAt && (entry.slot ?? 'default') === (slot ?? 'default'),
    ),
  ].some(noSceneLifecycleTrap);
  for (const line of launchErrorPreview(crashes, root)) note(chalk.red(phaseLine('launch', line)));
  if (noSceneLifecycle) {
    phase('verify', chalk.yellow('FATAL: UIKit refused the launch: the app does not adopt the UIScene lifecycle'));
    return { state: LAUNCH_FATAL, noSceneLifecycle };
  }
  if (!crashes.length)
    note(
      phaseLine(
        'logs',
        missingCrashReportHint({
          physical,
          remote: Boolean(remoteDevice),
          crashed: processCheck?.reason === 'exited',
        }),
      ),
    );
  phase(
    'verify',
    chalk.yellow(
      crashes.length
        ? 'FATAL: the app reported a native crash'
        : processCheck?.reason === 'exited'
          ? `FATAL: the app process exited within ${formatDuration(processCheck.waitedMs ?? 0)} of launch`
          : physical
            ? `UNVERIFIED: devicectl could not read ${udid}'s process list`
            : 'UNVERIFIED: simctl launch reported no process id to check',
    ),
  );
  note(
    chalk.yellow(
      phaseLine(
        '',
        `${embeddedJavaScript ? 'Release' : 'Process'} readiness was not established. Run \`stim logs --errors\` for captured crash reports, or \`stim logs --source device\` for the full device output.`,
      ),
    ),
  );
  return { state: crashes.length || processCheck?.reason === 'exited' ? LAUNCH_FATAL : LAUNCH_UNVERIFIED };
}

export async function verifyIosMetroRun({
  operation,
  root,
  slot,
  appPath,
  d,
  launched,
  phase,
  note,
  metroCheck,
  logsDir,
  launchedAt,
  metroPort,
  bundleId,
  udid,
  scheme,
  physical,
  appName,
  lanAddress,
  lanOrigin,
  remoteDevice,
  metroOrigin,
  enterActivity,
  hostedLogs,
  deviceStreamId,
}: VerifyIosRunArgs): Promise<RuntimeReadiness> {
  const runCommand = nativeRunCommand('ios', slot, { physical, deviceId: udid });
  const readNativeCrashes = () =>
    hostedLogs
      ? hostedLogs.readNativeCrashes()
      : remoteDevice
        ? []
        : captureNativeCrashes(
            { root, slot, platform: 'ios', deviceId: udid, appId: bundleId, since: launchedAt, appPath, physical },
            logsDir,
            operation?.signal,
            operation?.env,
          );
  const deviceProcess = async (): Promise<boolean | null> => {
    const running = await d.iosDeviceProcess({ udid, appName: appName ?? bundleId });
    return running.state === 'unknown' ? null : running.state === 'running';
  };

  const siblings = metroCheck ? await siblingPlatformSlots(root, 'ios', slot) : [];
  const verification: VerifyLaunchResultLike = metroCheck
    ? await withDrainingCancellation(operation, operation?.signal, () =>
        d.verifyLaunch({
          signal: operation?.signal,
          ...(deviceStreamId
            ? { sleep: deviceLogReadinessWait(root, 'ios', slot ?? 'default', deviceStreamId, launchedAt, operation) }
            : {}),
          requireBundleResponse: true,
          slot: launchSlotScope(root, slot),
          appPid: physical || remoteDevice ? null : launched?.pid,
          platformShared: siblings.length > 0,
          onReadinessPending: () => phase('readiness', 'waiting for app readiness (up to 30s after bundle load)'),
          onActivity: enterActivity,
          logsDir,
          since: launchedAt,
          metroPort,
          platform: 'ios',
          mode: workspaceDevServerMode(root),
          readNativeCrashes,
          readDeviceRecords: hostedLogs?.readDeviceRecords,
          ...(hostedLogs || remoteDevice ? {} : { deviceStreamId }),
          deviceLogsThrough: hostedLogs?.deviceLogsThrough,
          processAlive: hostedLogs
            ? hostedLogs.processAlive
            : remoteDevice
              ? null
              : physical
                ? deviceProcess
                : async () => {
                    if (launched?.pid) return d.pidExists(launched.pid);
                    const running = await iosAppProcess(udid, bundleId);
                    return running.state === 'unknown' ? null : running.state === 'running';
                  },
        }),
      )
    : { verified: false, skipped: true };
  const nativeCrashes = verification.errors?.some((record) => record.event === 'native_crash')
    ? []
    : await readNativeCrashes();
  if (nativeCrashes.length) {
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
    const nativeFatal = verification.errors?.some((record) => record.event === 'native_crash');
    const deliveryFailed = verification.record?.event === 'bundle_response_failed';
    const reason = nativeFatal
      ? 'the app reported a native crash'
      : verification.processAlive === false
        ? 'the app process exited'
        : deliveryFailed
          ? 'Metro bundle delivery failed'
          : 'Metro could not build the bundle';
    phase('verify', chalk.red(`FATAL after ${formatDuration(verification.waitedMs ?? 0)}: ${reason}`));
    for (const line of launchErrorPreview(verification.errors ?? [], root)) note(chalk.red(phaseLine('', line)));
    if (verification.processAlive === false && !verification.errors?.some((record) => record.event === 'native_crash'))
      note(phaseLine('logs', missingCrashReportHint({ physical, remote: Boolean(remoteDevice), crashed: true })));
    const noSceneLifecycle = verification.errors?.some(noSceneLifecycleTrap) === true;
    if (noSceneLifecycle) return { state: LAUNCH_FATAL, noSceneLifecycle };
    if (nativeFatal || verification.processAlive === false) {
      note(
        chalk.yellow(
          phaseLine(
            'remedy',
            `Fix the crash, then run \`${runCommand}\` again. A Metro reload cannot restart an exited app.`,
          ),
        ),
      );
    } else if (verification.processAlive === true && metroPort !== null) {
      // Bridgeless RCTInstance resolves DevSettings only in _loadJSBundle's
      // success callback, and RCTDevSettings.initialize is what opens the
      // /message socket, so an iOS app whose first bundle failed is not a Metro
      // peer and no websocket reload can reach it. Fixed by
      // react/react-native#58352, which has landed but is not in a release yet.
      const reloadRemedy = `press Reload on the app's own error screen -- run \`agent-device snapshot -i --platform ios --udid ${udid}\` in your existing automation session to reach it. Neither \`stim reload ios\` nor \`agent-device metro reload\` can: this app never connected to Metro.`;
      note(
        chalk.yellow(
          phaseLine(
            'remedy',
            `The native app is still running. ${deliveryFailed ? 'Check the Metro logs and device connection, then' : 'Fix the JavaScript or TypeScript error, then'} ${reloadRemedy} Do not run \`${runCommand}\` unless native inputs changed or the app process exits.`,
          ),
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
    const hasAppErrors = reportLaunchErrors(verification.errors ?? [], note, root);
    if (hasAppErrors && verification.processAlive === true && metroPort !== null) {
      const reloadRemedy = remoteDevice
        ? `run \`agent-device metro reload --metro-port ${metroPort}\`.`
        : 'run `stim reload ios`.';
      note(
        chalk.yellow(
          phaseLine(
            'remedy',
            `The native app is still running. Fix the JavaScript or TypeScript error; Fast Refresh should apply the edit. If the error screen remains, ${reloadRemedy} Do not run \`${runCommand}\` unless native inputs changed or the app process exits.`,
          ),
        ),
      );
    }
    return {
      state: true,
      warning: hasAppErrors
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
      `BUNDLING: the app asked port ${metroPort} for its bundle; build or delivery was still pending ` +
        `after ${formatDuration(verification.waitedMs ?? 0)} (a cold bundle on a large graph outlasts this window)`,
    );
    note(
      chalk.dim(
        phaseLine('', 'Nothing to do: `stim logs --source metro` shows the build finishing, usually within a minute.'),
      ),
    );
    return { state: LAUNCH_BUNDLING };
  }

  return reportUnverified({
    root,
    verification,
    siblings,
    slot,
    phase,
    note,
    metroPort,
    bundleId,
    udid,
    scheme,
    lanAddress,
    remoteDevice,
    physical,
    lanOrigin,
    metroOrigin,
    logsDir,
    launchedAt,
    launched,
  });
}

function reportUnverified({
  root,
  verification,
  siblings,
  slot,
  phase,
  note,
  metroPort,
  bundleId,
  udid,
  scheme,
  lanAddress,
  remoteDevice,
  physical,
  lanOrigin,
  metroOrigin,
  logsDir,
  launchedAt,
  launched,
}: Pick<
  VerifyIosRunArgs,
  | 'root'
  | 'slot'
  | 'phase'
  | 'note'
  | 'metroPort'
  | 'bundleId'
  | 'udid'
  | 'scheme'
  | 'lanAddress'
  | 'remoteDevice'
  | 'physical'
  | 'lanOrigin'
  | 'metroOrigin'
  | 'logsDir'
  | 'launchedAt'
  | 'launched'
> & { verification: VerifyLaunchResultLike; siblings: string[] }): {
  state: string;
  warning?: string;
  unattributed?: boolean;
} {
  if (verification.unattributed) {
    const [headline, ...lines] = unattributedLaunchLines({ platform: 'ios', metroPort, slot, siblings });
    phase('verify', chalk.yellow(headline));
    for (const line of lines) note(chalk.yellow(phaseLine('', line)));
    return { state: LAUNCH_UNVERIFIED, unattributed: true };
  }

  if (verification.compileErrors?.length) {
    phase('verify', chalk.yellow('UNVERIFIED: Re.Pack delivered a bundle whose compile logged errors'));
    for (const line of launchErrorPreview(verification.compileErrors, root)) note(chalk.yellow(phaseLine('', line)));
    note(chalk.yellow(phaseLine('remedy', repackCompileRemedy('ios'))));
    return { state: LAUNCH_UNVERIFIED, warning: 'Re.Pack compile errors; inspect the error above' };
  }

  if (verification.record) {
    phase('verify', chalk.yellow('UNVERIFIED: bundle delivered, but device log evidence is unavailable'));
    const hasAppErrors = reportLaunchErrors(verification.errors ?? [], note, root);
    note(chalk.yellow(phaseLine('remedy', 'Run `stim status`, then `stim logs --errors` to check the app.')));
    return {
      state: LAUNCH_UNVERIFIED,
      warning: hasAppErrors ? 'app errors detected; inspect the error above' : undefined,
    };
  }

  if (verification.manifestFailure) {
    const [headline, ...lines] = manifestFailureLaunchLines({
      platform: PLATFORM,
      metroPort: metroPort ?? DEFAULT_METRO_PORT,
      manifestFailure: verification.manifestFailure,
      mode: workspaceDevServerMode(root),
    });
    phase('verify', chalk.yellow(headline));
    for (const line of lines) note(chalk.yellow(phaseLine('', line)));
    return { state: LAUNCH_UNVERIFIED };
  }

  phase('verify', chalk.yellow("UNVERIFIED: no bundle request reached this workspace's Metro"));
  for (const line of unverifiedLaunchLines({
    platform: PLATFORM,
    metroPort: metroPort ?? DEFAULT_METRO_PORT,
    waitedMs: verification.waitedMs,
    bundleId,
    udid,
    devClientUrl: scheme
      ? (launched?.url ?? devClientUrl(scheme, metroPort ?? DEFAULT_METRO_PORT, lanAddress ?? undefined))
      : null,
    mode: workspaceDevServerMode(root),
    remote: remoteDevice,
    physical,
    devClient: Boolean(scheme),
    lanOrigin,
    metroOrigin,
    localNetworkPending:
      physical &&
      localNetworkPending(readCollectorRecords(logsDir), {
        since: launchedAt,
        pid: launched?.pid ?? null,
        lanOrigin,
      }),
  }))
    note(chalk.yellow(phaseLine('', line)));
  return { state: LAUNCH_UNVERIFIED };
}

function reportLaunchErrors(errors: LaunchErrorRecord[], note: (line: string) => void, root: string): boolean {
  const report = launchErrorReport(errors, root);
  if (report.summary) note(chalk.dim(phaseLine('launch', report.summary)));
  for (const line of report.lines) note(chalk.yellow(phaseLine('launch', line)));
  return report.lines.length > 0;
}

export interface IosRunCompletion {
  facts: IosFacts;
  uploadsAbandoned: boolean;
}

async function installsOverWifi(
  d: IosDeps,
  udid: string,
  selectedWireless: boolean,
  note: (line: string) => void,
): Promise<boolean> {
  const current = (await d.listIosDevices()).find((entry) => entry.udid === udid);
  const wireless = current ? isWirelessIosDevice(current) : selectedWireless;
  if (wireless) {
    note(
      phaseLine(
        'device',
        `${current?.name ?? udid} is paired over Wi-Fi, so the install and launch go over the network and take longer than over a cable`,
      ),
    );
  }
  return wireless;
}

interface FinishIosRunArgs {
  operation?: StimContext;
  output: StimOutput;
  projectBundleId(): string | null | Promise<string | null>;
  runtime: IosRuntimePlan;
  runtimePreparation: MobileRuntimePreparation;
  devicePlacement?: ReportIosResultArgs['devicePlacement'];
  artifact: PreparedIosArtifact;
  d: IosDeps;
  root: string;
  slot?: string;
  json: boolean;
  release: boolean;
  configuration: string | null;
  buildScheme?: string;
  metroCheck: boolean;
  metroPort: number | null;
  logsDir: string;
  logFile: string;
  device: DeviceLike;
  udid: string;
  physical: boolean;
  wireless: boolean;
  lanAddress: string | null;
  lanOriginUrl: string | null;
  remoteDevice: ReturnType<IosDeps['remoteIosDeps']> | null;
  cleanAppState: boolean;
  installedOnly?: boolean;
  bootPromise: Promise<IosBootLike | null | undefined>;
  bootDuration: () => string;
  /** Whether the run's own simulator or emulator boot is still running. */
  bootPending: () => boolean;
  fail: (args: FailArgs) => null;
  phase: (name: unknown, text: string) => void;
  note: (line: string) => void;
  logWriter: () => NdjsonWriter;
  elapsed: () => number;
  startedAt: string;
  closeWriter: () => void;
  lease: RunLease | null;
  releaseLease: () => void | Promise<void>;
  recordRun: ReportIosResultArgs['recordRun'];
  devServer: ReportIosResultArgs['devServer'];
  agentDriver?: ReportIosResultArgs['agentDriver'];
  enterPhase: (phase: BuildPhase) => void;
  enterActivity: BuildProgress['activity'];
}

async function cleanIosAppState({
  d,
  device,
  udid,
  bundleId,
  devClient,
  adopting,
  cleanAppState,
  remote,
  runCommand,
  phase,
  note,
}: {
  d: IosDeps;
  device: DeviceLike;
  udid: string;
  bundleId: string | null;
  devClient: boolean;
  adopting: boolean;
  cleanAppState: boolean;
  remote: boolean;
  runCommand: string;
  phase: (name: unknown, text: string) => void;
  note: (line: string) => void;
}): Promise<Pick<FailArgs, 'code' | 'message' | 'remedy'> | null> {
  if (!adopting && (!cleanAppState || remote)) return null;
  if (!adopting && !device.owned)
    return {
      code: 'STIM_BAD_ARG',
      message: `cleanAppState clears only a simulator Stim owns, and ${deviceLabel(device, udid)} is not one.`,
      remedy:
        'Pass `--slot <name>` to create an owned simulator beside it. `stim worktree remove` clears the assignment too, but at a linked worktree root it also removes the worktree and its branch.',
    };
  const failure = await sweepIosAppState({
    d,
    udid,
    bundleId,
    devClient,
    resetKeychain: !adopting,
    previous: adopting ? 'the previous workspace' : 'an earlier run',
    phase,
    note,
  });
  if (!failure) return null;
  return {
    code: 'STIM_INSTALL_FAILED',
    message: adopting
      ? `${failure} Stim kept the adoption cleanup pending and did not install or launch the app.`
      : `${failure} Stim did not install or launch the app.`,
    remedy: `Run \`${runCommand}\` again after simulator tooling is responsive.`,
  };
}

async function sweepIosAppState({
  d,
  udid,
  bundleId,
  devClient,
  resetKeychain,
  previous,
  phase,
  note,
}: {
  d: IosDeps;
  udid: string;
  bundleId: string | null;
  devClient: boolean;
  resetKeychain: boolean;
  previous: string;
  phase: (name: unknown, text: string) => void;
  note: (line: string) => void;
}): Promise<string | null> {
  const swept = await d.clearOtherUserApps({ udid, keep: bundleId });
  if (swept.removed.length) {
    phase('install', `removed ${swept.removed.join(', ')}, left by ${previous}`);
  }
  if (swept.listed && swept.failed.length === 0) {
    if (swept.kept && bundleId) {
      try {
        await d.clearIosAppData(udid, bundleId, {
          defaultsPlist: devClient ? IOS_DEV_MENU_OFF_DEFAULTS_PLIST : null,
        });
      } catch (error) {
        return `Could not clear the data ${bundleId} kept from ${previous}: ${String((error as Error)?.message || error)}`;
      }
      phase('install', `cleared ${bundleId} data left by ${previous}`);
    }
    if (resetKeychain) {
      try {
        await d.resetIosKeychain(udid);
      } catch (error) {
        return `Could not reset the keychain on ${udid}: ${error instanceof Error ? error.message : String(error)}`;
      }
      phase('install', `reset the keychain on ${udid}`);
    }
    return null;
  }
  if (!swept.listed) return `Could not list apps left by ${previous}.`;
  for (const failure of swept.failed) {
    note(chalk.yellow(phaseLine('install', `could not remove ${failure}, left by ${previous}`)));
  }
  return `Could not remove ${swept.failed.join(', ')}, left by ${previous}.`;
}

async function evictUnbindableCacheHit({
  d,
  root,
  slot,
  udid,
  bundleId,
  appPath,
  launchedAt,
  logsDir,
  cacheHit,
  providerName,
  storeKey,
  runCommand,
  local,
  logFields,
  operation,
}: {
  d: IosDeps;
  root: string;
  slot: string | undefined;
  udid: string;
  bundleId: string | null;
  appPath: string;
  launchedAt: number;
  logsDir: string;
  cacheHit: CacheHitLevel;
  providerName: string | null;
  storeKey: string | null;
  runCommand: string;
  local: boolean;
  logFields: FailArgs['build'];
  operation: VerifyIosRunArgs['operation'];
}): Promise<FailArgs | null> {
  if (!cacheHit || !storeKey || !bundleId || !local) return null;
  const crashes = await captureNativeCrashes(
    { root, slot, platform: 'ios', deviceId: udid, appId: bundleId, since: launchedAt, appPath },
    logsDir,
    operation?.signal,
    operation?.env,
  );
  const symbol = crashes.map(bundleBindFailure).find(Boolean);
  if (!symbol || !(await d.evictBuild('ios', storeKey))) return null;
  const provider = cacheHit === 'remote' || Boolean(providerName);
  return {
    code: 'STIM_LAUNCH_FAILED',
    message: `The cached app cannot start: dyld could not bind ${symbol} between two parts of the app itself.`,
    remedy:
      `Stim removed the cache entry ${storeKey}${provider ? ', but the cache provider may still hold its copy' : ''}. ` +
      `Run \`${runCommand}\`${provider ? ' with `--no-build-cache`' : ''} again to build the app fresh. ` +
      "If the fresh app crashes the same way, the project's own native code is the cause.",
    logPath: logsDir,
    build: logFields,
  };
}

async function failedLaunch({
  crashes,
  launched,
  remedy,
  reason,
  build,
}: {
  crashes: NdjsonRecord[];
  launched: { code?: string; reason?: string };
  remedy: string;
  reason: Omit<Parameters<typeof launchFatalReason>[0], 'noSceneLifecycle'>;
  build: FailArgs['build'];
}): Promise<FailArgs> {
  if ([...crashes, { msg: launched.reason }].some(noSceneLifecycleTrap))
    return {
      code: 'STIM_LAUNCH_FAILED',
      ...(await launchFatalReason({ ...reason, noSceneLifecycle: true })),
      logPath: reason.logsDir,
      build,
    };
  return { code: launched.code || 'STIM_LAUNCH_FAILED', message: launched.reason, remedy, build };
}

export async function launchFatalReason({
  noSceneLifecycle,
  d,
  physical,
  remoteDevice,
  operation,
  logsDir,
}: {
  noSceneLifecycle?: boolean;
  d: IosDeps;
  physical: boolean;
  remoteDevice: unknown;
  operation?: StimContext;
  logsDir: string;
}): Promise<{ message: string; remedy: string }> {
  if (!noSceneLifecycle)
    return {
      message: 'The app failed its launch readiness check.',
      remedy: `Read the launch error above or run \`stim logs --errors\`. The full timeline is in ${logsDir}.`,
    };
  const message =
    'iOS stopped the app at launch because it does not adopt the UIScene lifecycle, which iOS 27 requires.';
  const adopt =
    'Adopt the UIScene lifecycle: a scene delegate and UIApplicationSceneManifest in Info.plist (React Native 0.88 and later templates have them).';
  if (physical || remoteDevice) return { message, remedy: adopt };
  let runtimes: Awaited<ReturnType<IosDeps['listIosRuntimes']>> = [];
  try {
    runtimes = (await d.listIosRuntimes({ signal: operation?.signal })).filter(
      (runtime) => Number(runtime.version.split('.')[0]) < 27,
    );
  } catch {}
  const versions = runtimes
    .map((runtime) => runtime.version)
    .toSorted((x, y) => y.localeCompare(x, undefined, { numeric: true }));
  const newest = versions[0];
  const pick = newest ? pickDefaultIosCreation([], runtimes, { runtime: newest }) : null;
  const model = runtimes
    .flatMap((runtime) => runtime.supportedDeviceTypes)
    .find((type) => type.identifier === pick?.deviceTypeId)?.name;
  const retry = newest
    ? `stim ios --remote local --runtime ${newest}${model ? ` --device-type "${model}"` : ''} --slot ios${newest.replaceAll('.', '-')}`
    : null;
  return {
    message,
    remedy: retry
      ? `${adopt} Or, if its deployment target allows, run it on an installed iOS ${versions.join(', ')} simulator, keeping this run's other flags such as --scheme or --configuration: \`${retry}\`.`
      : `${adopt} Or install an iOS 26 or earlier simulator runtime and run on it, keeping this run's other flags: \`stim ios --remote local --runtime <version> --install-runtime --slot <name>\`.`,
  };
}

function installMayBeProven(adopting: boolean, parkedCacheKey: string | undefined, storeKey: string | null): boolean {
  return !adopting || !parkedCacheKey || parkedCacheKey === storeKey;
}

async function resolveRunBundleId(
  d: IosDeps,
  projectBundleId: () => string | null | Promise<string | null>,
  appPath: string | null,
  bundleId: string | null,
): Promise<string | null> {
  if (!appPath || bundleId) return bundleId;
  return (await d.readBundleId(appPath)) || (await projectBundleId());
}

async function readRunExecutable(
  d: IosDeps,
  appPath: string | null,
  note: (line: string) => void,
): Promise<string | null> {
  const executable = appPath ? await d.readBundleExecutable(appPath) : null;
  if (appPath && !executable) {
    note(
      chalk.dim(
        `Could not read CFBundleExecutable from ${appPath}; the device log predicate falls back to the .app basename.`,
      ),
    );
  }
  return executable;
}

async function recordIosReloadTarget({
  d,
  root,
  physical,
  remoteDevice,
  bundleId,
  udid,
  metroPort,
  release,
  runtimeKind,
  launchArguments,
  devServer = null,
  launchedAt,
  artifact,
  note,
}: {
  d: IosDeps;
  root: string;
  slot?: string;
  physical: boolean;
  remoteDevice: boolean;
  bundleId: string;
  udid: string;
  metroPort: number | null;
  release: boolean;
  runtimeKind: IosRuntimeKind;
  launchArguments: readonly string[];
  devServer?: LaunchDevServer | null;
  launchedAt: number;
  artifact: LaunchedArtifact | null;
  note: (line: string) => void;
}): Promise<void> {
  if (remoteDevice) return;
  if (physical) {
    try {
      await d.clearWorkspaceLaunch(root, 'ios');
    } catch (error) {
      note(
        chalk.yellow(
          phaseLine('state', `could not clear iOS launch: ${error instanceof Error ? error.message : error}`),
        ),
      );
    }
    return;
  }
  try {
    await d.writeWorkspaceLaunch(root, 'ios', {
      appId: bundleId,
      deviceId: udid,
      metroPort,
      release,
      ...(runtimeKind === 'process' ? { runtime: 'process' as const } : {}),
      launchedAt: new Date(launchedAt).toISOString(),
      ...(artifact ? { artifact } : {}),
      // @ref LLP 0023#project-plugin-launch-data -- a relaunch passes the recorded arguments, never the manifest's
      ...(launchArguments.length ? { launchArguments: [...launchArguments] } : {}),
      ...(devServer ? { devServer } : {}),
    });
  } catch (error) {
    note(chalk.yellow(phaseLine('state', `could not record iOS launch: ${(error as Error)?.message || error}`)));
  }
  if (runtimeKind !== 'process') return;
  try {
    writeAgentDeviceBootHook(root);
  } catch (error) {
    note(chalk.yellow(`Could not write agent-device's boot hook: ${error instanceof Error ? error.message : error}`));
  }
}

function installFailureRemedy(remoteDevice: { failureRemedy: () => string } | null): string {
  return (
    remoteDevice?.failureRemedy() ??
    'Check that the simulator is booted and that the app was built for the simulator SDK.'
  );
}

function launchFailureRemedy(
  remoteDevice: { failureRemedy: () => string } | null,
  udid: string,
  bundleId: string,
  logFile: string,
  reason: string | undefined,
  launchArguments: readonly string[],
): string {
  if (remoteDevice) return remoteDevice.failureRemedy();
  if (reason && /system shell .*probably crashed/.test(reason)) {
    return `SpringBoard, the simulator's system shell, is not running, and only a reboot brings it back. Run \`stim stop\`, then \`stim ios\` again. Repeated crashes leave SpringBoard reports in ~/Library/Logs/DiagnosticReports.`;
  }
  return `If the simulator timed out, run \`stim doctor --platform ios\` and resolve any reported host memory pressure before retrying. Otherwise run \`${['xcrun simctl launch --terminate-running-process --console', udid, bundleId, ...launchArguments.map(shellQuoted)].join(' ')}\` to see what the app reports, and check ${logFile}.`;
}

export async function finishIosRun({
  operation,
  output,
  projectBundleId,
  runtime,
  runtimePreparation,
  devicePlacement,
  artifact,
  d,
  root,
  slot,
  json,
  release,
  configuration,
  buildScheme,
  metroCheck,
  metroPort,
  logsDir,
  logFile,
  device,
  udid,
  physical,
  wireless,
  lanAddress,
  lanOriginUrl,
  remoteDevice,
  cleanAppState,
  installedOnly,
  bootPromise,
  bootDuration,
  bootPending,
  fail,
  phase,
  note,
  logWriter,
  elapsed,
  startedAt,
  closeWriter,
  lease,
  releaseLease,
  recordRun,
  devServer,
  agentDriver,
  enterPhase,
  enterActivity,
}: FinishIosRunArgs): Promise<IosRunCompletion | null> {
  const { path: appPath, bundleId: initialBundleId, failureFields: buildFailure, cache } = artifact;
  const {
    hit: cacheHit,
    providerName,
    buildMachine,
    builtOn,
    offloadedTo,
    offloadFallback,
    offloadReason,
    readEnabled: useBuildCache,
    missReason,
    waitedForBuild,
    compilation: compilationCache,
  } = cache;
  const storeHash = cache.identity?.fingerprint ?? null;
  const storeKey = cache.identity?.key ?? null;
  const runCommand = nativeRunCommand('ios', slot, { physical, deviceId: udid });
  let bundleId = initialBundleId;
  let leaseWarned = false;
  const raiseLeaseFor = (boundMs: number, beforeInstall: boolean): FailArgs | null => {
    const step = lease?.raise(boundMs);
    if (!step || step.ok) return null;
    if (beforeInstall) {
      const refusal = lostRefusal(step.holder, step.expiresAt, d.now());
      return { code: refusal.code, message: refusal.message, remedy: refusal.remedy, lease: refusal.lease };
    }
    if (!leaseWarned) {
      leaseWarned = true;
      note(chalk.yellow(phaseLine('lease', lostLine(step.holder, step.expiresAt, d.now()))));
    }
    return null;
  };

  bundleId = await resolveRunBundleId(d, projectBundleId, appPath, bundleId);
  if (appPath && !bundleId) {
    return fail({
      code: 'STIM_INSTALL_FAILED',
      message: `Could not read a bundle identifier from the cached app at ${appPath}.`,
      remedy: 'Remove the cache entry (`stim gc`) and run again to rebuild it.',
      build: { ...buildFailure, appPath },
    });
  }

  if (bundleId) await d.upsertProject(root, { bundleId });

  enterPhase('device');
  if (bootPending()) enterActivity('booting');
  const booted = await bootPromise;
  enterActivity(null);
  if (!booted?.ok) {
    return fail({
      code: booted?.code || 'STIM_NO_DEVICE',
      message: booted?.reason || 'The owned simulator could not be booted.',
      remedy: booted?.remedy || `Run \`${runCommand}\` again to re-establish an owned simulator for this workspace.`,
    });
  }
  const deviceOutcome = physical ? 'connected' : `${device?.adopted ? 'adopted' : 'booted'} ${bootDuration()}`;
  phase('device', `${deviceLabel(device, udid)} ${deviceOutcome}`);

  const scheme = runtime.scheme(root, appPath, d);
  const devMenuParams = runtime.devMenuParams(root, d);
  const appName = appNameFromPath(appPath);
  const appExecutable = await readRunExecutable(d, appPath, note);
  const dropSwapDir = artifact.release;
  let installSkipped = false;
  let launched: IosRuntimeLaunchResult;
  let deviceStreamId: string | null = null;
  let launchedAt = d.now();
  const evictUnbound = () =>
    evictUnbindableCacheHit({
      d,
      root,
      slot,
      udid,
      bundleId,
      appPath,
      launchedAt,
      logsDir,
      cacheHit,
      providerName,
      storeKey,
      runCommand,
      local: !physical && !remoteDevice,
      logFields: { ...buildFailure, appPath, bundleId },
      operation,
    });

  if (physical) {
    const consoleRefusal = await d.checkPhysicalIosLog(operation);
    if (consoleRefusal)
      return fail({
        code: 'STIM_LAUNCH_FAILED',
        message: consoleRefusal.error,
        remedy: consoleRefusal.remedy,
        build: { ...buildFailure, appPath, bundleId },
      });
    const overWifi = await installsOverWifi(d, udid, wireless, note);
    const bounds = iosDeviceBounds(overWifi);
    const lostBeforeInstall = raiseLeaseFor(bounds.installMs, true);
    if (lostBeforeInstall) return fail(lostBeforeInstall);
    const previousCollector = await d.stopPreviousCollector({ root, note, operation });
    if (previousCollector.error)
      return fail({
        code: 'STIM_LAUNCH_FAILED',
        message: `Could not stop the previous device log stream: ${previousCollector.error}`,
        remedy: 'Run `stim stop` and retry.',
        build: { ...buildFailure, appPath, bundleId },
      });
    enterPhase('install');
    const installTimer = stepTimer(d.now);
    const installed = await d.installIosDeviceApp(
      { udid, appPath: appPath!, bundleId, wireless: overWifi },
      { beforeStep: () => raiseLeaseFor(bounds.installMs, false) },
    );
    if (installed?.failed) {
      dropSwapDir();
      return fail({
        code: installed.code || 'STIM_INSTALL_FAILED',
        message: installed.reason ?? `devicectl could not install ${appPath} on ${udid}.`,
        remedy: installed.remedy ?? null,
        build: { ...buildFailure, appPath, bundleId },
      });
    }
    phase('install', `${basename(appPath!)} -> ${deviceLabel(device, udid)} ${installTimer()}`);
    if (installed?.note) {
      note(chalk.yellow(phaseLine('install', installed.note)));
      logWriter().write({ src: 'build', level: 'warn', event: 'install_uninstalled_first', msg: installed.note });
    }
    dropSwapDir();

    raiseLeaseFor(COLLECTOR_EXIT_WAIT_MS + bounds.launchMs, false);
    enterPhase('launch');
    const launchTimer = stepTimer(d.now);
    launchedAt = d.now();
    logWriter().write({
      src: 'build',
      level: 'info',
      marker: true,
      event: 'launch_attempt',
      ts: launchedAt,
      platform: 'ios',
      appId: bundleId,
      deviceId: udid,
      appPath,
      physical: true,
      msg: `launching ${bundleId} on ${udid}`,
    });
    launched = await runtime.launch(runtimePreparation, {
      scheme,
      devMenuParams,
      lanAddress,
      launch: async ({ payloadUrl }) => {
        // devicectl --console launches the app, so each physical launch needs a fresh console.
        const collector = await d.replaceCollector({
          root,
          slot,
          udid,
          bundleId: bundleId!,
          appName,
          physical: true,
          payloadUrl,
          note,
          operation,
        });
        if (!collector?.streamId) {
          return {
            error: {
              code: 'STIM_LAUNCH_FAILED',
              message: `The device log stream, which launches ${bundleId} on a phone, could not be started${collector?.error ? `: ${collector.error}` : '.'}`,
              remedy: `Check ${logFile} and run \`stim logs --source agent\`, then retry.`,
              build: { ...buildFailure, appPath, bundleId },
            },
          };
        }
        deviceStreamId = collector.streamId;
        const started = await d.awaitIosDeviceLaunch({
          udid,
          bundleId: bundleId!,
          appName: appName ?? bundleId!,
          collectorStreamId: collector.streamId,
          sleep: deviceLogReadinessWait(root, 'ios', slot ?? 'default', collector.streamId, launchedAt, operation),
          wireless: overWifi,
          readRecords: () =>
            readCollectorRecords(logsDir).filter(
              (entry) => Number(entry.ts) >= launchedAt && (entry.slot ?? 'default') === (slot ?? 'default'),
            ),
        });
        if (started.failed || !started.pid) {
          return {
            error: {
              code: started.code ?? 'STIM_LAUNCH_FAILED',
              message: started.reason ?? `${bundleId} did not start on ${udid}.`,
              remedy: started.remedy ?? null,
              lines: started.lines ?? [],
              logPath: logsDir,
              build: { ...buildFailure, appPath, bundleId },
            },
          };
        }
        return {
          ok: true,
          mode: payloadUrl ? 'payload-url' : 'launch',
          pid: started.pid,
          ...(payloadUrl ? { url: payloadUrl } : {}),
          ...(lanOriginUrl ? { jsLocation: lanOriginUrl } : {}),
        };
      },
    });
    if ('error' in launched) return fail(launched.error);
    if (launched.failed) {
      return fail({
        code: launched.code ?? 'STIM_LAUNCH_FAILED',
        message: launched.reason ?? `${bundleId} did not start on ${udid}.`,
        remedy: `Check ${logFile} and the workspace collector log, then run the command again.`,
        logPath: logsDir,
        build: { ...buildFailure, appPath, bundleId },
      });
    }
    phase('launch', `${bundleId!} pid ${launched.pid} ${launchTimer()}`);
  } else {
    const adopting = Boolean(device?.adoptionPending);
    const cleanupFailure = await cleanIosAppState({
      d,
      device,
      udid,
      bundleId,
      devClient: Boolean(scheme),
      adopting,
      cleanAppState,
      remote: Boolean(remoteDevice),
      runCommand,
      phase,
      note,
    });
    if (cleanupFailure) return fail({ ...cleanupFailure, build: { ...buildFailure, appPath, bundleId } });
    enterPhase('install');
    const installTimer = stepTimer(d.now);
    const installed = await d.installIosApp(
      {
        udid,
        appPath: appPath!,
        bundleId,
        devClientScheme: scheme,
        schemeApprovals: device.schemeApprovals,
        proveInstalled: installMayBeProven(adopting, device?.parkedCacheKey, storeKey),
      },
      { now: d.now },
    );
    if (installed?.failed) {
      return fail({
        code: installed.code || 'STIM_INSTALL_FAILED',
        message: installed.reason,
        remedy: installFailureRemedy(remoteDevice),
        build: { ...buildFailure, appPath, bundleId },
      });
    }
    if (adopting) await d.clearIosAdoptionPending(root, slot);
    installSkipped = Boolean(installed?.skipped);
    const artifactDuration =
      installed?.artifactDurationMs === undefined
        ? installTimer()
        : `(${formatDuration(installed.artifactDurationMs)})`;
    phase(
      'install',
      installSkipped
        ? `unchanged (${deviceShortName(device, udid)} already has this build) ${artifactDuration}`
        : `${basename(appPath!)} -> ${deviceLabel(device, udid)} ${artifactDuration}`,
    );
    if (!remoteDevice && installed?.devClientPreparationDurationMs !== undefined) {
      phase('install', `dev client prepared (${formatDuration(installed.devClientPreparationDurationMs)})`);
    }
    if (installed.schemeApprovals) await d.recordIosSchemeApprovals(root, udid, installed.schemeApprovals, slot);
    if (installed.pasteboardNote) note(chalk.yellow(phaseLine('install', installed.pasteboardNote)));

    dropSwapDir();

    if (!remoteDevice) {
      const collector = await d.replaceCollector({
        root,
        slot,
        udid,
        bundleId: bundleId!,
        appName,
        appExecutable,
        note,
        operation,
      });
      deviceStreamId = collector.streamId;
    }
    enterPhase('launch');
    const launchTimer = stepTimer(d.now);
    launchedAt = d.now();
    logWriter().write({
      src: 'build',
      level: 'info',
      marker: true,
      event: 'launch_attempt',
      ts: launchedAt,
      platform: 'ios',
      appId: bundleId,
      deviceId: udid,
      appPath,
      remote: Boolean(remoteDevice),
      msg: `launching ${bundleId} on ${udid}`,
    });
    launched = await runtime.launch(runtimePreparation, {
      scheme,
      devMenuParams,
      lanAddress,
      launch: async ({ metroPort: port, devClientScheme, devMenuParams: menuParams, launchArguments }) =>
        d.launchIosApp({
          udid,
          bundleId: bundleId!,
          metroPort: port,
          devClientScheme,
          devMenuParams: menuParams,
          launchArguments,
          consolePaths: await simulatorConsolePaths(
            { deviceId: udid, appId: bundleId!, since: launchedAt },
            true,
            Boolean(remoteDevice),
          ),
        }),
    });
    if ('error' in launched) return fail(launched.error);
    if (launched.failed) {
      const crashes = await printNativeCrashReport(
        { root, slot, platform: 'ios', deviceId: udid, appId: bundleId!, since: launchedAt, appPath },
        logsDir,
        (line) => note(chalk.red(phaseLine('launch', line))),
        Boolean(remoteDevice),
        operation?.signal,
        operation?.env,
      );
      const evicted = await evictUnbound();
      if (evicted) return fail(evicted);
      return fail(
        await failedLaunch({
          crashes,
          launched,
          remedy: launchFailureRemedy(remoteDevice, udid, bundleId!, logFile, launched.reason, runtime.launchArguments),
          reason: { d, physical, remoteDevice, operation, logsDir },
          build: { ...buildFailure, appPath, bundleId },
        }),
      );
    }
    phase('launch', `${bundleId!}${restartedAppNote(launched.restartedPid)} ${launchTimer()}`);
  }

  await recordIosReloadTarget({
    d,
    root,
    slot,
    physical,
    remoteDevice: Boolean(remoteDevice),
    bundleId: bundleId!,
    udid,
    metroPort,
    release,
    runtimeKind: runtime.kind,
    launchArguments: runtime.launchArguments,
    devServer: runtime.devServer,
    launchedAt,
    artifact: appPath
      ? {
          configuration: configuration ?? 'Debug',
          fingerprint: storeHash,
          cacheKey: storeKey,
          cacheHit: cacheHit || false,
        }
      : null,
    note,
  });

  logWriter().write({
    src: 'build',
    level: 'info',
    event: 'launch',
    msg:
      runtime.kind === 'process'
        ? `launched ${bundleId} on ${udid} (${configuration ?? 'Debug'}, native process, no Metro)`
        : runtime.kind === 'embedded-js'
          ? `launched ${bundleId} on ${udid} (${configuration}, embedded JS bundle, no Metro)`
          : `launched ${bundleId} on ${udid} against Metro ${lanOriginUrl ?? `port ${metroPort}`}` +
            (launched?.mode === 'openurl' || launched?.mode === 'payload-url' ? ' (expo-dev-client)' : '') +
            restartedAppNote(launched.restartedPid, '; '),
  });

  if (remoteDevice) {
    logWriter().write({
      src: 'build',
      level: 'info',
      event: 'collector_skipped',
      msg: `remote session ${udid}: device logs come from agent-device/EAS, so no simctl log stream is attached`,
    });
  }

  if (physical) raiseLeaseFor(runtime.verificationWaitMs, false);
  const {
    state: launchState,
    warning: launchWarning,
    unattributed,
    noSceneLifecycle,
  } = await runtime.verify(runtimePreparation, {
    operation,
    root,
    slot,
    appPath,
    d,
    launched,
    configuration,
    phase,
    note,
    metroCheck,
    logsDir,
    launchedAt,
    metroPort,
    bundleId: bundleId!,
    udid,
    scheme,
    physical,
    appName,
    lanAddress,
    lanOrigin: lanOriginUrl,
    remoteDevice: Boolean(remoteDevice),
    metroOrigin: typeof launched?.jsLocation === 'string' ? launched.jsLocation : null,
    enterActivity,
    deviceStreamId,
  });
  if (launchState === LAUNCH_FATAL) {
    const evicted = await evictUnbound();
    if (evicted) return fail(evicted);
    return fail({
      code: 'STIM_LAUNCH_FAILED',
      ...(await launchFatalReason({ noSceneLifecycle, d, physical, remoteDevice, operation, logsDir })),
      logPath: logsDir,
      build: { ...buildFailure, appPath, bundleId },
    });
  }
  logWriter().write(
    launchOutcomeRecord({
      launchState,
      release: runtime.kind === 'embedded-js',
      process: runtime.kind === 'process',
      bundleId,
      configuration,
      metroPort,
      unattributed,
    }),
  );

  const leaseFacts = lease?.facts() ?? null;
  await releaseLease();

  const uploadsAbandoned = await artifact.completeUploads();
  const facts = reportIosResult({
    output,
    devicePlacement,
    root,
    agentDevicePlacement: { physical, adapter: remoteDevice, device },
    agentDriver,
    slot,
    json,
    release,
    runtimeKind: runtime.kind,
    configuration,
    buildScheme,
    metroCheck,
    metroPort,
    logsDir,
    device,
    udid,
    appPath,
    bundleId: bundleId!,
    installSkipped,
    installedOnly,
    elapsed,
    startedAt,
    storeHash,
    storeKey,
    cacheHit,
    missReason,
    compilationCache,
    useBuildCache,
    waitedForBuild,
    launchState,
    launchWarning,
    providerName,
    buildMachine,
    builtOn,
    offloadedTo,
    offloadFallback,
    offloadReason,
    closeWriter,
    webPreviewUrl: remoteDevice?.webPreviewUrl() ?? null,
    lease: physical ? leaseFacts : undefined,
    recordRun,
    devServer,
    links: await workspaceLinks(root, { platform: 'ios', slot }),
  });
  return { facts, uploadsAbandoned };
}
