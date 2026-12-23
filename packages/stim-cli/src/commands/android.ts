import type { RuntimePreparationResult } from '../engine/runtime-plan.ts';
import type { automaticDevicePlacement } from '../device-host/auto-placement.ts';
import { selectAndroidPlacement } from './android/remote.ts';
import type { prepareHostedAndroid, placeHostedAndroid } from '../device-host/hosted-android.ts';
import {
  readHostedAndroid,
  writeDevicePlacementAsync,
  writeHostedAndroidAsync,
  hostedMetroSettings,
} from '../workspace/placement-state.ts';
import { finishHostedAndroidRun } from './android/hosted.ts';
import type { followHostedLaunchLogs } from '../device-host/hosted-logs-sync.ts';
import { type StimContext, workspaceId } from '@stim-cli/core';
import { exitCli, runProcessOperation, verifiedProjectPwd } from '../cli-operation.ts';
import type { AndroidProject } from '../integrations/android-project.ts';
import {
  isProjectPluginFailure,
  withIosOperationScope,
  type IosOperationScope,
} from '../integrations/ios-operation-scope.ts';
import { parseMachine, checkStorage } from '@stim-cli/core/state';
import { projectRegistry } from '../integrations/projects.ts';
import type { ProjectRegistry } from '../integrations/project-registry.ts';
import { easBuildFallbackProfile, isEasBuildFailure, resolveEasDevelopmentBuild } from '../engine/eas-build.ts';
import { configuredAndroidEmulatorApp } from '../devices/android-emulator-viewer.ts';
import {
  deviceSlotFileKey,
  deviceSlotPlatforms,
  parseDeviceSlotOption,
  validateDeviceSlot,
} from '../devices/device-slots.ts';
import { cancelledFailure, runCancellation, runCancellationSignal, withNativeBuildRun } from '../engine/native-run.ts';
import {
  NO_BUILD_PROGRESS,
  observeBuildCleanup,
  runFailureRecord,
  startBuildProgress,
  tapBuildLog,
  thrownRunFailureRecord,
  type BuildProgress,
  type recordFinishedBuild,
} from '../engine/build-progress.ts';
import { join } from 'node:path';
import { defineOp, type Op } from '../cli/define-op.ts';
import chalk from 'chalk';
import type { loadCacheProvider } from '@stim-cli/cache';
import { storedAppId as cacheEntryAppId } from '../cache/build-cache.ts';
import { formatDuration, phaseLine, refuseNoProject, SLOW_STEP_MS, stepClock, stepTimer } from '../command-output.ts';
import type { CcacheActivity, DevServerStart } from '../engine/build-facts.ts';
import { findProjectRoot, projectShortcut } from '../workspace/project.ts';
import {
  resolveCacheProviderConfig,
  resolveSettings,
  metroWarmupUrlSetting,
  metroPortSetting,
  projectSettingsContextAsync,
  SETTING_SHAPE_REMEDY,
  publicUrlSetting,
  remoteEasBuildFallbackSetting,
  remoteEasFallbackSetting,
  tunnelModeSetting,
} from '../workspace/settings.ts';
import { checkEasFallback } from '../engine/eas-fallback.ts';
import {
  waitFlagConflict,
  acquireRunLease,
  releaseLeaseOnAbort,
  runLease,
  leaseExpiryText,
  type RunLease,
} from '../engine/device-lease-run.ts';
import { verifyCollectorOwnership } from '../stimd/logs/ownership.ts';
import {
  admissionLimits,
  getConcurrencyLimits,
  getProject,
  upsertProject,
  withConfigLockAsync,
} from '../workspace/config.ts';
import { acquireBuildLock, releaseBuildLock, waitForBuild as waitForOtherBuild } from '../engine/build-lock.ts';
import { claimFailure } from '../ownership-claim.ts';
import { acquireBuildSlot, releaseBuildSlot } from '../engine/build-slots.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { setRemoteLogSink } from '../remote-log.ts';
import { resolveBuildMachine } from '../build-placement.ts';
import { pidExists, resolveProjectMetro } from '../metro.ts';
import { warmMetro } from '../engine/metro-warmup.ts';
import {
  ensureDevServer,
  type InstalledLaunch,
  type MobileRuntimePreparation,
  ensureWorkspaceStorageSafely,
} from './native-runtime.ts';
import { startDevServer } from './start.ts';
import {
  readRunEstimates,
  recordRunStats,
  recordCapacityRefusal,
  createRunRecorder,
  statsProjectKey,
  type RunEstimates,
} from '../engine/stats.ts';
import { clearWorkspaceLaunchAsync, writeWorkspaceLaunchAsync } from '../stimd/metro/state.ts';
import { readWorkspaceState, recordWorkspaceUseAsync, writeWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import { printLightenedFailure, restoreLightenedDependencies } from '../workspace/lightened.ts';
import {
  installAndroidApp,
  launchAndroidApp,
  launchAndroidReleaseApp,
  ADB_INSTALL_TIMEOUT_MS,
  DEFAULT_METRO_PORT,
} from '../engine/app-install.ts';
import { verifyAndroidReleaseLaunch, verifyLaunch } from '../engine/launch-verify.ts';
import {
  androidDeviceAbi,
  emulatorProbeSession,
  listAdbDevicesAsync,
  listInstalledSystemImages,
  ownedAvdDirectory,
  physicalDeviceModel,
  probeEmulatorSerial,
  resolveOwnedAvdSerialAsync,
  resolvePhysicalDevice,
  waitForBoot,
  type trimAndroidCaches,
  type androidDataFreeBytes,
} from '../devices/android.ts';
import type { teardownOwnedAvd } from '../devices/teardown.ts';
import { DeviceAdmissionRefusal, checkDeviceCapacity } from '../engine/device-capacity.ts';
import { diskFloorGate, recordDiskFloorRefusal } from '../daemon/floor.ts';
import {
  didSetUpDevice,
  ensureBooted,
  ensureOwnedDevice,
  RecordedDeviceLostError,
  type OwnedDeviceRecord,
} from '../engine/device.ts';
import { AvdRecoveryError, AvdBootError } from '../engine/device-android.ts';
import {
  ensureRemoteBootOwned,
  ensureMetroReachable as ensureRemoteMetroReachable,
  isManagedRemoteBackend,
  managedRemoteTarget,
  remoteAndroidDeps,
  resolveRemoteContext,
  REMOTE_SESSION_ERROR,
  binOnPath,
} from '../engine/device-remote.ts';
import { detectProviders } from '../engine/metro-reach.ts';
import { selectFromPool } from '../engine/device-pool.ts';

import { CCACHE_NOT_RUN } from '../engine/ccache.ts';
import { checkEasAuth, resolveEasCliBin, resolveRemote, uploadRemote } from '../engine/remote-cache.ts';
import {
  androidBuildOptions,
  androidDevClientScheme,
  dumpApkManifest,
  apkPackage,
  PLATFORM,
  NO_DEVICE,
  noDeviceDiagnostic,
  displayPath,
  pooledAndroidDevice,
} from './android/support.ts';
import { startDeviceLogStream } from '../daemon/client.ts';
import { workspaceStateRemedy, emulatorLogFile, workspaceLogsDir } from '../workspace/paths.ts';
import type { FailExtra, AndroidRecord, RunAndroidResult, AndroidBootLike } from './android/types.ts';
import {
  acquireAndroidArtifactOrRecorded,
  existingAndroidArtifact,
  type PreparedAndroidArtifact,
} from './android/artifact.ts';
import { lookupRecordedBuild, type RecordedBuildRequest } from '../engine/recorded-build.ts';
import { logPostBuildFailure, persistLastBuild, persistThrownBuild } from './android/result.ts';
import { settleArtifactCleanup, unresolvedCleanup } from '../engine/acquire-artifact.ts';
import { apkSimState } from '../apksim/state.ts';
import { apkSimName, apkSimRemedy } from '../apksim/runtime.ts';
import { finishAndroidRun, androidProcessRuntime, type AndroidRuntimePlan } from './android/launch.ts';
import { androidDeviceSelectorRefusal, androidRunBuildPlacement, resolveAndroidRunPlan } from './android/plan.ts';
import { planAndroid } from './android/next-build.ts';
import { androidImageInstallPolicy, ensureSystemImage } from '../devices/android-image.ts';
import {
  agentDriverSetting,
  localAgentDriverLookups,
  resolveLocalAgentDriver,
} from '../devices/local-agent-drivers.ts';

export { androidFacts, lastBuildRecord } from './android/result.ts';

export { killPreviousCollector, startCollector } from './android/collector.ts';

export {
  androidVariantSetting,
  resolveVariant,
  androidSystemImageSetting,
  resolveSystemImage,
  isReleaseVariant,
  NO_FINGERPRINT,
  NO_DEVICE,
  findAapt,
  dumpApkManifest,
  parseXmltree,
  apkPackage,
  apkDevClientFacts,
  androidDevClientScheme,
  noDeviceDiagnostic,
  displayPath,
} from './android/support.ts';

export { formatDuration, phaseLine, shortHash } from '../command-output.ts';

interface AndroidCommandOptions {
  remoteBuild?: string;
  easProfile?: string;
  recordedBuild?: RecordedBuildRequest;
  installedApp?: InstalledLaunch;
  expectedDevice?: string;
  cleanAppState?: boolean;
  slot?: string;
  json?: boolean;
  metroCheck?: boolean;
  buildCache?: boolean;
  variant?: string;
  systemImage?: string;
  deviceProfile?: string;
  remote?: string;
  device?: string | boolean;
  wait?: string | boolean;
  plan?: boolean;
}

export function androidOp(): Op {
  return defineOp({
    name: 'android',
    description:
      "Build (or install from the shared cache), install and launch this workspace's Android app on its owned " +
      'emulator. React Native and Expo Debug runs start the dev server when it is not running.',
    options: {
      easProfile: {
        flags: '--eas-profile <name>',
        description: 'Download a matching EAS development build; on a miss, print the build command without running it',
      },
      slot: {
        flags: '--slot <name>',
        description: 'Reusable device slot within this workspace (default: default)',
        parse: parseDeviceSlotOption,
      },
      remoteBuild: {
        flags: '--remote-build <value>',
        description:
          'Build on local, auto, remote (remote machines first), remote-only (never here), or one named machine; a name refuses without fallback',
        parse: resolveBuildMachine,
      },
      json: {
        flags: '--json',
        description: 'Emit the facts as a single JSON line on stdout; every other line goes to stderr',
      },
      plan: {
        flags: '--plan',
        description:
          'Predict the next build without building, booting or installing: resolve the fingerprint, check the local ' +
          'then remote cache, and print the expected cache result and duration. Writes no Stim state.',
      },
      metroCheck: {
        flags: '--no-metro-check',
        description:
          'Skip the reserved-port Metro health check and do not start it (the app will load no bundle unless something else serves it)',
      },
      buildCache: {
        flags: '--no-build-cache',
        description:
          "Build fresh, ignoring cached artifacts (local and the project's build-cache provider); the fresh build still replaces the cache entry",
      },
      variant: {
        flags: '--variant <name>',
        description:
          'Gradle variant to assemble and install (e.g. productionDebug on a flavored project); overrides the android.variant setting. A variant ending in Release embeds the JS bundle and skips Metro entirely. Default: debug',
      },
      systemImage: {
        flags: '--system-image <id>',
        description:
          "Android system image to create this workspace's owned AVD from, as the sdkmanager package id " +
          '(e.g. "system-images;android-36;google_apis;arm64-v8a"). Overrides the android.systemImage setting for this ' +
          'invocation. An unknown id refuses with STIM_BAD_ARG and prints the installed images.',
      },
      deviceProfile: {
        flags: '--device-profile <id>',
        description:
          "Hardware profile to create this workspace's owned AVD with, as an `avdmanager list device -c` id " +
          '(e.g. "pixel_fold", "pixel_tablet"). Overrides the android.deviceProfile setting for this invocation. ' +
          'An unknown id refuses with STIM_BAD_ARG and prints the available ids.',
      },
      device: {
        flags: '--device [serial]',
        description:
          "Install and launch on a connected physical device instead of this workspace's owned emulator. " +
          'With no serial, the first connected device this workspace can lease is used. Stim never creates, boots, or deletes a physical device.',
      },
      remote: {
        flags: '--remote <target>',
        description:
          'Run on eas, proxy, devicerouter, or a named approved Mac from remote.machines; auto places on an approved Mac when this machine is full or busy; remote tries remote.machines in order first and runs here only when none takes it; remote-only never runs here; local runs here, whatever android.remote says',
        parse: (value: string) => {
          if (!parseMachine(value))
            throw new Error(
              'expected eas, proxy, devicerouter, local, auto, remote, remote-only, or a tailnet machine name',
            );
          return value;
        },
      },
      wait: {
        flags: '--wait <seconds>',
        description:
          'How long to wait for another workspace to release the device it leases, before refusing with STIM_DEVICE_BUSY (default 60, 0 refuses at once). Without --device, bound the owned-device slot wait; without --wait, a queued run waits while the devices ahead of it are listed, and refuses after 90 minutes or once the devices cannot be counted for max(10 minutes, position x 5 minutes) (--no-wait refuses immediately).',
      },
      noWait: {
        flags: '--no-wait',
        description:
          "Install on a device another workspace leases instead of waiting: this run takes no lease and, when both workspaces build the same app id, the install terminates the holder's running app. Without --device, refuse a full device cap or existing slot queue immediately.",
      },
    },
    run: async ({ options: opts }) => {
      if (opts.plan) return checkStorage().then(() => planAndroid(opts));
      const cwd = process.cwd();
      const lexicalStart = verifiedProjectPwd(cwd);
      const root = findProjectRoot(cwd, lexicalStart);
      if (!root) {
        refuseNoProject({ json: Boolean(opts.json) });
        return;
      }
      const { value: result, interrupted } = await runProcessOperation(root, async (context) => {
        try {
          return await runAndroidOperation(
            context,
            root,
            { ...opts, waitConflict: waitFlagConflict(process.argv) },
            lexicalStart,
          );
        } catch (error) {
          if (!context.signal.aborted || !isProjectPluginFailure(error)) throw error;
          return null;
        }
      });
      if (!result?.ok) exitCli(interrupted ?? 1);
      else if (result.uploadsAbandoned) exitCli(0);
    },
  });
}

const androidCommand: Op = androidOp();

export default androidCommand;

export function runAndroidOperation(
  context: StimContext,
  root: string,
  opts: AndroidCommandOptions & { waitConflict?: boolean } = {},
  lexicalStart?: string | null,
): Promise<RunAndroidResult> {
  return withNativeBuildRun(
    context,
    root,
    { command: 'android', platform: PLATFORM, slot: opts.slot ?? 'default' },
    async (claim) => {
      const refusal = opts.installedApp
        ? null
        : ((await checkStorage({ fresh: true })) ?? (await restoreLightenedDependencies(root, context)));
      if (refusal) {
        printLightenedFailure(context, refusal, Boolean(opts.json));
        return { ok: false, error: refusal };
      }
      await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, context.signal);
      const progress = startBuildProgress({
        root,
        platform: PLATFORM,
        slot: opts.slot ?? 'default',
        claim,
        note: (line) => context.output('stderr', `${chalk.dim(line)}\n`),
      });
      try {
        return await withIosOperationScope(context, (scope) =>
          runAndroid({
            context,
            scope,
            lexicalStart,
            root,
            buildMachine: opts.remoteBuild,
            slot: opts.slot,
            easProfile: opts.easProfile,
            recordedBuild: opts.recordedBuild,
            installedApp: opts.installedApp,
            expectedDevice: opts.expectedDevice,
            cleanAppState: opts.cleanAppState,
            json: Boolean(opts.json),
            metroCheck: opts.metroCheck !== false,
            useBuildCache: opts.buildCache !== false,
            variant: opts.variant ?? null,
            systemImage: opts.systemImage ?? null,
            deviceProfile: opts.deviceProfile ?? null,
            remoteDevice: opts.remote ?? null,
            device: opts.device ?? null,
            wait: opts.wait,
            waitConflict: opts.waitConflict,
            progress,
          }),
        );
      } finally {
        progress.clear();
      }
    },
    { write: (line) => context.output('stderr', `${chalk.dim(phaseLine('lock', line))}\n`) },
  );
}

/** The project a selection loads, or the refusal of a plugin module that failed, which the run reports as its result. */
async function loadedProject(
  load: () => Promise<AndroidProject>,
  signal: AbortSignal,
): Promise<AndroidProject | { refusal: [string | undefined, string, string | undefined] }> {
  try {
    return await load();
  } catch (error) {
    if (!(error instanceof Error) || !isProjectPluginFailure(error) || signal.aborted) throw error;
    const text = (key: string) => {
      const value: unknown = Reflect.get(error, key);
      return typeof value === 'string' ? value : undefined;
    };
    return { refusal: [text('code'), error.message, text('remedy')] };
  }
}

interface RunAndroidOptions {
  context: StimContext;
  /** Ends the plugin module worker an Android plugin build starts when the operation ends. */
  scope?: IosOperationScope;
  /** The project path as supplied, which a plugin module's admission judges; null when it cannot be verified. */
  lexicalStart?: string | null;
  projectRegistry?: Pick<ProjectRegistry, 'selectAndroid'>;
  runtimePlan?: AndroidRuntimePlan;
  automaticDevicePlacement?: typeof automaticDevicePlacement;
  checkEasFallback?: typeof checkEasFallback;
  prepareHostedAndroid?: typeof prepareHostedAndroid;
  placeHostedAndroid?: typeof placeHostedAndroid;
  readHostedAndroid?: typeof readHostedAndroid;
  writeHostedAndroid?: typeof writeHostedAndroidAsync;
  followHostedLaunchLogs?: typeof followHostedLaunchLogs;
  buildMachine?: string;
  progress?: BuildProgress;
  easProfile?: string;
  recordedBuild?: RecordedBuildRequest;
  installedApp?: InstalledLaunch;
  expectedDevice?: string;
  cleanAppState?: boolean;
  resolveEasDevelopmentBuild?: typeof resolveEasDevelopmentBuild;
  slot?: string;
  root: string;
  json?: boolean;
  metroCheck?: boolean;
  useBuildCache?: boolean;
  variant?: string | null;
  systemImage?: string | null;
  deviceProfile?: string | null;
  listSystemImages?: typeof listInstalledSystemImages;
  listDeviceProfiles?: (options?: { signal?: AbortSignal }) => string[] | Promise<string[]>;
  ensureImage?: typeof ensureSystemImage;
  device?: string | boolean | null;
  wait?: string | boolean;
  waitConflict?: boolean;
  acquireLease?: typeof acquireRunLease;
  makeRunLease?: typeof runLease;
  selectPool?: typeof selectFromPool;
  onLeaseSignal?: typeof releaseLeaseOnAbort;
  listDevices?: typeof listAdbDevicesAsync;
  deviceModel?: typeof physicalDeviceModel;
  deviceAbi?: typeof androidDeviceAbi;
  isEmulatorDevice?: typeof probeEmulatorSerial;
  readApkPackage?: (apkPath: string | null) => string | null | Promise<string | null>;
  remoteDevice?: string | null;
  resolveSettingsFor?: typeof resolveSettings;
  resolveRemoteDeviceContext?: typeof resolveRemoteContext;
  remoteDeviceDeps?: typeof remoteAndroidDeps;
  resolveEasBin?: typeof resolveEasCliBin;
  ensureMetroReachable?: typeof ensureRemoteMetroReachable;
  ensureRemoteBootOwned?: typeof ensureRemoteBootOwned;
  detectRemoteProviders?: typeof detectProviders;
  getLimits?: typeof getConcurrencyLimits;
  checkCapacity?: typeof checkDeviceCapacity;
  checkBudget?: typeof diskFloorGate;
  acquireSlot?: typeof acquireBuildSlot;
  releaseSlot?: typeof releaseBuildSlot;
  ensureDevice?: typeof ensureOwnedDevice;
  ensureDeviceBooted?: typeof ensureBooted;
  resolveAvdSerial?: typeof resolveOwnedAvdSerialAsync;
  waitForDeviceBoot?: typeof waitForBoot;
  dataFreeBytes?: typeof androidDataFreeBytes;
  trimCaches?: typeof trimAndroidCaches;
  wipeDevice?: typeof teardownOwnedAvd;
  resolveMetro?: typeof resolveProjectMetro;
  warmMetro?: typeof warmMetro;
  startServer?: typeof startDevServer;
  readState?: typeof readWorkspaceState;
  pidAlive?: typeof pidExists;
  verifyCollector?: typeof verifyCollectorOwnership;
  verifyLaunched?: typeof verifyLaunch;
  ensureStorage?: typeof ensureWorkspaceStorageSafely;
  acquireLock?: typeof acquireBuildLock;
  releaseLock?: typeof releaseBuildLock;
  waitForBuild?: typeof waitForOtherBuild;
  easAuth?: typeof checkEasAuth;
  resolveRemoteBuild?: typeof resolveRemote;
  uploadRemoteBuild?: typeof uploadRemote;
  resolveCacheProvider?: typeof resolveCacheProviderConfig;
  loadCacheProviderModule?: typeof loadCacheProvider;
  storedAppId?: typeof cacheEntryAppId;
  install?: typeof installAndroidApp;
  launch?: typeof launchAndroidApp;
  launchRelease?: typeof launchAndroidReleaseApp;
  verifyReleaseLaunched?: typeof verifyAndroidReleaseLaunch;
  resolveDevClientScheme?: typeof androidDevClientScheme;
  startLogStream?: typeof startDeviceLogStream;
  kill?: (pid: number, signal: NodeJS.Signals) => boolean;
  createWriter?: typeof createNdjsonWriter;
  clearLaunch?: typeof clearWorkspaceLaunchAsync;
  writeLaunch?: typeof writeWorkspaceLaunchAsync;
  writeState?: (root: string, patch: Record<string, unknown>) => unknown;
  recordBuild?: typeof recordFinishedBuild;
  recordStats?: typeof recordRunStats;
  recordCapacityRefusal?: typeof recordCapacityRefusal;
  readEstimates?: typeof readRunEstimates;
  now?: () => number;
  out?: (line: string) => void;
  emit?: (line: string) => void;
}

function resolveRunAndroidOptions(
  {
    context,
    root,
    json = false,
    remoteDevice: commandRemoteBackend = null,
    resolveSettingsFor = resolveSettings,
    resolveRemoteDeviceContext = resolveRemoteContext,
    remoteDeviceDeps: makeRemoteDeviceDeps = remoteAndroidDeps,
    resolveEasBin = resolveEasCliBin,
    ensureMetroReachable: ensureRemoteMetro = ensureRemoteMetroReachable,
    ensureRemoteBootOwned: ensureRemoteOwned = ensureRemoteBootOwned,
    detectRemoteProviders = detectProviders,
    metroCheck = true,
    useBuildCache = true,
    easProfile,
    recordedBuild,
    installedApp,
    expectedDevice,
    cleanAppState = false,
    resolveEasDevelopmentBuild: resolveEasBuild = resolveEasDevelopmentBuild,
    variant: variantFlag = null,
    systemImage: systemImageFlag = null,
    deviceProfile: deviceProfileFlag,
    device: deviceFlag = null,
    wait: waitFlag = undefined,
    waitConflict = false,
    acquireLease = acquireRunLease,
    makeRunLease = runLease,
    selectPool = selectFromPool,
    onLeaseSignal = releaseLeaseOnAbort,
    listDevices = listAdbDevicesAsync,
    deviceModel = physicalDeviceModel,
    deviceAbi = androidDeviceAbi,
    isEmulatorDevice = probeEmulatorSerial,
    readApkPackage = async (apkPath: string | null) => apkPackage(await dumpApkManifest(apkPath, { context })),
    getLimits = admissionLimits,
    checkCapacity = checkDeviceCapacity,
    acquireSlot = acquireBuildSlot,
    releaseSlot = releaseBuildSlot,
    ensureDevice = ensureOwnedDevice,
    listSystemImages = listInstalledSystemImages,
    listDeviceProfiles,
    ensureDeviceBooted = ensureBooted,
    resolveAvdSerial = resolveOwnedAvdSerialAsync,
    waitForDeviceBoot = waitForBoot,
    dataFreeBytes,
    trimCaches,
    wipeDevice,
    resolveMetro = resolveProjectMetro,
    warmMetro: prewarmMetro = warmMetro,
    startServer = startDevServer,
    readState = readWorkspaceState,
    pidAlive = pidExists,
    verifyCollector = verifyCollectorOwnership,
    verifyLaunched = verifyLaunch,
    ensureStorage = ensureWorkspaceStorageSafely,
    acquireLock = acquireBuildLock,
    releaseLock = releaseBuildLock,
    waitForBuild = waitForOtherBuild,
    easAuth = checkEasAuth,
    resolveRemoteBuild = resolveRemote,
    uploadRemoteBuild = uploadRemote,
    resolveCacheProvider = resolveCacheProviderConfig,
    loadCacheProviderModule = async (input) => (await import('@stim-cli/cache')).loadCacheProvider(input),
    storedAppId = cacheEntryAppId,
    install = installAndroidApp,
    launch = launchAndroidApp,
    launchRelease = launchAndroidReleaseApp,
    verifyReleaseLaunched = verifyAndroidReleaseLaunch,
    resolveDevClientScheme = (projectRoot, apkPath, options) =>
      androidDevClientScheme(projectRoot, apkPath, { ...options, context }),
    startLogStream = startDeviceLogStream,
    kill = (pid, signal) => process.kill(pid, signal),
    createWriter = createNdjsonWriter,
    clearLaunch = clearWorkspaceLaunchAsync,
    writeLaunch = writeWorkspaceLaunchAsync,
    writeState = writeWorkspaceStateAsync,
    recordBuild,
    recordStats = recordRunStats,
    recordCapacityRefusal: recordRefusal,
    readEstimates = readRunEstimates,
    now = Date.now,
    out = (line) => (context ? context.output('stderr', `${line}\n`) : console.error(line)),
    emit = (line) => (context ? context.output('stdout', `${line}\n`) : console.log(line)),
  }: RunAndroidOptions = {} as RunAndroidOptions,
) {
  return {
    root,
    json,
    commandRemoteBackend,
    resolveSettingsFor,
    resolveRemoteDeviceContext,
    makeRemoteDeviceDeps,
    resolveEasBin,
    ensureRemoteMetro,
    ensureRemoteOwned,
    detectRemoteProviders,
    metroCheck,
    useBuildCache,
    easProfile,
    recordedBuild,
    installedApp,
    expectedDevice,
    cleanAppState,
    resolveEasBuild,
    variantFlag,
    systemImageFlag,
    deviceProfileFlag,
    deviceFlag,
    waitFlag,
    waitConflict,
    acquireLease,
    makeRunLease,
    selectPool,
    onLeaseSignal,
    listDevices,
    deviceModel,
    deviceAbi,
    isEmulatorDevice,
    readApkPackage,
    getLimits,
    checkCapacity,
    acquireSlot,
    releaseSlot,
    ensureDevice,
    listSystemImages,
    listDeviceProfiles,
    ensureDeviceBooted,
    resolveAvdSerial,
    waitForDeviceBoot,
    dataFreeBytes,
    trimCaches,
    wipeDevice,
    resolveMetro,
    prewarmMetro,
    startServer,
    readState,
    pidAlive,
    verifyCollector,
    verifyLaunched,
    ensureStorage,
    acquireLock,
    releaseLock,
    waitForBuild,
    easAuth,
    resolveRemoteBuild,
    uploadRemoteBuild,
    resolveCacheProvider,
    loadCacheProviderModule,
    storedAppId,
    install,
    launch,
    launchRelease,
    verifyReleaseLaunched,
    resolveDevClientScheme,
    startLogStream,
    kill,
    createWriter,
    clearLaunch,
    writeLaunch,
    writeState,
    recordBuild,
    recordStats,
    recordCapacityRefusal: recordRefusal,
    readEstimates,
    now,
    out,
    emit,
  };
}

const runPlanRefusal = (message: string, remedy: string) => ({
  ok: false as const,
  code: 'STIM_BAD_ARG',
  message,
  remedy,
  lines: [],
});

function androidTargetOffloadRefusal(apksim: boolean | undefined, physical: boolean, remote: boolean) {
  if (apksim) return 'APKSim requires a local build';
  if (physical) return 'device builds build here';
  return remote ? 'remote device builds build here' : null;
}

function runtimeRelease(installedApp: InstalledLaunch | undefined, buildRelease: boolean): boolean {
  return installedApp?.kind === 'embedded-js' || buildRelease;
}

function androidSlotOptions(options: RunAndroidOptions) {
  const base = resolveRunAndroidOptions(options);
  const slot = validateDeviceSlot(options.slot);
  if (slot === 'default') return base;
  return {
    ...base,
    ensureDevice: (args: Parameters<typeof base.ensureDevice>[0]) => base.ensureDevice({ ...args, slot }),
    ensureDeviceBooted: (args: Parameters<typeof base.ensureDeviceBooted>[0]) =>
      base.ensureDeviceBooted({ ...args, slot }),
    checkCapacity: (args: Parameters<typeof base.checkCapacity>[0]) => base.checkCapacity({ ...args, slot }),
    selectPool: (args: Parameters<typeof base.selectPool>[0]) => base.selectPool({ ...args, slot }),
    acquireLease: (args: Parameters<typeof base.acquireLease>[0]) => base.acquireLease({ ...args, slot }),
    makeRunLease: (args: Parameters<typeof base.makeRunLease>[0]) => base.makeRunLease({ ...args, slot }),
    clearLaunch: (projectRoot: string, platform: 'ios' | 'android') => base.clearLaunch(projectRoot, platform, slot),
    writeLaunch: ((projectRoot, platform, record) =>
      base.writeLaunch(projectRoot, platform, record, slot)) as typeof base.writeLaunch,
  };
}

function avdSetupFailure(
  error: unknown,
  root: string,
  logFile: string,
): { code: string; message: string; remedy: string; extra?: FailExtra } {
  const refusal = claimFailure(error, 'stim android');
  if (refusal) return refusal;
  if (error instanceof DeviceAdmissionRefusal || error instanceof RecordedDeviceLostError) {
    return { code: error.code, message: error.message, remedy: error.remedy };
  }
  const diag = noDeviceDiagnostic({
    reason: `Could not ensure an owned Android emulator: ${(error as Error)?.message || error}`,
    logFile,
    localEmulator: !(error instanceof AvdRecoveryError),
    remedy:
      error instanceof AvdBootError
        ? error.remedy
        : 'Check that JAVA_HOME and ANDROID_HOME are set correctly, and that an arm64 system image is installed (`sdkmanager "system-images;android-36;google_apis;arm64-v8a"`).',
  });
  return {
    code: NO_DEVICE,
    message: diag.message,
    remedy: diag.remedy,
    extra: { lines: diag.lines, logPath: diag.logPath ? displayPath(root, diag.logPath) : null },
  };
}

function slotKeepsAvd(root: string, slot: string): boolean {
  const android = deviceSlotPlatforms(getProject(root), slot)?.android;
  if (!android?.owned || !android.avdName || android.setupIncomplete || android.bootPending) return false;
  return Boolean(ownedAvdDirectory(android.avdName));
}

function joinPreparedAndroidBoot(
  device: OwnedDeviceRecord,
  boot: () => Promise<AndroidBootLike>,
  failure: (error: unknown) => ReturnType<typeof avdSetupFailure>,
): Promise<AndroidBootLike> {
  if (!device.androidBoot) return boot();
  return device.androidBoot.then(
    ({ serial }) => ({ ok: true, serial }),
    (error: unknown) => {
      const { code, message, remedy, extra } = failure(error);
      return { failed: true, code, reason: message, remedy, lines: extra?.lines, logPath: extra?.logPath };
    },
  );
}

async function finishPreparedAndroidBoot(device: OwnedDeviceRecord, boot: Promise<AndroidBootLike>) {
  if (device.androidBoot) await boot;
}

async function localRunRefusal(
  budgetRefusal: { code: string; message: string; remedy: string } | null,
  target: { kind: string },
  keepsAvd: () => boolean,
  ensureImage: () => ReturnType<typeof ensureSystemImage>,
  recheckSelectors: () => Promise<{ code: string; message: string; remedy: string } | null>,
  signal: AbortSignal | undefined,
): Promise<{ code: string; message: string; remedy: string } | null> {
  if (budgetRefusal || target.kind !== 'emulator' || keepsAvd()) return budgetRefusal;
  let image: Awaited<ReturnType<typeof ensureSystemImage>>;
  try {
    image = await ensureImage();
  } catch (error) {
    if (!signal?.aborted || (error instanceof Error && 'reportCleanup' in error)) throw error;
    return { code: 'STIM_CANCELLED', message: 'during the Android system image install', remedy: '' };
  }
  if (!image.ok) return image;
  return image.installed ? recheckSelectors() : null;
}

export async function runAndroid(options: RunAndroidOptions = {} as RunAndroidOptions): Promise<RunAndroidResult> {
  const { context } = options;
  let {
    root,
    json,
    commandRemoteBackend,
    resolveSettingsFor,
    resolveRemoteDeviceContext,
    makeRemoteDeviceDeps,
    resolveEasBin,
    ensureRemoteMetro,
    ensureRemoteOwned,
    detectRemoteProviders,
    metroCheck,
    useBuildCache: requestedBuildCache,
    easProfile,
    recordedBuild: recordedBuildRequested,
    installedApp,
    expectedDevice,
    cleanAppState,
    resolveEasBuild,
    variantFlag,
    systemImageFlag,
    deviceProfileFlag,
    deviceFlag,
    waitFlag,
    waitConflict,
    acquireLease,
    makeRunLease,
    selectPool,
    onLeaseSignal,
    listDevices,
    deviceModel,
    deviceAbi,
    isEmulatorDevice,
    readApkPackage,
    getLimits,
    checkCapacity,
    acquireSlot,
    releaseSlot,
    ensureDevice,
    listSystemImages,
    listDeviceProfiles,
    ensureDeviceBooted,
    resolveAvdSerial,
    waitForDeviceBoot,
    dataFreeBytes,
    trimCaches,
    wipeDevice,
    resolveMetro,
    prewarmMetro,
    startServer,
    readState,
    pidAlive,
    verifyCollector,
    verifyLaunched,
    ensureStorage,
    acquireLock,
    releaseLock,
    waitForBuild,
    easAuth,
    resolveRemoteBuild,
    uploadRemoteBuild,
    resolveCacheProvider,
    loadCacheProviderModule,
    storedAppId,
    install,
    launch,
    launchRelease,
    verifyReleaseLaunched,
    resolveDevClientScheme,
    startLogStream,
    kill,
    createWriter,
    clearLaunch,
    writeLaunch,
    writeState,
    recordBuild,
    recordStats,
    recordCapacityRefusal: recordRefusal = recordCapacityRefusal,
    readEstimates,
    now,
    out,
    emit,
  } = androidSlotOptions(options);
  const progress = options.progress ?? NO_BUILD_PROGRESS;
  const onReclaim = observeBuildCleanup(progress);

  const slot = validateDeviceSlot(options.slot);
  const started = now();
  const startedAt = new Date(started).toISOString();
  const selectedProject = (options.projectRegistry ?? projectRegistry).selectAndroid(root, options.lexicalStart);
  if ('problem' in selectedProject) {
    const { message, remedy } = selectedProject.problem;
    out(phaseLine('error', chalk.red(`STIM_NO_PROJECT: ${message}`)));
    out(phaseLine('remedy', remedy));
    if (json) emit(JSON.stringify({ code: 'STIM_NO_PROJECT', message, remedy }));
    return { ok: false, error: { code: 'STIM_NO_PROJECT', message, remedy } };
  }
  try {
    await ensureStorage(root, { note: out });
  } catch (error) {
    const code = (error as Error & { code?: string })?.code || 'STIM_WORKSPACE_STATE';
    const message = `Could not prepare this workspace's Stim state: ${(error as Error)?.message || error}`;
    const remedy = workspaceStateRemedy(error);
    out(phaseLine('error', chalk.red(`${code}: ${message}`)));
    out(phaseLine('remedy', remedy));
    if (json) emit(JSON.stringify({ code, message, remedy }));
    return { ok: false, error: { code, message, remedy } };
  }
  const logsDir = workspaceLogsDir(root);
  const buildLog = join(logsDir, `build-${deviceSlotFileKey('android', slot)}.ndjson`);
  const writer = tapBuildLog(
    createWriter(buildLog, { truncate: true, fields: { platform: PLATFORM, slot } }),
    progress,
  );

  setRemoteLogSink(context, (entry) => writer.write(entry));

  const record: AndroidRecord = {
    fingerprint: null,
    cacheKey: null,
    cacheHit: false,
    appPath: null,
    bundleId: null,
    avdName: null,
    deviceName: null,
  };

  const phase = (label: unknown, text: string) => out(phaseLine(label, text));

  const stats = createRunRecorder({
    platform: PLATFORM,
    write: recordStats,
    now,
    note: (line) => out(phaseLine('stats', chalk.dim(line))),
    phases: () => progress.durations(),
    deviceSetup: () => progress.deviceSetupKnown(),
  });
  const recordRun = stats.record;

  let ccacheActivity: CcacheActivity = CCACHE_NOT_RUN;
  let artifactAcquired = false;

  const fail = (
    code: string | undefined,
    message?: string | null,
    remedy?: string | null,
    {
      lastBuildStatus = false,
      setup = false,
      diagnostics = [],
      buildDiagnostics: rawDiagnostics = [],
      retainedClaimRoots,
      lines = [],
      logPath = null,
      lease,
    }: FailExtra = {},
  ): RunAndroidResult => {
    const cancellation = cancelledFailure(context, PLATFORM, { code, message, remedy });
    if (cancellation) ({ code, message, remedy, lines } = cancellation);
    if (lastBuildStatus || artifactAcquired) {
      persistLastBuild({
        recordBuild,
        root,
        record,
        startedAt,
        durationMs: now() - started,
        status: 'failed',
        errorCode: code,
        diagnostics: rawDiagnostics,
        message,
        remedy,
        out,
      });
    }
    logPostBuildFailure(artifactAcquired, writer, runFailureRecord({ code, message, phase: progress.phase() }));
    out(phaseLine('error', chalk.red(`${code}: ${message}`)));
    for (const diagnostic of diagnostics) out(phaseLine('error', chalk.red(diagnostic)));
    for (const line of lines) out(phaseLine('', chalk.dim(line)));
    if (remedy) out(phaseLine('remedy', remedy));
    if (logPath) out(phaseLine('log', logPath));
    if (!setup) recordRun({ failed: true, durationMs: now() - started });
    if (json) {
      emit(
        JSON.stringify({
          code,
          message,
          remedy: remedy ?? null,
          ...(record.devicePlacement ? { devicePlacement: record.devicePlacement } : {}),
          ...(ccacheActivity.status === 'not-run' ? {} : { ccache: ccacheActivity }),
          ...(lease === undefined ? {} : { lease }),
        }),
      );
    }
    writer.close();
    if (!context.signal.aborted) recordDiskFloorRefusal(PLATFORM, code);
    return {
      ok: false,
      error: { code, message, remedy: remedy ?? null, ...(retainedClaimRoots ? { retainedClaimRoots } : {}) },
    };
  };

  const settingsRoot = root;
  const settingsSignal = runCancellationSignal(context) ?? context.signal;
  let settingsContext: Awaited<ReturnType<typeof projectSettingsContextAsync>>;
  try {
    settingsContext = await projectSettingsContextAsync(root, undefined, {
      env: context.env,
      signal: settingsSignal,
    });
  } catch (error) {
    if (!settingsSignal.aborted) throw error;
    return fail('STIM_CANCELLED', 'before resolving project settings', null, { setup: true });
  }
  const projectKey = statsProjectKey({
    root,
    commonDir: settingsContext.gitCommonDir,
    repoRoot: settingsContext.repoRoot,
  });
  stats.setProject(projectKey);
  progress.estimate(projectKey);
  let estimatesRead: RunEstimates | null = null;
  const estimates = (): RunEstimates => (estimatesRead ??= readEstimates({ projectKey, platform: PLATFORM }));
  const settings = resolveSettingsFor(settingsContext);
  const loaded = await loadedProject(
    () => selectedProject.load({ context: settingsContext, settings }, options.scope),
    context.signal,
  );
  if ('refusal' in loaded) return fail(...loaded.refusal, { setup: true });
  const integration = loaded;
  const placement = androidRunBuildPlacement(settings, options.buildMachine, context.env);
  record.buildMachine = placement.selected;
  if (placement.failure) {
    const { code, message, remedy } = placement.failure;
    return fail(code, message, remedy, { setup: true });
  }
  async function planRun() {
    const result = await resolveAndroidRunPlan(
      {
        settings,
        settingsContext,
        env: context.env,
        signal: context.signal,
        slot,
        easProfile,
        recordedBuild: recordedBuildRequested,
        expectedDevice,
        variant: variantFlag ?? (installedApp ? (installedApp.kind === 'embedded-js' ? 'release' : 'debug') : null),
        systemImage: systemImageFlag,
        deviceProfile: deviceProfileFlag,
        device: deviceFlag,
        wait: waitFlag,
        waitConflict,
        remote: commandRemoteBackend,
        buildCache: requestedBuildCache,
        buildMachine: placement.selected,
      },
      {
        preflight: installedApp ? undefined : integration.preflight,
        resolveCacheProvider,
        runtimeKind: integration.runtimeKind,
        variantProblem: installedApp ? () => null : integration.variantProblem,
        detectExpo: () => integration.isExpo,
        listSystemImages,
        listDeviceProfiles,
        warn: (label, message) => out(phaseLine(label, chalk.yellow(message))),
      },
    );
    if (!result.ok) return result;
    const { plan } = result;
    if (!integration.targets.includes(plan.target.kind))
      return runPlanRefusal(
        `This project integration does not support the ${plan.target.kind} Android target.`,
        'Use a local Android emulator for this integration.',
      );
    if (easProfile !== undefined && !integration.eas)
      return runPlanRefusal(
        'This project integration does not support EAS builds.',
        'Use its local Android build recipe.',
      );
    if (plan.apksim) {
      if (cleanAppState)
        return runPlanRefusal('APKSim requires a normal Android install with persistent app data.', apkSimRemedy);
    }
    return result;
  }
  const planned = await planRun();
  if (!planned.ok) return fail(planned.code, planned.message, planned.remedy, { lines: planned.lines });
  const { plan } = planned;
  const deviceSlotWait = {
    automatic: plan.target.kind === 'hosted' && plan.target.machine === 'auto',
    signal: runCancellationSignal(context),
    waitMs: plan.deviceSlotWaitMs,
    waitingFor: (info: Parameters<typeof progress.waitingFor>[0]) => progress.waitingFor(info, 'device-slot'),
    onBootStart: () => progress.bootStarted(),
    onWait: (ms: number) => {
      stats.addDeviceSlotWaitMs(ms);
      if (record.devicePlacement?.decision === 'local' && ms > 0) record.devicePlacement.decision = 'waited-locally';
    },
  };
  const { build: buildPlan, isExpo, cacheProviderConfig } = plan;

  const { variant } = buildPlan;
  const release = runtimeRelease(installedApp, buildPlan.release);
  const recordedLookup = lookupRecordedBuild(recordedBuildRequested, root, {
    platform: 'android',
    configuration: variant,
  });
  const runtimeKind = installedApp?.kind ?? integration.runtimeKind(buildPlan);
  const appMode = runtimeKind === 'process' ? 'process' : runtimeKind === 'metro' ? 'development' : 'release';
  record.configuration = variant ?? 'debug';
  const allowEasFallback = () => !plan.apksim && !installedApp && integration.eas && remoteEasFallbackSetting(settings);
  const localSelectors = (target: { systemImage: string | null; deviceProfile: string | null }) =>
    androidDeviceSelectorRefusal(
      {
        settingsContext,
        signal: context.signal,
        slot,
        systemImageFlag,
        deviceProfileFlag,
        systemImage: target.systemImage,
        deviceProfile: target.deviceProfile,
        physical: false,
        remoteBackend: null,
        installImages: androidImageInstallPolicy(settings),
      },
      { listSystemImages, listDeviceProfiles },
    );
  const hosting = await selectAndroidPlacement({
    root,
    slot,
    target: plan.target,
    release,
    appMode,
    metroCheck,
    noWait: plan.deviceSlotWaitMs === 0,
    waitMs: plan.deviceSlotWaitMs,
    signal: settingsSignal,
    buildMachine: options.buildMachine,
    read: options.readHostedAndroid,
    resolveSerial: resolveAvdSerial,
    prepare: options.prepareHostedAndroid,
    automatic: options.automaticDevicePlacement,
    ...(allowEasFallback()
      ? {
          eas: () =>
            (options.checkEasFallback ?? checkEasFallback)({
              root,
              platform: PLATFORM,
              env: context.env,
              operation: context,
              slot,
              release,
              isExpo,
              tunnelMode: tunnelModeSetting(settings),
              publicUrl: publicUrlSetting(settings),
              localOnlyFlags: [
                ...(typeof systemImageFlag === 'string' ? ['--system-image'] : []),
                ...(typeof deviceProfileFlag === 'string' ? ['--device-profile'] : []),
              ],
            }),
        }
      : {}),
    localSelectors,
    checkBudget: (args) => (options.checkBudget ?? diskFloorGate)({ ...args, env: context.env, onReclaim }),
    note: out,
    phase,
    log: (entry) => writer.write(entry),
    fromFlag: commandRemoteBackend !== null,
  });
  if ('failure' in hosting) return fail(hosting.failure.code, hosting.failure.message, hosting.failure.remedy);
  const { target, hostedTarget, budget, selectors } = hosting;
  record.devicePlacement = hosting.devicePlacement;
  await writeDevicePlacementAsync(root, slot, PLATFORM, record.devicePlacement);
  const physical = target.kind === 'physical';
  const remoteBackend = target.kind === 'remote' ? target.backend : null;
  if (hostedTarget) {
    if (settings.androidEmulatorApp !== undefined)
      phase('device', 'androidEmulatorApp is ignored on a hosting Mac; the emulator boots headless.');
    if (appMode === 'development' && (publicUrlSetting(settings) || tunnelModeSetting(settings)))
      phase(
        'metro',
        'metro.publicUrl and metro.tunnel are ignored on a hosting Mac; Metro uses links this machine opens to the host.',
      );
  }
  const localRefusal = await localRunRefusal(
    budget.refusal,
    target,
    () => Boolean(plan.apksim || expectedDevice) || slotKeepsAvd(root, slot),
    () =>
      (options.ensureImage ?? ensureSystemImage)({
        requested: target.kind === 'emulator' ? target.systemImage : null,
        policy: androidImageInstallPolicy(settings),
        env: context.env,
        signal: settingsSignal,
        note: (line) => phase('image', line),
      }),
    () => localSelectors(target.kind === 'emulator' ? target : { systemImage: null, deviceProfile: null }),
    settingsSignal,
  );
  if (localRefusal) return fail(localRefusal.code, localRefusal.message, localRefusal.remedy);
  const remoteContext = remoteBackend
    ? await resolveRemoteDeviceContext({
        root,
        platform: PLATFORM,
        backend: remoteBackend,
        env: context.env,
        operation: context,
        easBin: resolveEasBin(root)?.file ?? null,
      })
    : null;
  if (remoteContext && 'failed' in remoteContext) {
    return fail(remoteContext.code ?? REMOTE_SESSION_ERROR, remoteContext.failed, remoteContext.remedy);
  }
  const easBuild = await resolveEasBuild({
    context,
    root,
    platform: PLATFORM,
    profile: easProfile,
    note: out,
    isExpo,
    physical,
    selectors: [variantFlag],
    buildCache: requestedBuildCache,
    env: context.env,
    signal: settingsSignal,
  }).catch((error) => {
    const cancelled = cancelledFailure(context, PLATFORM, { code: 'STIM_CANCELLED', message: 'during EAS lookup' });
    if (cancelled) return { ok: false as const, ...cancelled };
    throw error;
  });
  if (isEasBuildFailure(easBuild)) return fail(easBuild.code, easBuild.message, easBuild.remedy);
  const appIds = await integration.appIds();
  let androidPackage = appIds.androidPackage;
  record.bundleId = androidPackage;
  const registerProject = () =>
    withConfigLockAsync(() =>
      upsertProject(root, {
        ...(appIds.bundleId ? { bundleId: appIds.bundleId } : {}),
        ...(androidPackage ? { androidPackage } : {}),
        isExpo,
      }),
    );
  if (!isManagedRemoteBackend(remoteBackend)) await registerProject();
  const project = getProject(root);
  const label = projectShortcut(root, project);

  let remoteDevice: ReturnType<typeof makeRemoteDeviceDeps> | null = null;

  const reservedPort = project?.metroPort ?? null;
  let metroPort: number | null = null;
  let devServer: DevServerStart | null = null;

  async function prepareMetro(): Promise<RuntimePreparationResult<MobileRuntimePreparation>> {
    if (metroCheck) {
      const gate = await ensureDevServer({
        onReclaim,
        env: context.env,
        root,
        port: reservedPort,
        settings: hostedMetroSettings(settings, Boolean(hostedTarget)),
        settingsContext,
        remote: remoteContext !== null,
        reach: hostedTarget ? 'hosted' : null,
        note: out,
        resolve: resolveMetro,
        start: startServer,
        readState,
      });
      if (!gate.ok) {
        return {
          ok: false,
          error: {
            code: gate.code,
            message: gate.message,
            remedy: gate.remedy,
            lines: gate.lines,
            ...(gate.retainedClaimRoots ? { retainedClaimRoots: gate.retainedClaimRoots } : {}),
          },
        };
      }
      metroPort = gate.port;
      devServer = gate.devServer;
      phase(
        'metro',
        `port ${metroPort} (${devServer ? `started: ${devServer.reason}` : `pid ${gate.pid ?? 'unknown, started outside Stim'}`})`,
      );
      return { ok: true, prepared: { metroPort } };
    } else {
      const pin = metroPortSetting(settings, context.env);
      if (pin.error) {
        return { ok: false, error: { code: 'STIM_BAD_ARG', message: pin.error, remedy: SETTING_SHAPE_REMEDY } };
      }
      metroPort = pin.port ?? reservedPort ?? DEFAULT_METRO_PORT;
      phase(
        'metro',
        (pin.port ?? reservedPort)
          ? `port ${metroPort} (not checked)`
          : `no reservation; using ${DEFAULT_METRO_PORT} (not checked)`,
      );
    }
    return { ok: true, prepared: { metroPort } };
  }

  function runtimePlan() {
    return (
      options.runtimePlan ??
      (installedApp
        ? androidProcessRuntime(
            async () => ({ ok: true, prepared: { metroPort: null } }),
            installedApp.kind,
            installedApp.launchExtras,
            installedApp.devServer ?? null,
          )
        : integration.runtime({ build: buildPlan, prepareMetro, phase }))
    );
  }
  const runtime = runtimePlan();
  const useBuildCache = buildPlan.cache.read;
  const preparation = await runtime.prepare();
  if (!preparation.ok) {
    const { code, message, remedy, lines, retainedClaimRoots } = preparation.error;
    return fail(code, message, remedy, { lines, retainedClaimRoots });
  }
  const runtimePreparation = preparation.prepared;
  metroPort = runtimePreparation.metroPort;

  if (remoteContext) {
    remoteDevice = makeRemoteDeviceDeps(remoteContext.ctx);

    if (metroPort !== null) {
      const reachable = await ensureRemoteMetro({
        ctx: remoteDevice.ctx,
        env: context.env,
        metroPort,
        isExpo,
        tunnelMode: tunnelModeSetting(settings) ?? undefined,
        publicUrl: publicUrlSetting(settings),
        available: detectRemoteProviders(binOnPath, tunnelModeSetting(settings) ?? 'auto'),
      });
      if ('failed' in reachable) {
        return fail(reachable.code ?? REMOTE_SESSION_ERROR, reachable.failed, reachable.remedy);
      }
    }

    checkCapacity = remoteDevice.checkCapacity;
    ensureDevice = remoteDevice.ensureDevice;
    ensureDeviceBooted = remoteDevice.ensureDeviceBooted;
    const remote = remoteDevice;
    install = async (args) => remote.install(args);
    launch = async (args) => remote.launch(args);
  }

  const emuLog = emulatorLogFile(root);
  const limits = getLimits();
  let device: OwnedDeviceRecord;
  let bootDuration = '';
  let bootPending = false;
  let bootPromise!: Promise<AndroidBootLike>;
  let startRemoteBoot: (() => Promise<AndroidBootLike>) | null = null;

  const capacityRefusal = async () => {
    if (plan.deviceSlotWaitMs !== 0) return null;
    if (plan.apksim && project?.apksim && ['running', 'orphaned'].includes(apkSimState(project.apksim))) return null;
    const capacity = await checkCapacity({
      platform: PLATFORM,
      project: plan.apksim ? null : project,
      max: limits.maxDevices,
    });
    if (capacity?.code === 'STIM_AT_CAPACITY')
      recordRefusal({ platform: PLATFORM, max: capacity.max, workspace: workspaceId(root) }, now());
    return capacity;
  };

  if (plan.apksim) {
    const capacity = await capacityRefusal();
    if (capacity) return fail(capacity.code, capacity.message, capacity.remedy);
    const name = apkSimName(root);
    device = { owned: true, deviceName: name, serial: 'apksim:' + name };
    bootPromise = Promise.resolve({ ok: true, serial: device.serial });
  } else if (hostedTarget) {
    device = {
      owned: false,
      systemImage: hostedTarget.choice.systemImage,
      deviceProfile: hostedTarget.choice.deviceProfile,
    };
    bootPromise = Promise.resolve({ ok: true });
  } else if (target.kind === 'physical' && !target.serial) {
    const pooled = await pooledAndroidDevice({
      root,
      selectPool,
      listDevices,
      isEmulatorDevice,
      deviceModel,
      waitSeconds: target.lease.waitSeconds,
      noWait: target.lease.noWait,
      now,
      warn: (line: string) => out(phaseLine('lease', chalk.yellow(line))),
    });
    if ('code' in pooled) return fail(pooled.code, pooled.message, pooled.remedy, pooled.extra);
    device = pooled.device;
    bootPromise = Promise.resolve({ ok: true, serial: pooled.device.serial });
  } else if (target.kind === 'physical') {
    const adb = await listDevices();
    const resolved = await emulatorProbeSession(isEmulatorDevice)((isEmulator) =>
      resolvePhysicalDevice(target.serial, adb, isEmulator),
    );
    if (!resolved.serial) return fail(NO_DEVICE, resolved.error!, resolved.remedy!);
    device = {
      serial: resolved.serial,
      deviceName: (await deviceModel(resolved.serial)) ?? resolved.serial,
      owned: false,
    };
    bootPromise = Promise.resolve({ ok: true, serial: resolved.serial });
  } else {
    if (!remoteDevice) {
      try {
        await configuredAndroidEmulatorApp();
      } catch (err) {
        return fail(
          'STIM_BAD_ARG',
          (err as Error).message,
          'Run `stim settings set androidEmulatorApp emulator` or `stim settings set androidEmulatorApp stim-desktop`.',
        );
      }
    }
    const capacity = await capacityRefusal();
    if (capacity) return fail(capacity.code, capacity.message, capacity.remedy);

    const prepare = stepClock(now);
    try {
      device = await ensureDevice({
        platform: PLATFORM,
        project,
        projectPath: root,
        settingsRoot,
        settings,
        flags: {
          deviceSlotWait,
          systemImage: target.systemImage,
          systemImageFlag: systemImageFlag?.trim() || null,
          deviceProfile: target.deviceProfile,
          expectedDevice,
          allowPendingAndroidBoot: !remoteDevice,
        },
        note: out,
        out,
        logFile: emuLog,
      });
    } catch (err) {
      const failure = avdSetupFailure(err, root, emuLog);
      return fail(failure.code, failure.message, failure.remedy, failure.extra);
    }
    progress.deviceSetup(didSetUpDevice(device, Boolean(remoteDevice)));
    const prepareMs = prepare();
    if (device.created || prepareMs >= SLOW_STEP_MS) {
      phase(
        'device',
        `${device.avdName || device.deviceName || label} ${device.created ? 'created' : 'prepared'} (${formatDuration(prepareMs)})`,
      );
    }

    const boot = (): Promise<AndroidBootLike> =>
      Promise.resolve(
        ensureDeviceBooted({ platform: PLATFORM, device, projectPath: root, deviceSlotWait, out, logFile: emuLog }),
      ).catch((e) => ({
        failed: true as const,
        reason: String((e as Error)?.message || e),
        serial: undefined,
      }));
    const startBoot = (): Promise<AndroidBootLike> => {
      const bootTimer = stepTimer(now);
      const managed = managedRemoteTarget(remoteDevice);
      bootPending = !managed;
      return (
        managed
          ? ensureRemoteOwned({
              root,
              platform: PLATFORM,
              backend: managed.backend,
              sessionName: managed.device.ctx.sessionName,
              operation: context,
              startedAt: new Date(now()).toISOString(),
              maxDurationMinutes: managed.device.ctx.maxDurationMinutes ?? null,
              boot,
              createdSessionId: managed.device.createdSessionId,
              abandonCreatedSession: managed.device.abandonCreatedSession,
              webPreviewUrl: managed.device.webPreviewUrl,
              sessionVendor: managed.device.sessionVendor,
              sessionExpiresAt: managed.device.sessionExpiresAt,
              sessionStateDir: managed.device.activeStateDir,
              activeSessionName: managed.device.activeSessionName,
              writeState,
              register: registerProject,
              notice: (line: string) => out(chalk.dim(phaseLine('lock', line))),
            })
          : joinPreparedAndroidBoot(device, boot, (error) => avdSetupFailure(error, root, emuLog))
      ).then((result) => {
        bootDuration = bootTimer();
        bootPending = false;
        return result;
      });
    };
    // A remote device boots after the build: agent-device's daemon exits five
    // minutes after its last request while no session is open, and nothing
    // restarts it on an EAS host (https://github.com/appandflow/stim/issues/1212).
    if (remoteDevice) startRemoteBoot = startBoot;
    else bootPromise = startBoot();
  }

  record.avdName = device.avdName ?? null;
  record.deviceName = device.deviceName ?? device.avdName ?? null;
  record.deviceSerial = device.serial;
  record.systemImage = device.systemImage;
  record.deviceProfile = device.deviceProfile;

  let preparedArtifact: PreparedAndroidArtifact | undefined;
  async function prepareArtifact(eas: Extract<typeof easBuild, { ok: true }> | null) {
    return installedApp
      ? { ok: true as const, artifact: existingAndroidArtifact(installedApp.appId) }
      : acquireAndroidArtifactOrRecorded(
          recordedLookup.build,
          {
            context,
            root,
            buildLog,
            writer,
            recipe: integration.artifact({
              operation: context,
              root,
              buildLog,
              writer,
              settings,
              buildPlan,
              target: await androidBuildOptions({
                apksim: plan.apksim,
                release,
                physical,
                device,
                variant,
                deviceAbi,
                targetAbiOnly: buildPlan.targetAbiOnly,
                hostedAbi: hostedTarget?.choice.architecture,
              }),
              phase,
              out,
              step: progress.step,
              estimates,
            }),
            targetOffloadRefusal: androidTargetOffloadRefusal(plan.apksim, physical, Boolean(remoteDevice)),
            buildPlan,
            cacheProviderConfig,
            requestedBuildCache,
            easBuild: eas,
            easFallbackProfile: plan.apksim
              ? null
              : easBuildFallbackProfile({
                  profile: remoteEasBuildFallbackSetting(settings),
                  buildMachine: record.buildMachine ?? 'auto',
                  easProfile,
                  eas: integration.eas,
                  isExpo,
                  release,
                  physical,
                  selectors: [variant],
                  buildCache: requestedBuildCache,
                }),
            androidPackage,
            record,
            maxBuilds: limits.maxBuilds,
            progress: {
              phase,
              out,
              stats,
              step: progress.step,
              miss: progress.miss,
              hit: progress.hit,
              place: progress.place,
              waitingOn: progress.waitingOn,
              waitingFor: progress.waitingFor,
            },
          },
          {
            acquireLock,
            releaseLock,
            waitForBuild,
            easAuth,
            resolveRemoteBuild,
            uploadRemoteBuild,
            loadCacheProviderModule,
            storedAppId,
            acquireSlot,
            releaseSlot,
            now,
          },
        );
  }
  const runFromFingerprint = async (): Promise<RunAndroidResult> => {
    if (metroCheck && metroPort !== null && plan.metroWarmup)
      void prewarmMetro({
        port: metroPort,
        platform: 'android',
        isExpo,
        appId: androidPackage,
        bundleUrl: metroWarmupUrlSetting(settings, 'android'),
        logsDir,
        root,
      });
    const acquiredArtifact = await prepareArtifact(easBuild);
    if (!acquiredArtifact.ok) {
      ccacheActivity = acquiredArtifact.ccache;
      const { failure } = acquiredArtifact;
      return fail(failure.code, failure.message, failure.remedy, failure.extra);
    }
    const { artifact } = acquiredArtifact;
    const recordedCache = recordedLookup.build?.cache;
    if (recordedCache) {
      record.fingerprint = recordedCache.fingerprint;
      record.cacheKey = recordedCache.key;
      record.cacheHit = recordedCache.hit;
    }
    progress.cacheEntry(record.cacheKey);
    preparedArtifact = artifact;
    const { apkPath } = artifact;
    ccacheActivity = artifact.ccache;
    androidPackage = artifact.androidPackage;
    record.appPath = apkPath;
    artifactAcquired = !installedApp;
    if (runCancellation(context)) return fail('STIM_CANCELLED', 'before install');

    if (hostedTarget)
      return finishHostedAndroidRun({
        operation: context,
        target: hostedTarget,
        artifact,
        root,
        slot,
        release,
        appMode,
        isExpo,
        metroPort,
        logsDir,
        selectors,
        place: options.placeHostedAndroid ?? (await import('../device-host/hosted-android.ts')).placeHostedAndroid,
        writePlacement: options.writeHostedAndroid ?? writeHostedAndroidAsync,
        verifyLaunch: verifyLaunched,
        followLogs:
          options.followHostedLaunchLogs ?? (await import('../device-host/hosted-logs-sync.ts')).followHostedLaunchLogs,
        writeLaunch,
        readApkPackage,
        resolveDevClientScheme,
        now,
        started,
        startedAt,
        record,
        fail,
        phase,
        enterPhase: progress.step,
        enterActivity: progress.activity,
        out,
        json,
        useBuildCache,
        variant,
        metroCheck,
        writer,
        emit,
        recordRun: (outcome) => recordRun({ ...outcome, remoteDevice: true }),
        devServer,
        recordBuild,
      });

    if (startRemoteBoot) {
      progress.step('device');
      bootPromise = startRemoteBoot();
      const booted = await bootPromise;
      if (booted.failed) {
        if (booted.code) {
          return fail(booted.code, booted.reason ?? 'The remote device did not boot.', booted.remedy ?? null);
        }
        const diag = noDeviceDiagnostic({
          reason: booted.reason ?? 'The remote device did not boot.',
          logFile: emuLog,
          remedy: 'Run `stim status` to inspect the remote device, then retry the command.',
          localEmulator: false,
        });
        return fail(NO_DEVICE, diag.message, diag.remedy, {
          lines: diag.lines,
          logPath: diag.logPath ? displayPath(root, diag.logPath) : null,
        });
      }
    }

    let leaseHandle: RunLease | null = null;
    let stopLeaseSignals: (() => void) | null = null;
    let releasingLease: Promise<void> | null = null;
    const releaseLease = () => {
      if (releasingLease) return releasingLease;
      const held = leaseHandle;
      const stopSignals = stopLeaseSignals;
      leaseHandle = null;
      stopLeaseSignals = null;
      stopSignals?.();
      releasingLease = Promise.resolve()
        .then(() => held?.release())
        .catch((err) => {
          out(phaseLine('lease', chalk.dim(`could not release this run's lease: ${(err as Error)?.message || err}`)));
        });
      return releasingLease;
    };
    if (physical) {
      progress.step('device');
      const acquired = await acquireLease({
        root,
        platform: PLATFORM,
        id: device.serial!,
        deviceName: device.deviceName ?? null,
        idLabel: 'serial',
        waitSeconds: target.lease.waitSeconds,
        noWait: target.lease.noWait,
        installBoundMs: ADB_INSTALL_TIMEOUT_MS,
        signal: context.signal,
        operation: context,
        appId: androidPackage,
        holderAppId: (holder: string) => getProject(holder)?.androidPackage ?? null,
        now,
        warn: (line: string) => out(phaseLine('lease', chalk.yellow(line))),
      });
      if (acquired.status === 'refused') {
        return fail(acquired.refusal.code, acquired.refusal.message, acquired.refusal.remedy, {
          lease: acquired.refusal.lease,
        });
      }
      leaseHandle = makeRunLease({
        root,
        platform: PLATFORM,
        ...(acquired.status === 'leased'
          ? { kind: acquired.kind, expiresAt: acquired.expiresAt, token: acquired.token, ticket: acquired.ticket }
          : { kind: null, expiresAt: null }),
        operation: context,
      });
      if (acquired.status === 'leased') {
        stopLeaseSignals = onLeaseSignal(context, releaseLease);
        phase(
          'lease',
          `${acquired.kind} lease on ${device.serial} until ${leaseExpiryText(acquired.expiresAt, now())}`,
        );
      }
    }

    try {
      return await finishAndroidRun({
        apkSimWait: plan.apksim ? deviceSlotWait : undefined,
        reviveApkSim: !!plan.apksim && !!expectedDevice,
        operation: context,
        runtime,
        runtimePreparation,
        slot,
        lease: leaseHandle,
        releaseLease,
        root,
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
        cleanAppState,
        installedApp,
        bootPromise,
        resolveAvdSerial,
        waitForDeviceBoot,
        dataFreeBytes,
        trimCaches,
        wipeDevice,
        bootDuration: () => bootDuration,
        bootPending: () => bootPending,
        apkPath,
        androidPackage,
        androidPackageProblem: appIds.androidPackageProblem ?? null,
        record,
        waitedForBuild: artifact.waitedForBuild,
        ccache: ccacheActivity,
        uploadPending: artifact.uploadPending,
        fingerprintCheck: artifact.fingerprintCheck,
        providerUpload: artifact.providerUpload,
        providerName: artifact.providerName,
        remote: artifact.remote,
        abandonedRemote: artifact.abandonedRemote,
        started,
        startedAt,
        writer,
        phase,
        fail,
        readApkPackage: (path: string | null) => artifact.apkPackage ?? readApkPackage(path),
        readProjectPackage: async () => (await integration.appIds()).androidPackage,
        packageRemedy: integration.packageRemedy,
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
        recordRun: (outcome) => recordRun({ ...outcome, remoteDevice: Boolean(remoteDevice) }),
        devServer,
        agentDriver: () =>
          resolveLocalAgentDriver(
            agentDriverSetting(settings, context.env),
            localAgentDriverLookups(context.env, { projectRoot: root }),
          ),
        enterPhase: progress.step,
        enterActivity: progress.activity,
        rebootDevice: () =>
          Promise.resolve(
            ensureDeviceBooted({
              platform: PLATFORM,
              device: { ...device, serial: undefined },
              projectPath: root,
              deviceSlotWait,
              out,
              logFile: emuLog,
            }),
          ).catch((e) => ({ failed: true as const, reason: String((e as Error)?.message || e) })),
      });
    } finally {
      await releaseLease();
    }
  };

  const reportRunFailure = (error: unknown): RunAndroidResult => {
    const cleanup = unresolvedCleanup(error);
    const cancelled = cleanup
      ? null
      : cancelledFailure(context, PLATFORM, {
          code: 'STIM_CANCELLED',
          message: 'while finishing the run',
        });
    if (cancelled) return fail(cancelled.code, cancelled.message, cancelled.remedy, { lastBuildStatus: true });
    try {
      logPostBuildFailure(artifactAcquired, writer, thrownRunFailureRecord(error, progress.phase()));
      persistThrownBuild({
        acquired: artifactAcquired,
        error,
        recordBuild,
        root,
        record,
        startedAt,
        durationMs: now() - started,
        out,
      });
      recordRun({ failed: true, durationMs: now() - started });
    } catch (diagnosticError) {
      if (!cleanup) throw diagnosticError;
    }
    throw error;
  };
  let artifactFailure: unknown;
  try {
    return await runFromFingerprint();
  } catch (error) {
    artifactFailure = error;
    return reportRunFailure(error);
  } finally {
    try {
      await settleArtifactCleanup(artifactFailure, preparedArtifact?.release());
    } finally {
      await finishPreparedAndroidBoot(device, bootPromise);
    }
  }
}
