import type { StimContext } from '@stim-cli/core';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import {
  machineCacheUsageFile,
  readMachineCacheUsage,
  type AgentDeviceUsage,
  type MachineCacheUsage,
  type SimRuntimeUsage,
  userHome,
} from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { isAbsentPathBounded, isOnMountedVolume, listMountedVolumes } from '../fs-util.ts';
import { refreshMeasure } from '../disk-usage.ts';
import { getConfigDir, loadConfig } from '../workspace/config.ts';
import { answered, READ_TIMEOUT_MS, Unanswered } from '../workspace/bounded-read.ts';
import { inPrivacyProtectedFolder } from '../workspace/git-summary.ts';
import { androidLayoutSetting, resolveProjectSettingsAsync } from '../workspace/settings.ts';
import { canonical, measureDu, writeUsageCache } from './report-only-usage.ts';
import { parseSimctlList } from './ios.ts';
import { envDir } from './activity.ts';
import { describeError } from '../commands/gc/eas-sessions.ts';
import { parseSimRuntimeList, unlistedRuntimes } from '../commands/gc/inventory.ts';
import { DEVICE_LIST_TIMEOUT_MS, deviceSweepIsScoped } from '../commands/gc/devices.ts';
import { runOperationFile } from '../engine/operation-exec.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';

const MAX_AGE_MS = 10 * 60_000;
const TOOL_TIMEOUT_MS = DEVICE_LIST_TIMEOUT_MS;
const SIZE_TIMEOUT_MS = 20_000;
const WORKSPACE_PATH = /<key>WorkspacePath<\/key>\s*<string>([^<]*)<\/string>/;
export const GRADLE_VERSION: RegExp = /^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/;
const GRADLE_DIST = /^gradle-(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)-(?:bin|all)$/;

interface SizedDir {
  dir: string;
  bytes: number | null;
}

interface OwnSizedDir extends SizedDir {
  /** What deleting the directory would free, or null when the volume or the machine cannot tell. */
  privateBytes: number | null;
}

export interface MachineCacheReport {
  measuredAt: string;
  complete: boolean;
  notices: string[];
  gradle: {
    home: string;
    unusedVersions: {
      version: string;
      bytes: number | null;
      dirs: SizedDir[];
      transforms: (OwnSizedDir & { remedy: string }) | null;
      remedy: string | null;
    }[];
    usedVersions: { version: string; projects: string[] }[];
    unreadableProjects: string[];
    modules: (SizedDir & { remedy: string }) | null;
  };
  simRuntimes: {
    checked: boolean;
    runtimes: (SimRuntimeUsage & { remedy: string | null })[];
  };
  deviceSupport: { entries: SizedDir[]; remedy: string };
  orphanedDerivedData: (OwnSizedDir & { workspacePath: string; remedy: string })[];
  runnerBuilds: {
    agentDeviceVersion: string | null;
    xcodeBuildVersion: string | null;
    groups: {
      packageVersion: string | null;
      xcodeBuildVersion: string | null;
      current: boolean | null;
      entries: number;
      inUse: number;
      bytes: number | null;
      oldestUseAt: string | null;
    }[];
    remedy: string;
  };
}

interface Discovery {
  gradleHome: string;
  versionDirs: Map<string, string[]>;
  transformsDirs: Map<string, string>;
  modulesDir: string | null;
  deviceSupportEntries: string[];
  notices: string[];
}

interface OrphanedDerivedData {
  dir: string;
  workspacePath: string;
}

function missing(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function directories(dir: string, notices: string[]): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (!missing(error)) notices.push(`${dir} not listed: ${describeError(error)}`);
    return [];
  }
}

function scopedOutside(gradleHome: string, env?: NodeJS.ProcessEnv): boolean {
  if (!deviceSweepIsScoped(env)) return false;
  const rel = relative(canonical(getConfigDir()), gradleHome);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel);
}

export function gradleUserHome(env?: NodeJS.ProcessEnv, cwd?: string): string {
  return canonical(envDir('GRADLE_USER_HOME', env, cwd) ?? join(userHome(env), '.gradle'));
}

/** Each Gradle version's `caches/<version>` and `wrapper/dists/gradle-<version>-*` directories under `gradleHome`. */
export function gradleVersionDirs(gradleHome: string, notices: string[]): Map<string, string[]> {
  const versionDirs = new Map<string, string[]>();
  const add = (version: string, dir: string) => versionDirs.set(version, [...(versionDirs.get(version) ?? []), dir]);
  const caches = join(gradleHome, 'caches');
  for (const name of directories(caches, notices)) if (GRADLE_VERSION.test(name)) add(name, join(caches, name));
  const dists = join(gradleHome, 'wrapper', 'dists');
  for (const name of directories(dists, notices)) {
    const version = GRADLE_DIST.exec(name)?.[1];
    if (version) add(version, join(dists, name));
  }
  return versionDirs;
}

function discover(env?: NodeJS.ProcessEnv, cwd?: string): Discovery {
  const gradleHome = gradleUserHome(env, cwd);
  const notices: string[] = [];
  const versionDirs = gradleVersionDirs(gradleHome, notices);
  const caches = join(gradleHome, 'caches');
  const xcode = join(userHome(env), 'Library', 'Developer', 'Xcode');
  const deviceSupportEntries =
    process.platform === 'darwin'
      ? directories(xcode, notices)
          .filter((name) => name.endsWith(' DeviceSupport'))
          .flatMap((name) => directories(join(xcode, name), notices).map((entry) => join(xcode, name, entry)))
      : [];
  const transformsDirs = new Map<string, string>();
  for (const version of versionDirs.keys()) {
    const transforms = join(caches, version, 'transforms');
    if (isDirectory(transforms)) transformsDirs.set(version, transforms);
  }
  return {
    gradleHome,
    versionDirs,
    transformsDirs,
    modulesDir: isDirectory(join(caches, 'modules-2')) ? join(caches, 'modules-2') : null,
    deviceSupportEntries,
    notices,
  };
}

function parseWrapperVersion(properties: string): string | null {
  const url = /^\s*distributionUrl\s*[=:]\s*(.+?)\s*$/m.exec(properties)?.[1];
  return url ? (/gradle-([^/]+?)-(?:bin|all)\.zip$/.exec(url)?.[1] ?? null) : null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function isDirectoryBounded(path: string, signal?: AbortSignal): Promise<boolean> {
  try {
    return (await answered(path, () => stat(path), READ_TIMEOUT_MS, signal)).isDirectory();
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function readWrapperBounded(path: string, signal?: AbortSignal): Promise<string | null | 'unreadable'> {
  try {
    return await answered(path, () => readFile(path, 'utf8'), READ_TIMEOUT_MS, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Unanswered) return 'unreadable';
    return missing(error) ? null : 'unreadable';
  }
}

export interface GradleVersionUse {
  used: Map<string, string[]>;
  unreadable: string[];
}

async function projectWrapperRoots(
  project: string,
  operation?: StimContext,
): Promise<{ roots: string[]; resolved: boolean }> {
  try {
    const { context, settings } = await resolveProjectSettingsAsync(project, {
      env: operation?.env,
      signal: operation?.signal,
      declareFor: operation,
      bounded: true,
    });
    return {
      roots: [project, androidLayoutSetting(settings, project, context.repoRoot ?? project).gradleRoot],
      resolved: true,
    };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    operation?.signal.throwIfAborted();
    return { roots: [project], resolved: false };
  }
}

async function projectPins(
  project: string,
  operation?: StimContext,
): Promise<{ versions: string[]; unreadable: boolean }> {
  operation?.signal.throwIfAborted();
  if (!(await isDirectoryBounded(project, operation?.signal))) return { versions: [], unreadable: true };
  const { roots, resolved } = await projectWrapperRoots(project, operation);
  let unreadable = !resolved;
  const versions: string[] = [];
  for (const root of roots) {
    operation?.signal.throwIfAborted();
    const text = await readWrapperBounded(
      join(root, 'gradle', 'wrapper', 'gradle-wrapper.properties'),
      operation?.signal,
    );
    if (text === null) continue;
    const version = text === 'unreadable' ? null : parseWrapperVersion(text);
    if (version === null) unreadable = true;
    else versions.push(version);
  }
  return { versions, unreadable };
}

/** The Gradle versions registered projects pin in their wrapper, and the projects whose pin cannot be read. */
export async function projectGradleVersions(
  projects: readonly string[],
  operation?: StimContext,
): Promise<GradleVersionUse> {
  const used = new Map<string, string[]>();
  const unreadable: string[] = [];
  const read = async (project: string) => ({ project, ...(await projectPins(project, operation)) });
  const pins = [];
  if (operation) for (const project of projects) pins.push(await read(project));
  else pins.push(...(await Promise.all(projects.map(read))));
  for (const { project, versions, unreadable: partial } of pins) {
    if (partial) unreadable.push(project);
    for (const version of new Set(versions)) used.set(version, [...(used.get(version) ?? []), project]);
  }
  return { used, unreadable };
}

function decodeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** The directories of Xcode's DerivedData whose `info.plist` names a workspace that is gone from a mounted volume. */
export async function orphanedDerivedData(
  env: NodeJS.ProcessEnv | undefined,
  notices: string[],
  operation?: StimContext,
): Promise<OrphanedDerivedData[]> {
  if (process.platform !== 'darwin') return [];
  const home = userHome(env);
  const canonicalHome = canonical(home);
  const root = join(home, 'Library', 'Developer', 'Xcode', 'DerivedData');
  const mounted = listMountedVolumes();
  const orphans: OrphanedDerivedData[] = [];
  for (const name of directories(root, notices)) {
    operation?.signal.throwIfAborted();
    const dir = join(root, name);
    const plist = join(dir, 'info.plist');
    let text: string;
    try {
      text = readFileSync(plist, 'utf8');
    } catch {
      continue;
    }
    const xml = WORKSPACE_PATH.exec(text)?.[1];
    const workspacePath = text.startsWith('bplist')
      ? (await quiet('plutil', ['-extract', 'WorkspacePath', 'raw', '-o', '-', plist], operation))?.trim()
      : xml === undefined
        ? undefined
        : decodeXml(xml);
    if (
      workspacePath &&
      isAbsolute(workspacePath) &&
      !inPrivacyProtectedFolder(workspacePath, home) &&
      !(canonicalHome !== home && inPrivacyProtectedFolder(workspacePath, canonicalHome)) &&
      (await isAbsentPathBounded(workspacePath, operation?.signal)) &&
      isOnMountedVolume(workspacePath, mounted)
    )
      orphans.push({ dir, workspacePath });
  }
  return orphans;
}

function parseSimRuntimes(
  runtimeList: string,
  deviceList: string,
  listedRuntimes: string | null,
): SimRuntimeUsage[] | null {
  try {
    const counts = new Map<string, number>();
    for (const sim of parseSimctlList(deviceList, { includeUnavailable: true }))
      counts.set(sim.runtime, (counts.get(sim.runtime) ?? 0) + 1);
    const images = parseSimRuntimeList(runtimeList);
    return [...images, ...(listedRuntimes ? unlistedRuntimes(listedRuntimes, images) : [])].flatMap(
      ({ identifier, runtimeIdentifier, version, build, sizeBytes, deletable, lastUsedAt }) =>
        runtimeIdentifier
          ? [
              {
                identifier,
                runtimeIdentifier,
                version,
                build,
                bytes: sizeBytes,
                deletable,
                lastUsedAt,
                devices: counts.get(runtimeIdentifier) ?? 0,
              },
            ]
          : [],
    );
  } catch {
    return null;
  }
}

function parseXcodeBuildVersion(output: string | null): string | null {
  return output ? (/^Build version (\S+)/m.exec(output)?.[1] ?? null) : null;
}

async function quiet(file: string, args: string[], operation?: StimContext): Promise<string | null> {
  try {
    return await runOperationFile(operation, getExecutor(), file, args, {
      timeoutMs: TOOL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      cwd: operation?.cwd,
      signal: operation?.signal,
    });
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    operation?.signal.throwIfAborted();
    return null;
  }
}

async function measure(
  dirs: string[],
  privateDirs: ReadonlySet<string>,
  operation?: StimContext,
): Promise<MachineCacheUsage> {
  const darwin = process.platform === 'darwin';
  const size = async (dir: string) => {
    if (privateDirs.has(dir)) {
      const { measure: tree, partial } = await refreshMeasure(dir, {
        timeoutMs: SIZE_TIMEOUT_MS,
        operation,
        private: true,
        maxAgeMs: 60 * 60_000,
      });
      return { dir, bytes: tree?.bytes ?? null, privateBytes: partial ? null : (tree?.privateBytes ?? null) };
    }
    const result = await measureDu(['-sk', dir], operation);
    return { dir, bytes: result.complete ? (result.sizes.get(dir) ?? null) : null };
  };
  const measureSizes = async () => {
    if (!operation) return Promise.all(dirs.map(size));
    const sizes = [];
    for (const dir of dirs) sizes.push(await size(dir));
    return sizes;
  };
  const runtimes = () => (darwin ? quiet('xcrun', ['simctl', 'runtime', 'list', '-j'], operation) : null);
  const devices = () => (darwin ? quiet('xcrun', ['simctl', 'list', 'devices', '--json'], operation) : null);
  const listed = () => (darwin ? quiet('xcrun', ['simctl', 'list', 'runtimes', '-j'], operation) : null);
  const agent = () => quiet('agent-device', ['--version'], operation);
  const version = () => (darwin ? quiet('xcodebuild', ['-version'], operation) : null);
  const [sizes, runtimeList, deviceList, listedRuntimes, agentDevice, xcode] = operation
    ? [await measureSizes(), await runtimes(), await devices(), await listed(), await agent(), await version()]
    : await Promise.all([measureSizes(), runtimes(), devices(), listed(), agent(), version()]);
  return {
    version: 1,
    measuredAt: new Date().toISOString(),
    roots: dirs,
    sizes,
    runtimes: !darwin
      ? []
      : runtimeList && deviceList
        ? parseSimRuntimes(runtimeList, deviceList, listedRuntimes)
        : null,
    agentDeviceVersion: agentDevice?.trim().split('\n').pop()?.trim() || null,
    xcodeBuildVersion: parseXcodeBuildVersion(xcode),
  };
}

function quote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

function sum(values: (number | null)[]): number | null {
  return values.some((value) => value === null)
    ? null
    : values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function largest<T extends { bytes: number | null }>(entries: T[]): T[] {
  return entries.toSorted((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
}

function assembleMachineCacheReport(
  usage: MachineCacheUsage,
  discovery: Discovery,
  gradleUse: GradleVersionUse,
  orphans: readonly OrphanedDerivedData[],
  agentDeviceUsage: AgentDeviceUsage | null,
  env?: NodeJS.ProcessEnv,
): MachineCacheReport {
  const sizes = new Map(usage.sizes.map((entry) => [entry.dir, entry.bytes]));
  const privateSizes = new Map(usage.sizes.map((entry) => [entry.dir, entry.privateBytes ?? null]));
  const sized = (dir: string): SizedDir => ({ dir, bytes: sizes.get(dir) ?? null });
  const owned = (dir: string): OwnSizedDir => ({ ...sized(dir), privateBytes: privateSizes.get(dir) ?? null });
  const unusedVersions = largest(
    [...discovery.versionDirs]
      .filter(([version]) => !gradleUse.used.has(version))
      .map(([version, dirs]) => {
        const measured = dirs.map(sized);
        const transforms = discovery.transformsDirs.get(version);
        return {
          version,
          bytes: sum(measured.map((entry) => entry.bytes)),
          dirs: measured,
          transforms: transforms
            ? {
                ...owned(transforms),
                remedy: `rm -rf ${quote(transforms)}`,
              }
            : null,
          remedy: scopedOutside(discovery.gradleHome, env) ? null : 'stim gc --pressure high',
        };
      }),
  );
  const entries = agentDeviceUsage?.runnerBuilds.platforms.flatMap((platform) => platform.entries) ?? [];
  const groups = new Map<
    string,
    { packageVersion: string | null; xcodeBuildVersion: string | null; entries: typeof entries }
  >();
  for (const entry of entries) {
    const key = JSON.stringify([entry.packageVersion, entry.xcodeBuildVersion]);
    const group = groups.get(key) ?? {
      packageVersion: entry.packageVersion,
      xcodeBuildVersion: entry.xcodeBuildVersion,
      entries: [],
    };
    group.entries.push(entry);
    groups.set(key, group);
  }
  const current = (packageVersion: string | null, xcodeBuildVersion: string | null) =>
    [usage.agentDeviceVersion, usage.xcodeBuildVersion, packageVersion, xcodeBuildVersion].includes(null)
      ? null
      : packageVersion === usage.agentDeviceVersion && xcodeBuildVersion === usage.xcodeBuildVersion;
  return {
    measuredAt: usage.measuredAt,
    complete:
      discovery.notices.length === 0 && usage.runtimes !== null && usage.sizes.every((entry) => entry.bytes !== null),
    notices: discovery.notices,
    gradle: {
      home: discovery.gradleHome,
      unusedVersions,
      usedVersions: [...gradleUse.used]
        .map(([version, projects]) => ({ version, projects }))
        .toSorted((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true })),
      unreadableProjects: gradleUse.unreadable,
      modules: discovery.modulesDir
        ? {
            ...sized(discovery.modulesDir),
            remedy: `Gradle removes entries unused for 30 days on its own; rm -rf ${quote(discovery.modulesDir)} empties it and builds download again`,
          }
        : null,
    },
    simRuntimes: {
      checked: usage.runtimes !== null,
      runtimes: largest(
        (usage.runtimes ?? []).map((runtime) =>
          Object.assign({}, runtime, {
            remedy:
              runtime.devices === 0 && runtime.deletable ? `xcrun simctl runtime delete ${runtime.identifier}` : null,
          }),
        ),
      ),
    },
    deviceSupport: {
      entries: largest(discovery.deviceSupportEntries.map(sized)),
      remedy:
        'Xcode copies an entry again the next time that device connects; remove entries for devices you no longer debug',
    },
    orphanedDerivedData: largest(
      orphans.map(({ dir, workspacePath }) => ({
        ...owned(dir),
        workspacePath,
        remedy: `rm -rf ${quote(dir)}`,
      })),
    ),
    runnerBuilds: {
      agentDeviceVersion: usage.agentDeviceVersion,
      xcodeBuildVersion: usage.xcodeBuildVersion,
      groups: [...groups.values()]
        .map(({ packageVersion, xcodeBuildVersion, entries: group }) => {
          const used = group.flatMap((entry) => (entry.lastUsedAt ? [entry.lastUsedAt] : [])).toSorted();
          return {
            packageVersion,
            xcodeBuildVersion,
            current: current(packageVersion, xcodeBuildVersion),
            entries: group.length,
            inUse: group.filter((entry) => entry.inUse).length,
            bytes: sum(group.map((entry) => entry.bytes)),
            oldestUseAt: used[0] ?? null,
          };
        })
        .toSorted((a, b) => (a.oldestUseAt ?? '').localeCompare(b.oldestUseAt ?? '')),
      remedy:
        'agent-device has no prune command; remove an entry not in use with rm -rf and agent-device rebuilds the runner on next use',
    },
  };
}

export async function getMachineCacheReport(
  agentDeviceUsage: AgentDeviceUsage | null,
  { maxAgeMs = MAX_AGE_MS, operation }: { maxAgeMs?: number; operation?: StimContext } = {},
): Promise<MachineCacheReport> {
  const discovery = discover(operation?.env, operation?.cwd);
  const gradleUse = await projectGradleVersions(Object.keys(loadConfig()?.projects ?? {}), operation);
  const orphans = await orphanedDerivedData(operation?.env, discovery.notices, operation);
  const privateDirs = new Set([
    ...[...discovery.transformsDirs].filter(([version]) => !gradleUse.used.has(version)).map(([, dir]) => dir),
    ...orphans.map(({ dir }) => dir),
  ]);
  const dirs = [
    ...[...discovery.versionDirs].filter(([version]) => !gradleUse.used.has(version)).flatMap(([, list]) => list),
    ...(discovery.modulesDir ? [discovery.modulesDir] : []),
    ...discovery.deviceSupportEntries,
    ...privateDirs,
  ].toSorted();
  const cached = readMachineCacheUsage();
  const age = cached ? Date.now() - Date.parse(cached.measuredAt) : Infinity;
  let usage = cached;
  if (!usage || age < 0 || age >= maxAgeMs || JSON.stringify(usage.roots) !== JSON.stringify(dirs)) {
    usage = await measure(dirs, privateDirs, operation);
    writeUsageCache(machineCacheUsageFile(), usage, operation?.signal);
  }
  return assembleMachineCacheReport(usage, discovery, gradleUse, orphans, agentDeviceUsage, operation?.env);
}
