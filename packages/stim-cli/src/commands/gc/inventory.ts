import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isJsonObject, readCreatedDevices, type Config } from '@stim-cli/core/state';
import { getExecutor } from '../../exec.ts';
import { isStimOwnedAvd, isStimOwnedSim } from '../../devices/device-ownership.ts';
import { projectDeviceSlots } from '../../devices/device-slots.ts';
import { parseSimctlList, type IosSimRecord } from '../../devices/ios.ts';
import {
  androidHome,
  androidToolPath,
  avdIniPaths,
  avdStorageRoots,
  listInstalledSystemImages,
  parseAvdDeviceProfile,
  parseAvdSystemImage,
} from '../../devices/android.ts';
import { readParked } from '../../devices/sim-pool.ts';
import { DEVICE_LIST_TIMEOUT_MS } from './devices.ts';
import { measuredDirectorySizeAsync } from '../../fs-util.ts';
import { describeError } from './eas-sessions.ts';
import type { StimContext } from '@stim-cli/core';
import { runOperationFile } from '../../engine/operation-exec.ts';
import { WorkspaceProcessCleanupError } from '../../engine/workspace-process-lock.ts';

/**
 * Who a simulator or AVD belongs to: a workspace of this Stim home, this home's parked pool, this home
 * with no workspace left, a `stim-*` device this home has no record of creating, or the user.
 */
type InventoryOwner = 'workspace' | 'parked' | 'orphaned' | 'otherStimHome' | 'user';

interface InventoryDevice {
  kind: 'ios' | 'android';
  id: string;
  name: string;
  model: string | null;
  runtime: string | null;
  state: string | null;
  lastUsedAt: string | null;
  bytes: number | null;
  directory: string | null;
  owner: InventoryOwner;
  project: string | null;
  slot: string | null;
}

interface InventoryRuntime {
  identifier: string;
  runtimeIdentifier: string | null;
  version: string | null;
  build: string | null;
  bytes: number | null;
  lastUsedAt: string | null;
  deviceCount: number;
  command: string | null;
}

interface InventorySystemImage {
  package: string;
  directory: string;
  avdCount: number;
  stimInstalled: boolean;
  command: string;
}

export interface GcInventory {
  devices: InventoryDevice[];
  runtimes: InventoryRuntime[];
  systemImages: InventorySystemImage[];
  notices: string[];
}

interface AvdRecord {
  name: string;
  directory: string | null;
  systemImage: string | null;
  deviceProfile: string | null;
  lastUsedAt: string | null;
  bytes: number | null;
}

export interface SimRuntimeRecord {
  identifier: string;
  runtimeIdentifier: string | null;
  version: string | null;
  build: string | null;
  sizeBytes: number | null;
  deletable: boolean;
  lastUsedAt: string | null;
  /** Paths of the runtime disk image or bundle on disk, used to infer age when `lastUsedAt` is absent. */
  imagePaths?: string[];
  /** A runtime `simctl list runtimes` shows that is not a registered image, so `simctl runtime delete` cannot name it. */
  unregistered?: true;
}

const IOS_SIMULATOR_PLATFORM = 'com.apple.platform.iphonesimulator';

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function parseSimRuntimeList(jsonOutput: string): SimRuntimeRecord[] {
  const parsed: unknown = JSON.parse(jsonOutput);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected simctl runtime list to return a JSON object.');
  }
  const runtimes: SimRuntimeRecord[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!isJsonObject(value)) continue;
    const entry = value;
    if (entry.platformIdentifier !== IOS_SIMULATOR_PLATFORM) continue;
    const imagePaths = [
      text(entry.parentImagePath),
      text(entry.path),
      text(entry.runtimeBundlePath),
      text(entry.mountPath),
    ].filter((path): path is string => path !== null);
    runtimes.push({
      identifier: text(entry.identifier) ?? key,
      runtimeIdentifier: text(entry.runtimeIdentifier),
      version: text(entry.version),
      build: text(entry.build),
      sizeBytes: typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : null,
      deletable: entry.deletable === true,
      lastUsedAt: text(entry.lastUsedAt),
      ...(imagePaths.length ? { imagePaths } : {}),
    });
  }
  return runtimes;
}

const RUNTIME_ASSETS = '/System/Library/AssetsV2/com_apple_MobileAsset_iOSSimulatorRuntime';

/** A simulator runtime macOS downloaded: its MobileAsset folder, with the disk its files use, or null when unreadable. */
export interface RuntimeAsset {
  dir: string;
  build: string;
  version: string | null;
  bytes: number | null;
}

const plistString = (plist: string, key: string): string | null =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(plist)?.[1] ?? null;

function assetDataBytes(data: string): number | null {
  try {
    return readdirSync(data, { recursive: true, encoding: 'utf8' }).reduce((total, file) => {
      const stat = statSync(join(data, file));
      return total + (stat.isFile() ? stat.blocks * 512 : 0);
    }, 0);
  } catch {
    return null;
  }
}

/** Every simulator runtime asset under `root` whose Info.plist names a build. */
export function runtimeAssets(root: string = RUNTIME_ASSETS): RuntimeAsset[] {
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => name.endsWith('.asset'));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const dir = join(root, name);
    let plist: string;
    try {
      plist = readFileSync(join(dir, 'Info.plist'), 'utf8');
    } catch {
      return [];
    }
    const build = plistString(plist, 'Build');
    if (!build) return [];
    return [
      { dir, build, version: plistString(plist, 'SimulatorVersion'), bytes: assetDataBytes(join(dir, 'AssetData')) },
    ];
  });
}

/** The iOS runtimes `simctl list runtimes` shows that are not among the registered `images`, sized from their MobileAsset. */
export function unlistedRuntimes(jsonOutput: string, images: readonly SimRuntimeRecord[]): SimRuntimeRecord[] {
  const known = new Set(images.map((image) => image.runtimeIdentifier));
  const parsed = JSON.parse(jsonOutput) as { runtimes?: unknown };
  if (!Array.isArray(parsed.runtimes)) throw new Error('Expected simctl list runtimes to return a runtimes array.');
  const assets = runtimeAssets();
  return parsed.runtimes.flatMap((value: unknown) => {
    if (value === null || typeof value !== 'object') return [];
    const entry = value as Record<string, unknown>;
    const identifier = text(entry.identifier);
    if (!identifier || !/\.iOS-/.test(identifier) || known.has(identifier)) return [];
    const build = text(entry.buildversion);
    return [
      {
        identifier,
        runtimeIdentifier: identifier,
        version: text(entry.version),
        build,
        sizeBytes: assets.find((asset) => asset.build === build)?.bytes ?? null,
        deletable: false,
        lastUsedAt: null,
        unregistered: true,
      },
    ];
  });
}

function modelName(deviceTypeIdentifier: string): string {
  return deviceTypeIdentifier.replace(/^com\.apple\.CoreSimulator\.SimDeviceType\./, '').replaceAll('-', ' ');
}

function sdkmanagerCommand(pkg: string, env: NodeJS.ProcessEnv): string {
  const tool = androidToolPath('sdkmanager', process.platform, env);
  return `${tool === 'sdkmanager' ? tool : JSON.stringify(tool)} --uninstall ${JSON.stringify(pkg)}`;
}

function buildInventory({
  sims,
  avds,
  runtimes,
  systemImages,
  config,
  deadProjects = [],
  env,
}: {
  sims: readonly IosSimRecord[];
  avds: readonly AvdRecord[];
  runtimes: readonly SimRuntimeRecord[];
  systemImages: readonly { pkg: string; directory: string; stimInstalled: boolean }[];
  config: Config | null;
  deadProjects?: readonly string[];
  env: NodeJS.ProcessEnv;
}): Omit<GcInventory, 'notices'> {
  const dead = new Set(deadProjects);
  const assigned = new Map<string, { project: string; slot: string }>();
  for (const [project, record] of Object.entries(config?.projects ?? {})) {
    if (dead.has(project)) continue;
    let slots: ReturnType<typeof projectDeviceSlots>;
    try {
      slots = projectDeviceSlots(record);
    } catch {
      continue;
    }
    for (const { slot, platforms } of slots) {
      if (platforms.ios?.deviceUdid) assigned.set(`ios:${platforms.ios.deviceUdid}`, { project, slot });
      if (platforms.android?.avdName) assigned.set(`android:${platforms.android.avdName}`, { project, slot });
    }
  }
  const parked = new Set([
    ...readParked('ios', { config }).map((sim) => `ios:${sim.udid}`),
    ...readParked('android', { config }).map((avd) => `android:${avd.name}`),
  ]);
  const owner = (
    key: string,
    name: string,
    created: () => boolean,
  ): Pick<InventoryDevice, 'owner' | 'project' | 'slot'> => {
    const workspace = assigned.get(key);
    if (workspace && created())
      return {
        owner: 'workspace',
        project: workspace.project,
        slot: workspace.slot,
      };
    if (parked.has(key)) return { owner: 'parked', project: null, slot: null };
    if (!name.startsWith('stim-')) return { owner: 'user', project: null, slot: null };
    return {
      owner: created() ? 'orphaned' : 'otherStimHome',
      project: null,
      slot: null,
    };
  };

  const devices: InventoryDevice[] = [
    ...sims.map((sim) => ({
      kind: 'ios' as const,
      id: sim.udid,
      name: sim.name,
      model: modelName(sim.deviceTypeIdentifier),
      runtime: sim.runtime,
      state: sim.state,
      lastUsedAt: sim.lastUsedAt ?? null,
      bytes: sim.dataPathSize ?? null,
      directory: sim.dataPath ? sim.dataPath.replace(/\/data\/?$/, '') : null,
      ...owner(`ios:${sim.udid}`, sim.name, () => isStimOwnedSim({ udid: sim.udid, name: sim.name })),
    })),
    ...avds.map((avd) => ({
      kind: 'android' as const,
      id: avd.name,
      name: avd.name,
      model: avd.deviceProfile,
      runtime: avd.systemImage,
      state: null,
      lastUsedAt: avd.lastUsedAt,
      bytes: avd.bytes,
      directory: avd.directory,
      ...owner(`android:${avd.name}`, avd.name, () => isStimOwnedAvd(avd.name)),
    })),
  ];

  const simsByRuntime = new Map<string, number>();
  for (const sim of sims) simsByRuntime.set(sim.runtime, (simsByRuntime.get(sim.runtime) ?? 0) + 1);
  const avdsByImage = new Map<string, number>();
  for (const avd of avds) {
    if (avd.systemImage) avdsByImage.set(avd.systemImage, (avdsByImage.get(avd.systemImage) ?? 0) + 1);
  }
  return {
    devices,
    runtimes: runtimes.map((runtime) => ({
      identifier: runtime.identifier,
      runtimeIdentifier: runtime.runtimeIdentifier,
      version: runtime.version,
      build: runtime.build,
      bytes: runtime.sizeBytes,
      lastUsedAt: runtime.lastUsedAt,
      deviceCount: runtime.runtimeIdentifier ? (simsByRuntime.get(runtime.runtimeIdentifier) ?? 0) : 0,
      command: runtime.deletable ? `xcrun simctl runtime delete ${runtime.identifier}` : null,
    })),
    systemImages: systemImages.map((image) => ({
      package: image.pkg,
      directory: image.directory,
      avdCount: avdsByImage.get(image.pkg) ?? 0,
      stimInstalled: image.stimInstalled,
      command: sdkmanagerCommand(image.pkg, env),
    })),
  };
}

function modifiedAt(path: string): string | null {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return null;
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function unreadableNotice(what: string, error: unknown, env: NodeJS.ProcessEnv): string {
  const notice = `${what} not listed: ${describeError(error)}`;
  if (process.platform !== 'darwin' || (error as NodeJS.ErrnoException).code !== 'EPERM') return notice;
  const app = env.STIM_DESKTOP_APP ? 'Stim Desktop' : 'the app that runs stim';
  return `${notice}. macOS privacy protection blocked the read; allow ${app} under System Settings > Privacy & Security > Files and Folders (Removable Volumes for an external disk) or Full Disk Access`;
}

export function listAvdRecords(notices: string[], env: NodeJS.ProcessEnv): AvdRecord[] {
  const records = new Map<string, AvdRecord>();
  for (const root of avdStorageRoots(env)) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch (error) {
      if (!isMissing(error)) notices.push(unreadableNotice(`AVDs in ${root}`, error, env));
      continue;
    }
    for (const entry of names) {
      if (!entry.endsWith('.ini')) continue;
      const name = entry.slice(0, -4);
      if (records.has(name)) continue;
      let ini: string;
      try {
        ini = readFileSync(join(root, entry), 'utf8');
      } catch (error) {
        if (!isMissing(error)) notices.push(unreadableNotice(`AVD ${name}`, error, env));
        continue;
      }
      let directory: string | null = null;
      let config = '';
      let unreadable: unknown = null;
      for (const candidate of avdIniPaths(root, ini)) {
        try {
          config = readFileSync(join(candidate, 'config.ini'), 'utf8');
          directory = candidate;
          break;
        } catch (error) {
          if (!isMissing(error)) unreadable ??= error;
        }
      }
      if (!directory && unreadable) notices.push(unreadableNotice(`details of AVD ${name}`, unreadable, env));
      records.set(name, {
        name,
        directory,
        systemImage: parseAvdSystemImage(config),
        deviceProfile: parseAvdDeviceProfile(config),
        // The Android Emulator rewrites hardware-qemu.ini each time it boots the AVD.
        lastUsedAt: directory ? modifiedAt(join(directory, 'hardware-qemu.ini')) : null,
        bytes: null,
      });
    }
  }
  return [...records.values()];
}

function simctl(args: string[], env: Record<string, string>, operation?: StimContext): Promise<string> {
  return runOperationFile(operation, getExecutor(), 'xcrun', ['simctl', ...args], {
    timeoutMs: DEVICE_LIST_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env,
    cwd: operation?.cwd,
  });
}

/** Fast Android-only inventory for system image sweeps without invoking `simctl` or sizing AVD directories. */
export function collectAndroidInventory(config: Config | null, env: NodeJS.ProcessEnv = process.env): GcInventory {
  const notices: string[] = [];
  const imagesRoot = join(androidHome(env), 'system-images');
  const installedByStim = readCreatedDevices().systemImages;
  const images = listInstalledSystemImages(
    (error) => notices.push(unreadableNotice('Android system images', error, env)),
    env,
    { includePartial: true },
  ).map((image) => {
    const directory = join(imagesRoot, `android-${image.api}`, image.tag, image.arch);
    let canonical = directory;
    try {
      canonical = realpathSync(directory);
    } catch {}
    return { pkg: image.pkg, directory, stimInstalled: installedByStim.has(canonical) };
  });
  const avds = listAvdRecords(notices, env);
  return {
    ...buildInventory({
      sims: [],
      avds,
      runtimes: [],
      systemImages: images,
      config,
      deadProjects: [],
      env,
    }),
    notices,
  };
}

export async function collectInventory(
  config: Config | null,
  deadProjects: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  operation?: StimContext,
): Promise<GcInventory> {
  operation?.signal.throwIfAborted();
  const childEnv = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const notices: string[] = [];
  let sims: IosSimRecord[] = [];
  let runtimes: SimRuntimeRecord[] = [];
  if (process.platform === 'darwin') {
    try {
      sims = parseSimctlList(await simctl(['list', 'devices', '--json'], childEnv, operation));
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      notices.push(`simulators not listed: ${describeError(error)}`);
    }
    try {
      runtimes = parseSimRuntimeList(await simctl(['runtime', 'list', '-j'], childEnv, operation));
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      notices.push(`simulator runtime images not listed: ${describeError(error)}`);
    }
    try {
      runtimes.push(...unlistedRuntimes(await simctl(['list', 'runtimes', '-j'], childEnv, operation), runtimes));
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      notices.push(`simulator runtimes not listed: ${describeError(error)}`);
    }
  }
  const imagesRoot = join(androidHome(env), 'system-images');
  const installedByStim = readCreatedDevices().systemImages;
  const images = listInstalledSystemImages(
    (error) => notices.push(unreadableNotice('Android system images', error, env)),
    env,
    { includePartial: true },
  ).map((image) => {
    const directory = join(imagesRoot, `android-${image.api}`, image.tag, image.arch);
    let canonical = directory;
    try {
      canonical = realpathSync(directory);
    } catch {}
    return { pkg: image.pkg, directory, stimInstalled: installedByStim.has(canonical) };
  });
  const avds = listAvdRecords(notices, env);
  for (const avd of avds) {
    operation?.signal.throwIfAborted();
    if (avd.directory)
      avd.bytes = await measuredDirectorySizeAsync(avd.directory, {
        timeoutMs: DEVICE_LIST_TIMEOUT_MS,
        signal: operation?.signal,
      });
  }
  return {
    ...buildInventory({
      sims,
      avds,
      runtimes,
      systemImages: images,
      config,
      deadProjects,
      env,
    }),
    notices,
  };
}
