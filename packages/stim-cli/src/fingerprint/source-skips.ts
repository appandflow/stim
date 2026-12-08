import type { Platform, Uncertain } from './key.ts';

// @ref LLP 0035#sourceskips-apply-to-the-config-rows -- only the ExpoConfig flags have a row to skip
// Bit values of @expo/fingerprint's `SourceSkips` enum (build/sourcer/SourceSkips.js, 0.22).
const FLAGS = {
  ExpoConfigVersions: 1,
  ExpoConfigRuntimeVersionIfString: 2,
  ExpoConfigNames: 4,
  ExpoConfigAndroidPackage: 8,
  ExpoConfigIosBundleIdentifier: 16,
  ExpoConfigSchemes: 32,
  ExpoConfigEASProject: 64,
  ExpoConfigAssets: 128,
  ExpoConfigAll: 256,
  PackageJsonAndroidAndIosScriptsIfNotContainRun: 512,
  PackageJsonScriptsAll: 1024,
  GitIgnore: 2048,
  ExpoConfigExtraSection: 4096,
  EasJson: 8192,
  Easignore: 16384,
  AutolinkingConfigPaths: 32768,
} as const;
const BITS = new Map<string, number>(Object.entries(FLAGS));

type Config = Record<string, unknown>;
const isRecord = (value: unknown): value is Config =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `fingerprint.config.js` `sourceSkips` as a bitmask, read like @expo/fingerprint's `normalizeSourceSkips`: a number,
 * or an array whose unknown names and non-string entries are ignored.
 */
function sourceSkips(value: unknown): number | Uncertain {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'number') return value;
  if (!Array.isArray(value))
    return { uncertain: 'fingerprint.config.js sourceSkips is neither a number nor an array of SourceSkips names' };
  return value.reduce<number>((mask, name) => mask | (typeof name === 'string' ? (BITS.get(name) ?? 0) : 0), 0);
}

/**
 * The skips an Expo config evaluation's `fingerprint.config.js` names, and its config without the sections they skip.
 * Any other evaluation's config is returned unchanged.
 */
export function appliedSourceSkips(
  output: Record<string, unknown>,
  expo: boolean,
): { skips: number; config: unknown } | Uncertain {
  if (!expo) return { skips: 0, config: output.config };
  const fingerprintConfig = output.fingerprintConfig;
  const skips = sourceSkips(isRecord(fingerprintConfig) ? fingerprintConfig.sourceSkips : undefined);
  return typeof skips === 'number' ? { skips, config: skipConfig(output.config, skips) } : skips;
}

/** The app config without the sections `skips` names, as @expo/fingerprint's `normalizeExpoConfig` drops them; null for ExpoConfigAll. */
export function skipConfig(config: unknown, skips: number): unknown {
  if (skips & FLAGS.ExpoConfigAll) return null;
  if (!isRecord(config) || (skips & ~FLAGS.ExpoConfigAll) === 0) return config;
  const copy = structuredClone(config);
  const drop = (section: string | null, ...keys: string[]) => {
    const owner = section === null ? copy : copy[section];
    if (!isRecord(owner)) return;
    for (const key of keys) delete owner[key];
    if (section !== null && Object.keys(owner).length === 0) delete copy[section];
  };
  if (skips & FLAGS.ExpoConfigRuntimeVersionIfString)
    for (const owner of [copy, copy.android, copy.ios, copy.web])
      if (isRecord(owner) && typeof owner.runtimeVersion === 'string') delete owner.runtimeVersion;
  if (skips & FLAGS.ExpoConfigNames) {
    copy.name = '';
    drop(null, 'description');
    drop('web', 'name', 'shortName', 'description');
  }
  if (skips & FLAGS.ExpoConfigAndroidPackage) drop('android', 'package');
  if (skips & FLAGS.ExpoConfigIosBundleIdentifier) drop('ios', 'bundleIdentifier');
  if (skips & FLAGS.ExpoConfigSchemes) {
    drop(null, 'scheme');
    copy.slug = '';
  }
  if (skips & FLAGS.ExpoConfigEASProject) {
    drop(null, 'owner');
    drop('extra', 'eas');
    drop('updates', 'url');
  }
  if (skips & FLAGS.ExpoConfigAssets) {
    drop(null, 'icon');
    drop('android', 'adaptiveIcon', 'icon');
    drop('ios', 'icon');
    drop('web', 'favicon', 'splash');
  }
  if (skips & FLAGS.ExpoConfigExtraSection) drop(null, 'extra');
  return copy;
}

/** Whether `skips` leaves the platform's resolved runtime version out: a string `runtimeVersion` under ExpoConfigRuntimeVersionIfString. */
export function skipsRuntimeVersion(config: unknown, platform: Platform, skips: number): boolean {
  if (skips & FLAGS.ExpoConfigAll) return true;
  if (!(skips & FLAGS.ExpoConfigRuntimeVersionIfString) || !isRecord(config)) return false;
  const own = isRecord(config[platform]) ? config[platform].runtimeVersion : undefined;
  return typeof (own ?? config.runtimeVersion) === 'string';
}
