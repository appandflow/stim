import { resolveBuildPlacement } from '../../build-placement.ts';
import { apkSimPreflight, apkSimRemedy } from '../../apksim/runtime.ts';
import { productFlavorRefusal, readProductFlavors } from '../../integrations/react-native-build.ts';
import { lookupRecordedBuild, type RecordedBuildRequest } from '../../engine/recorded-build.ts';
import type { CacheProviderConfig } from '@stim-cli/cache';
import {
  artifactCachePolicy,
  compilerCacheFallbackMessage,
  optimizationBuildProfile,
  resolveOptimizations,
  type Optimizations,
} from '../../optimizations.ts';
import { resolveAndroidCas, resolveAndroidCompilerCache } from '../../engine/android-cas.ts';
import { parseDeviceWait } from '../../engine/device-lease-run.ts';
import { detectIsExpo } from '../../workspace/project.ts';
import {
  DEFAULT_AVD_DEVICE_PROFILE,
  androidSystemImageAbi,
  hostSystemImageArch,
  listAvdDeviceProfilesAsync,
  listInstalledSystemImages,
  ownedAvdDeviceProfile,
  ownedAvdSystemImage,
  pickDefaultSystemImage,
  profileNeedsFoldFeature,
  systemImageSupportsFold,
} from '../../devices/android.ts';
import { deviceSlotPlatforms } from '../../devices/device-slots.ts';
import { androidImageInstallPolicy, type AndroidImageInstallPolicy } from '../../devices/android-image.ts';
import { getProject } from '../../workspace/config.ts';
import { parkedMaxSetting } from '../../devices/sim-pool.ts';
import type { RemoteDeviceBackend } from '../../engine/device-remote.ts';
import type { AutomaticPlacement, SettingsObject } from '@stim-cli/core/state';
import {
  androidLayoutSetting,
  androidLayoutSettingError,
  resolveAndroidLayout,
  type AndroidLayout,
  androidAvdConfigSettingError,
  androidDataPartitionSizeGbSettingError,
  cacheProviderSettingError,
  remoteAndroidSetting,
  parseAndroidRemote,
  resolveCacheProviderConfig,
  SETTING_SHAPE_REMEDY,
  settingValueAt,
  settingFile,
  settingOriginScope,
  settingShapeErrors,
  settingsLayers,
  inertSettingWarning,
  unknownSettingKeys,
} from '../../workspace/settings.ts';
import { isPhysicalDeviceRequest } from '../native-runtime.ts';
import type { AndroidRuntimeKind } from './launch.ts';
import type { AndroidProject } from '../../integrations/android-project.ts';
import {
  deviceProfileRefusal,
  foldableImageRefusal,
  isReleaseVariant,
  remoteAvdFlagRefusal,
  resolveDeviceProfile,
  resolveSystemImage,
  resolveVariant,
  systemImageRefusal,
} from './support.ts';

interface SettingsContext {
  readonly projectPath: string;
  readonly gitCommonDir: string | null;
  readonly repoRoot: string | null;
}

export interface AndroidBuildPlanInputs {
  readonly settings: SettingsObject;
  readonly settingsContext: SettingsContext;
  readonly env?: NodeJS.ProcessEnv;
  readonly easProfile?: string;
  readonly variant: string | null;
  readonly buildCache: boolean;
}

export interface AndroidPlanInputs extends AndroidBuildPlanInputs {
  readonly slot: string;
  /** Set when the run installs a recorded build: refuses before any device work if there is none. */
  readonly recordedBuild?: RecordedBuildRequest;
  readonly expectedDevice?: string;
  readonly signal?: AbortSignal;
  readonly systemImage: string | null;
  readonly deviceProfile?: string | null;
  readonly device: string | boolean | null;
  readonly wait: string | boolean | undefined;
  readonly waitConflict: boolean;
  readonly remote: string | null;
  readonly buildMachine?: string;
}

type AndroidTargetPlan =
  | {
      readonly kind: 'hosted';
      readonly machine: string;
      readonly placement?: AutomaticPlacement;
      readonly systemImage: string | null;
      readonly deviceProfile: string | null;
    }
  | { readonly kind: 'emulator'; readonly systemImage: string | null; readonly deviceProfile: string | null }
  | {
      readonly kind: 'remote';
      readonly backend: RemoteDeviceBackend;
      readonly systemImage: string | null;
      readonly deviceProfile: string | null;
    }
  | {
      readonly kind: 'physical';
      readonly serial: string | null;
      readonly lease: { readonly waitSeconds: number; readonly noWait: boolean };
    };

export interface AndroidBuildPlan {
  readonly build: {
    readonly variant: string | null;
    readonly release: boolean;
    readonly profile: string | undefined;
    readonly cas: ReturnType<typeof resolveAndroidCas>;
    readonly cache: Readonly<ReturnType<typeof artifactCachePolicy>>;
    readonly compilerCache: Optimizations['android']['compilerCache'];
    readonly gradleBuildCache: boolean;
    readonly pch: Optimizations['android']['pch'];
    readonly targetAbiOnly: boolean;
  };
  readonly metroWarmup: boolean;
  readonly cacheProviderConfig: CacheProviderConfig | null;
}

export interface AndroidRunPlan extends AndroidBuildPlan {
  readonly apksim?: boolean;
  readonly target: AndroidTargetPlan;
  /** An explicit `--wait` in milliseconds, 0 for `--no-wait`; absent, the queue's liveness ceiling applies. */
  readonly deviceSlotWaitMs: number | undefined;
  readonly isExpo: boolean;
}

type PlanResult<Plan> =
  | { readonly ok: true; readonly plan: Plan }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly remedy: string;
      readonly lines: string[];
    };

export type AndroidPlanResult = PlanResult<AndroidRunPlan>;

export interface AndroidBuildPlanDependencies {
  runtimeKind: (build: { release: boolean }) => AndroidRuntimeKind;
  warn: (label: 'setting' | 'cache', message: string) => void;
  resolveCompilerCache?: typeof androidCompilerCache;
  resolveCacheProvider?: typeof resolveCacheProviderConfig;
  variantProblem: (
    variant: string | null,
  ) => ReturnType<typeof productFlavorRefusal> | Promise<ReturnType<typeof productFlavorRefusal>>;
  detectExpo?: () => boolean;
}

export interface AndroidPlanDependencies extends Omit<AndroidBuildPlanDependencies, 'variantProblem'> {
  validateAvdConfig?: typeof androidAvdConfigSettingError;
  readFlavors?: typeof readProductFlavors;
  variantProblem?: AndroidBuildPlanDependencies['variantProblem'];
  listSystemImages?: typeof listInstalledSystemImages;
  listDeviceProfiles?: (options?: { signal?: AbortSignal }) => string[] | Promise<string[]>;
  parkedLimit?: typeof parkedMaxSetting;
  supportsFold?: (pkg: string) => boolean;
  ownedAvd?: typeof slotOwnedAvd;
  preflight?: AndroidProject['preflight'];
  buildMachines?: (selected: string) => readonly unknown[] | Promise<readonly unknown[]>;
}

interface SlotAvd {
  avdName: string;
  systemImage: string;
  deviceProfile: string | null;
}

function slotOwnedAvd(projectPath: string, slot: string): SlotAvd | null {
  const android = deviceSlotPlatforms(getProject(projectPath), slot)?.android;
  if (!android?.owned || !android.avdName || android.setupIncomplete) return null;
  const systemImage = ownedAvdSystemImage(android.avdName);
  return systemImage
    ? { avdName: android.avdName, systemImage, deviceProfile: ownedAvdDeviceProfile(android.avdName) }
    : null;
}

function localBuildPreflight(
  preflight: AndroidProject['preflight'],
  target: AndroidTargetPlan,
  { release, targetAbiOnly, variant }: AndroidBuildPlan['build'],
): ReturnType<NonNullable<AndroidProject['preflight']>> {
  if (target.kind !== 'emulator' && target.kind !== 'remote') return null;
  const abi = targetAbiOnly && !release ? (androidSystemImageAbi(target.systemImage) ?? hostSystemImageArch()) : null;
  return preflight?.({ abi, variant }) ?? null;
}

function fail(
  code: string,
  message: string,
  remedy: string,
  { lines = [] }: { lines?: string[] } = {},
): Extract<AndroidPlanResult, { ok: false }> {
  return { ok: false, code, message, remedy, lines };
}

function androidLayoutError(
  settings: SettingsObject,
  root: string,
  bound: string,
  isExpo: () => boolean,
): string | null {
  const error = androidLayoutSettingError(settings, root, bound);
  if (error || !androidLayoutSetting(settings, root, bound).custom || !isExpo()) return error;
  return 'android.gradleRoot and android.module apply to bare React Native apps only: expo prebuild generates and builds android/. Remove them for this Expo app.';
}

function androidCompilerCache({
  root,
  optimizations,
  env,
  settingsContext,
  layout,
}: {
  root: string;
  optimizations: Optimizations;
  env?: NodeJS.ProcessEnv;
  settingsContext: SettingsContext;
  layout: AndroidLayout;
}): { cas: ReturnType<typeof resolveAndroidCas>; optimizations: Optimizations; warning: string | null } {
  const { cas, optimizations: resolved } = resolveAndroidCompilerCache({
    optimizations,
    env,
    use: (manifest) => resolveAndroidCas(root, { ...env, STIM_ANDROID_CAS_TOOLCHAIN: manifest }, layout),
  });
  const fallback = resolved.android.compilerCacheFallback;
  if (!fallback) return { cas, optimizations: resolved, warning: null };
  const message = compilerCacheFallbackMessage({
    fallback,
    compilerCache: resolved.android.compilerCache === 'none' ? 'none' : 'ccache',
    file: settingFile(settingsContext, fallback.key),
  });
  return { cas, optimizations: resolved, warning: `Warning: ${message}` };
}

export async function resolveAndroidBuildPlan(
  {
    settings,
    settingsContext,
    env,
    easProfile,
    variant: variantFlag,
    buildCache: requestedBuildCache,
  }: AndroidBuildPlanInputs,
  {
    warn,
    runtimeKind,
    resolveCompilerCache = androidCompilerCache,
    resolveCacheProvider = resolveCacheProviderConfig,
    variantProblem,
    detectExpo = () => detectIsExpo(settingsContext.projectPath),
  }: AndroidBuildPlanDependencies,
): Promise<PlanResult<AndroidBuildPlan>> {
  const root = settingsContext.projectPath;
  const [shapeError, ...moreShapeErrors] = settingShapeErrors(settings);
  if (shapeError) return fail('STIM_BAD_ARG', shapeError, SETTING_SHAPE_REMEDY, { lines: moreShapeErrors });
  const bound = settingsContext.repoRoot ?? root;
  const layoutError = androidLayoutError(settings, root, bound, detectExpo);
  if (layoutError) return fail('STIM_BAD_ARG', layoutError, SETTING_SHAPE_REMEDY);
  const layout = resolveAndroidLayout(settings, root, bound);
  for (const key of unknownSettingKeys(settings)) {
    warn('setting', inertSettingWarning(key));
  }
  let optimizations: Optimizations;
  try {
    optimizations = resolveOptimizations(settings, env);
  } catch (error) {
    return fail('STIM_BAD_ARG', `Could not configure Android build: ${(error as Error).message}`, SETTING_SHAPE_REMEDY);
  }
  const compilerCache = resolveCompilerCache({ root, optimizations, settingsContext, layout, env });
  const cas = compilerCache.cas;
  optimizations = compilerCache.optimizations;
  if (compilerCache.warning) warn('cache', compilerCache.warning);
  const buildProfile = optimizationBuildProfile('android', optimizations);
  const cacheProviderConfig = resolveCacheProvider(settingsContext);
  const cacheProviderError = cacheProviderSettingError(settings);
  if (cacheProviderError) warn('cache', `${cacheProviderError} Using the local cache.`);
  const variant = easProfile !== undefined ? 'debug' : resolveVariant(variantFlag, settings);
  const flavorRefusal = await variantProblem(variant);
  if (flavorRefusal) return fail(flavorRefusal.code, flavorRefusal.reason, flavorRefusal.remedy);
  const release = isReleaseVariant(variant);
  const cachePolicy = artifactCachePolicy(
    optimizations,
    requestedBuildCache,
    runtimeKind({ release }) === 'embedded-js',
  );
  return {
    ok: true,
    plan: {
      build: {
        variant,
        release,
        profile: buildProfile,
        cas,
        cache: cachePolicy,
        compilerCache: optimizations.android.compilerCache,
        gradleBuildCache: optimizations.android.gradleBuildCache,
        pch: optimizations.android.pch,
        targetAbiOnly: optimizations.android.targetAbiOnly,
      },
      metroWarmup: optimizations.metroWarmup,
      cacheProviderConfig,
    },
  };
}

export function androidRunBuildPlacement(
  settings: SettingsObject,
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
): ReturnType<typeof resolveBuildPlacement> {
  const placement = resolveBuildPlacement(flag);
  if (settingValueAt(settings, 'android.runtime') !== 'apksim') return placement;
  const { selected } = placement;
  if (selected === 'auto' || selected === 'local') return { ...placement, selected: 'local' };
  const source =
    flag !== undefined ? '--remote-build' : env.STIM_REMOTE_BUILD?.trim() ? 'STIM_REMOTE_BUILD' : 'remote.build';
  return {
    selected,
    failure: {
      code: 'STIM_BAD_ARG',
      message: `APKSim builds locally, but ${source} selects ${selected}.`,
      remedy: 'Run with --remote-build local or set android.runtime to emulator.',
    },
  };
}

export async function resolveAndroidRunPlan(
  {
    settings,
    settingsContext,
    env,
    slot,
    signal,
    easProfile,
    recordedBuild,
    expectedDevice,
    variant: variantFlag,
    systemImage: systemImageFlag,
    deviceProfile: deviceProfileFlag,
    device: deviceFlag,
    wait: waitFlag,
    waitConflict,
    remote: commandRemoteBackend,
    buildCache: requestedBuildCache,
    buildMachine,
  }: AndroidPlanInputs,
  {
    warn,
    runtimeKind,
    resolveCompilerCache = androidCompilerCache,
    resolveCacheProvider = resolveCacheProviderConfig,
    validateAvdConfig = androidAvdConfigSettingError,
    readFlavors = readProductFlavors,
    variantProblem = (variant) =>
      productFlavorRefusal({
        flavors: readFlavors(
          resolveAndroidLayout(
            settings,
            settingsContext.projectPath,
            settingsContext.repoRoot ?? settingsContext.projectPath,
          ),
        ),
        variant,
      }),
    detectExpo = () => detectIsExpo(settingsContext.projectPath),
    listSystemImages = listInstalledSystemImages,
    listDeviceProfiles = listAvdDeviceProfilesAsync,
    parkedLimit = parkedMaxSetting,
    supportsFold = systemImageSupportsFold,
    ownedAvd = slotOwnedAvd,
    preflight,
    buildMachines = async (selected) =>
      (await import('../../offload/client.ts')).buildPlacementCandidates(selected).machines,
  }: AndroidPlanDependencies,
): Promise<AndroidPlanResult> {
  const root = settingsContext.projectPath;
  const [shapeError, ...moreShapeErrors] = [parkedLimit('android').error, ...settingShapeErrors(settings)].filter(
    (error): error is string => Boolean(error),
  );
  if (shapeError) {
    return fail('STIM_BAD_ARG', shapeError, SETTING_SHAPE_REMEDY, { lines: moreShapeErrors });
  }
  const plannedBuild = await resolveAndroidBuildPlan(
    { settings, settingsContext, env, easProfile, variant: variantFlag, buildCache: requestedBuildCache },
    { warn, runtimeKind, resolveCompilerCache, resolveCacheProvider, variantProblem, detectExpo },
  );
  if (!plannedBuild.ok) return plannedBuild;
  const recordedRefusal = lookupRecordedBuild(recordedBuild, root, {
    platform: 'android',
    configuration: plannedBuild.plan.build.variant,
  }).refusal;
  if (recordedRefusal) return fail(recordedRefusal.code, recordedRefusal.message, recordedRefusal.remedy);
  const dataPartitionSizeError = androidDataPartitionSizeGbSettingError(settings);
  if (dataPartitionSizeError) {
    return fail(
      'STIM_BAD_ARG',
      dataPartitionSizeError,
      'Set android.dataPartitionSizeGb to a whole number of GiB from 6 through 16384.',
    );
  }
  const avdConfigError = validateAvdConfig(settings, root);
  if (avdConfigError) {
    return fail(
      'STIM_BAD_ARG',
      avdConfigError,
      'Use only documented android.avdConfig keys, or an android.avdConfigFile fragment contained by the app directory.',
    );
  }
  const { systemImage, deviceProfile } = expectedDevice
    ? { systemImage: null, deviceProfile: null }
    : {
        systemImage: resolveSystemImage(systemImageFlag, settings),
        deviceProfile: resolveDeviceProfile(deviceProfileFlag, settings),
      };
  const isExpo = detectExpo();
  const physical = isPhysicalDeviceRequest(deviceFlag);
  if (physical && deviceFlag === '') {
    return fail(
      'STIM_BAD_ARG',
      '--device was given an empty serial.',
      'Pass `--device` on its own to take the first connected device this workspace can lease, or ' +
        '`--device <serial>` to name one.',
    );
  }
  if (physical && commandRemoteBackend !== null && parseAndroidRemote(commandRemoteBackend)) {
    return fail(
      'STIM_BAD_ARG',
      `--device installs on a device connected to this machine, and --remote ${commandRemoteBackend} chooses where an emulator runs.`,
      'Pass only one of --device and --remote, or --remote local with --device.',
    );
  }
  const noWait = waitFlag === false;
  if (waitConflict) {
    return fail(
      'STIM_BAD_ARG',
      '--wait and --no-wait ask for opposite things.',
      'Pass only one of `--wait <seconds>` and `--no-wait`.',
    );
  }
  const waitParsed = parseDeviceWait(noWait ? undefined : waitFlag);
  if ('error' in waitParsed) {
    return fail(
      'STIM_BAD_ARG',
      waitParsed.error,
      'Pass a whole number of seconds, e.g. --wait 90. `--wait 0` refuses a busy lease or device slot at once.',
    );
  }
  const waitSeconds = waitParsed.seconds;

  let remoteTarget =
    commandRemoteBackend !== null
      ? parseAndroidRemote(commandRemoteBackend)
      : physical
        ? null
        : remoteAndroidSetting(settings);
  const apksim = settingValueAt(settings, 'android.runtime') === 'apksim';
  if (
    expectedDevice?.startsWith('apksim:') &&
    (!apksim || expectedDevice !== 'apksim:' + getProject(root)?.apksim?.name)
  )
    return fail(
      'STIM_DEVICE_LOST',
      'The recorded APKSim device or Android runtime changed.',
      'Run `stim android` again.',
    );
  if (apksim) {
    if (remoteTarget?.kind === 'machine' && remoteTarget.placement === 'auto') remoteTarget = null;
    if (remoteTarget) {
      const source = commandRemoteBackend !== null ? '--remote' : 'android.remote';
      const selected =
        remoteTarget.kind === 'backend' ? remoteTarget.backend : (remoteTarget.placement ?? remoteTarget.machine);
      return fail(
        'STIM_BAD_ARG',
        `APKSim runs locally, but ${source} selects ${selected}.`,
        'Run with --remote local or set android.runtime to emulator.',
      );
    }
    if (
      physical ||
      (expectedDevice && !expectedDevice.startsWith('apksim:')) ||
      systemImageFlag ||
      deviceProfileFlag ||
      slot !== 'default' ||
      easProfile ||
      (buildMachine && !['auto', 'local'].includes(buildMachine))
    )
      return fail(
        'STIM_BAD_ARG',
        'Experimental APKSim only supports a local build and the default local slot without device or AVD selectors.',
        apkSimRemedy,
      );
    const reason = apkSimPreflight();
    if (reason) return fail('STIM_BAD_ARG', reason, apkSimRemedy);
  }
  const machine = remoteTarget?.kind === 'machine' ? remoteTarget.machine : null;
  const remoteBackend = !physical && remoteTarget?.kind === 'backend' ? remoteTarget.backend : null;
  if (!apksim && !machine && !expectedDevice) {
    const refusal = await androidDeviceSelectorRefusal(
      {
        settingsContext,
        signal,
        slot,
        systemImageFlag,
        deviceProfileFlag,
        systemImage,
        deviceProfile,
        physical,
        remoteBackend,
        installImages: androidImageInstallPolicy(settings),
      },
      { listSystemImages, listDeviceProfiles, supportsFold, ownedAvd },
    );
    if (refusal) return refusal;
  }
  const target: AndroidTargetPlan = physical
    ? { kind: 'physical', serial: typeof deviceFlag === 'string' ? deviceFlag : null, lease: { waitSeconds, noWait } }
    : machine
      ? {
          kind: 'hosted',
          machine,
          ...(remoteTarget?.kind === 'machine' && remoteTarget.placement ? { placement: remoteTarget.placement } : {}),
          systemImage,
          deviceProfile,
        }
      : remoteBackend
        ? { kind: 'remote', backend: remoteBackend, systemImage, deviceProfile }
        : { kind: 'emulator', systemImage, deviceProfile };
  const preflightRefusal =
    preflight && easProfile === undefined && (await buildMachines(buildMachine ?? 'local')).length === 0
      ? localBuildPreflight(preflight, target, plannedBuild.plan.build)
      : null;
  if (preflightRefusal) return fail(preflightRefusal.code, preflightRefusal.reason, preflightRefusal.remedy);
  return {
    ok: true,
    plan: {
      ...plannedBuild.plan,
      ...(apksim ? { apksim } : {}),
      target,
      deviceSlotWaitMs: noWait ? 0 : waitFlag === undefined && !physical ? undefined : waitSeconds * 1000,
      isExpo,
    },
  };
}

export async function androidDeviceSelectorRefusal(
  {
    signal,
    settingsContext,
    slot,
    systemImageFlag,
    deviceProfileFlag,
    systemImage,
    deviceProfile,
    physical,
    remoteBackend,
    installImages,
  }: {
    settingsContext: SettingsContext;
    signal?: AbortSignal;
    slot: string;
    systemImageFlag: string | null;
    deviceProfileFlag?: string | null;
    systemImage: string | null;
    deviceProfile: string | null;
    physical: boolean;
    remoteBackend: RemoteDeviceBackend | null;
    installImages: AndroidImageInstallPolicy;
  },
  {
    listSystemImages = listInstalledSystemImages,
    listDeviceProfiles = listAvdDeviceProfilesAsync,
    supportsFold = systemImageSupportsFold,
    ownedAvd = slotOwnedAvd,
  }: Pick<AndroidPlanDependencies, 'listSystemImages' | 'listDeviceProfiles' | 'supportsFold' | 'ownedAvd'> = {},
): Promise<Extract<AndroidPlanResult, { ok: false }> | null> {
  const root = settingsContext.projectPath;
  const settingsLayersForOrigin = settingsLayers(settingsContext);
  const imageRefusal = systemImageRefusal({
    slot,
    flag: systemImageFlag,
    resolved: systemImage,
    origin: settingOriginScope(settingsLayersForOrigin, 'android.systemImage'),
    physical,
    remoteBackend,
    listImages: listSystemImages,
    installImages,
  });
  if (imageRefusal) return fail(imageRefusal.code, imageRefusal.message, imageRefusal.remedy);
  const profileRefusal = await deviceProfileRefusal({
    flag: deviceProfileFlag,
    resolved: deviceProfile,
    origin: settingOriginScope(settingsLayersForOrigin, 'android.deviceProfile'),
    physical,
    remoteBackend,
    listProfiles: listDeviceProfiles,
    signal,
  });
  if (profileRefusal) return fail(profileRefusal.code, profileRefusal.message, profileRefusal.remedy);
  const avdFlagRefusal = remoteAvdFlagRefusal({
    systemImageFlag,
    deviceProfileFlag,
    remoteBackend,
  });
  if (avdFlagRefusal) return fail(avdFlagRefusal.code, avdFlagRefusal.message, avdFlagRefusal.remedy);
  if (!physical && !remoteBackend) {
    const flagImage = typeof systemImageFlag === 'string' && systemImageFlag.trim() ? systemImageFlag.trim() : null;
    const existing = ownedAvd(root, slot);
    const profile = deviceProfile ?? existing?.deviceProfile ?? DEFAULT_AVD_DEVICE_PROFILE;
    const image = () =>
      flagImage ?? existing?.systemImage ?? systemImage ?? pickDefaultSystemImage(listSystemImages())?.pkg ?? null;
    const wanted = profileNeedsFoldFeature(profile) ? image() : null;
    const checked = wanted !== null && listSystemImages().some((each) => each.pkg === wanted) ? wanted : null;
    const foldRefusal =
      checked !== null &&
      foldableImageRefusal({
        profile,
        image: checked,
        avdName:
          existing && existing.systemImage === checked && existing.deviceProfile === profile ? existing.avdName : null,
        images: listSystemImages,
        supportsFold,
      });
    if (foldRefusal) return fail(foldRefusal.code, foldRefusal.message, foldRefusal.remedy);
  }
  return null;
}
