import { isJsonObject, type WorkspaceState } from '@stim-cli/core/state';
import {
  readWorkspaceState,
  withWorkspaceStateLock,
  withWorkspaceStateLockAsync,
  updateWorkspaceState,
  clearWorkspaceStateKey,
} from '../../workspace/workspace-state.ts';
import { deviceSlotKey, parseDeviceSlotKey } from '../../devices/device-slots.ts';
import { isLaunchExtraName } from '../../project-plugin.ts';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { detectIsExpo, detectRepackConfig } from '../../workspace/project-files.ts';
import { supervisorPidFile, workspaceStateFile } from '../../workspace/paths.ts';
import type { ManagedProvider } from '../../engine/metro-reach.ts';
import { sameProcessRecord } from '../../process-identity.ts';
import type { ProcessRecord } from '@stim-cli/core/process-identity';
import { devServerProbeOf, type DevServerProbe } from '../../ports.ts';
import { projectRegistry } from '../../integrations/projects.ts';
import type { PluginDevServerSource } from '../../integrations/project-registry.ts';
import { resolveSettings, runnableMetroCommand } from '../../workspace/settings.ts';
import { gitLocationOnDisk } from '../../workspace/worktree.ts';

const MODE_BARE = 'bare-inproc';
export const MODE_EXPO = 'expo-child';
export const MODE_COMMAND = 'command-child';
export const MODE_REPACK = 'repack-child';

/**
 * The dev server Stim runs for `root`, with the config file that decided it: metro.command, then the dev server of the
 * project plugin selected for `stim start`, then a Rock or React Native CLI config that imports Re.Pack, then Expo,
 * then Stim's in-process Metro. A plugin's dev server runs in command mode and names the plugin as its `config`.
 */
export function detectDevServer(
  root: string,
  command: readonly string[] | null = null,
): { mode: string; config: string | null; plugin?: PluginDevServerSource } {
  if (command) return { mode: MODE_COMMAND, config: null };
  // @ref LLP 0023#project-plugin-dev-server -- the user's metro.command wins over the plugin's dev server
  const plugin = projectRegistry.pluginDevServer(root);
  if (plugin) return { mode: MODE_COMMAND, config: plugin.package, plugin };
  const repack = detectRepackConfig(root);
  if (repack) return { mode: MODE_REPACK, config: repack.config };
  return { mode: detectIsExpo(root) ? MODE_EXPO : MODE_BARE, config: null };
}

/**
 * The probe of the dev server Stim recorded for `root`, or null for a Metro, which answers `/status`. Status, stop and
 * reload read it from the record and never from the plugin's manifest.
 */
export function recordedDevServerProbe(root: string): DevServerProbe | null {
  return devServerProbeOf(readWorkspaceState(root)?.supervisor);
}

function configuredMetroCommand(root: string): readonly string[] | null {
  const location = gitLocationOnDisk(root);
  return runnableMetroCommand(
    resolveSettings({
      projectPath: root,
      gitCommonDir: location?.commonDir ?? null,
      repoRoot: location?.path ?? null,
    }),
  );
}

/**
 * What shows `root`'s dev server answers: the probe Stim recorded when it started one, else the probe of the plugin
 * dev server it would start, else null for Metro's `/status`. A server Stim did not start is probed as Stim would
 * start one.
 */
export function devServerProbeAt(root: string, metroCommand?: readonly string[] | null): DevServerProbe | null {
  const supervisor = readWorkspaceState(root)?.supervisor;
  if (supervisor) return devServerProbeOf(supervisor);
  const command = metroCommand === undefined ? configuredMetroCommand(root) : metroCommand;
  const plugin = command ? null : projectRegistry.pluginDevServer(root);
  return plugin ? { path: plugin.devServer.ready.path } : null;
}

export function workspaceDevServerMode(root: string): string {
  const mode = readWorkspaceState(root)?.supervisor?.mode;
  return typeof mode === 'string' ? mode : detectDevServer(root).mode;
}

export type WorkspaceLaunchPlatform = 'ios' | 'android';

export interface LaunchedArtifact {
  configuration: string | null;
  fingerprint: string | null;
  cacheKey: string | null;
  cacheHit: 'local' | 'remote' | false;
}

export interface WorkspaceLaunchRecord {
  appId: string;
  deviceId: string;
  metroPort: number | null;
  release: boolean;
  runtime?: 'process';
  launchedAt: string;
  avdName?: string;
  artifact?: LaunchedArtifact;
  /** The iOS launch arguments the app was launched with, resolved; a relaunch passes them again. */
  launchArguments?: string[];
  /** The Android string extras the app was launched with, resolved; a relaunch passes them again. */
  launchExtras?: Record<string, string>;
  /** The plugin dev server the app loads its JavaScript from: a relaunch checks it answers and reverses its port. */
  devServer?: LaunchDevServer;
}

/**
 * The port of the dev server a plugin's launch passed to the app, and the path whose 2xx shows it is ready; with no
 * path, a Metro that `metro.command` runs in the plugin's place, probed with `/status`.
 */
export interface LaunchDevServer {
  port: number;
  path?: string;
}

interface ExpoTunnelRecord {
  kind: 'expo';
  url: string;
}

export interface ManagedTunnelRecord {
  kind: 'managed';
  provider: ManagedProvider;
  pid: number;
  url: string;
  port: number;
  startedAt: string;
  processToken: string | null;
  logFile?: string | null;
}

export type MetroTunnelRecord = ExpoTunnelRecord | ManagedTunnelRecord;

export interface RemoteSessionRecord {
  backend?: 'eas' | 'devicerouter';
  platform: 'ios' | 'android' | null;
  sessionId: string;
  sessionName?: string | null;
  vendor?: string | null;
  stateDir?: string | null;
  pending?: boolean;
  startedAt: string | null;
  webPreviewUrl: string | null;
  deviceType?: string | null;
  expiresAt?: string | null;
}

export function remoteSessionExpired(record: RemoteSessionRecord, now: number): boolean {
  const expiresAt = Date.parse(record.expiresAt ?? '');
  return Number.isFinite(expiresAt) && now > expiresAt;
}

export function readMetroTunnel(root: string): MetroTunnelRecord | null {
  const record = readWorkspaceState(root)?.metroTunnel;
  if (!record || typeof record !== 'object') return null;
  const kind = (record as { kind?: unknown }).kind;
  const url = (record as { url?: unknown }).url;
  if (typeof url !== 'string' || url.length === 0) return null;
  if (kind === 'expo') return { kind: 'expo', url };
  if (kind === 'managed') {
    const provider = (record as { provider?: unknown }).provider;
    const pid = (record as { pid?: unknown }).pid;
    const port = (record as { port?: unknown }).port;
    const startedAt = (record as { startedAt?: unknown }).startedAt;
    const processToken = (record as { processToken?: unknown }).processToken;
    const logFile = (record as { logFile?: unknown }).logFile;
    if (
      (provider !== 'ngrok' && provider !== 'cloudflared' && provider !== 'tailscale') ||
      typeof pid !== 'number' ||
      typeof port !== 'number'
    ) {
      return null;
    }
    return {
      kind: 'managed',
      provider,
      pid,
      url,
      port,
      startedAt: typeof startedAt === 'string' ? startedAt : '',
      processToken: typeof processToken === 'string' && processToken.length > 0 ? processToken : null,
      ...(typeof logFile === 'string' && logFile.length > 0 ? { logFile } : {}),
    };
  }
  return null;
}

function parseWorkspaceLaunchRecord(value: unknown): WorkspaceLaunchRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Partial<WorkspaceLaunchRecord>;
  if (typeof record.appId !== 'string' || record.appId.length === 0) return null;
  if (typeof record.deviceId !== 'string' || record.deviceId.length === 0) return null;
  if (record.metroPort !== null && typeof record.metroPort !== 'number') return null;
  if (typeof record.release !== 'boolean') return null;
  if (record.runtime !== undefined && (record.runtime !== 'process' || record.metroPort !== null)) return null;
  if (typeof record.launchedAt !== 'string') return null;
  const { launchArguments, launchExtras, devServer } = record;
  if (
    devServer !== undefined &&
    !(
      isJsonObject(devServer) &&
      Number.isInteger(devServer.port) &&
      (devServer.path === undefined || (typeof devServer.path === 'string' && devServer.path.startsWith('/')))
    )
  )
    return null;
  if (
    launchArguments !== undefined &&
    !(Array.isArray(launchArguments) && launchArguments.every((arg) => typeof arg === 'string'))
  )
    return null;
  if (
    launchExtras !== undefined &&
    !(
      isJsonObject(launchExtras) &&
      Object.entries(launchExtras).every(([name, extra]) => isLaunchExtraName(name) && typeof extra === 'string')
    )
  )
    return null;
  return record as WorkspaceLaunchRecord;
}

/** What lets the launched app run without Metro, or null when it loads its JS from Metro. */
export function launchWithoutMetro(record: WorkspaceLaunchRecord): string | null {
  if (record.release) return 'a Release build';
  return record.runtime === 'process' ? 'a native-process launch' : null;
}

export function readWorkspaceLaunches(root: string): Record<string, WorkspaceLaunchRecord> {
  const launches = readWorkspaceState(root)?.launches;
  if (!launches || typeof launches !== 'object' || Array.isArray(launches)) return {};
  const records: Record<string, WorkspaceLaunchRecord> = {};
  for (const [key, value] of Object.entries(launches)) {
    const record = parseWorkspaceLaunchRecord(value);
    if (parseDeviceSlotKey(key) && record) records[key] = record;
  }
  return records;
}

function writeWorkspaceLaunch(
  root: string,
  platform: WorkspaceLaunchPlatform,
  record: WorkspaceLaunchRecord,
  slot = 'default',
): void {
  updateWorkspaceState(root, (state) => {
    const launches = state.launches && typeof state.launches === 'object' ? state.launches : {};
    return { ...state, launches: { ...launches, [deviceSlotKey(platform, slot)]: record } };
  });
}

/** Records a launch after asynchronously acquiring the workspace state lock. */
export function writeWorkspaceLaunchAsync(
  root: string,
  platform: WorkspaceLaunchPlatform,
  record: WorkspaceLaunchRecord,
  slot = 'default',
): Promise<void> {
  return withWorkspaceStateLockAsync(root, () => writeWorkspaceLaunch(root, platform, record, slot));
}

export function clearWorkspaceLaunchAsync(
  root: string,
  platform: WorkspaceLaunchPlatform,
  slot = 'default',
): Promise<void> {
  return withWorkspaceStateLockAsync(root, () => {
    updateWorkspaceState(root, (state) => {
      if (!state.launches || typeof state.launches !== 'object') return state;
      const launches = { ...state.launches };
      delete launches[deviceSlotKey(platform, slot)];
      return { ...state, launches };
    });
  });
}

export function clearWorkspaceLaunches(root: string, slot: string): void {
  updateWorkspaceState(root, (state) => {
    if (!state.launches || typeof state.launches !== 'object') return state;
    const launches: Record<string, unknown> = { ...state.launches };
    delete launches[deviceSlotKey('ios', slot)];
    delete launches[deviceSlotKey('android', slot)];
    return { ...state, launches };
  });
}

export function readRemoteSession(root: string): RemoteSessionRecord | null {
  return parseRemoteSession(readWorkspaceState(root));
}

export function parseRemoteSession(state: WorkspaceState | null): RemoteSessionRecord | null {
  const record = state?.remoteDevice;
  if (!record || typeof record !== 'object') return null;
  const id = (record as { sessionId?: unknown }).sessionId;
  if (typeof id !== 'string' || id.length === 0) return null;
  const backend = 'backend' in record ? record.backend : undefined;
  const platform = (record as { platform?: unknown }).platform;
  const sessionName = 'sessionName' in record ? record.sessionName : undefined;
  const vendor = 'vendor' in record ? record.vendor : undefined;
  const stateDir = 'stateDir' in record ? record.stateDir : undefined;
  const pending = 'pending' in record ? record.pending : undefined;
  const startedAt = (record as { startedAt?: unknown }).startedAt;
  const webPreviewUrl = (record as { webPreviewUrl?: unknown }).webPreviewUrl;
  const deviceType = (record as { deviceType?: unknown }).deviceType;
  const expiresAt = 'expiresAt' in record ? record.expiresAt : undefined;
  return {
    backend: backend === 'devicerouter' ? 'devicerouter' : 'eas',
    platform: platform === 'ios' || platform === 'android' ? platform : null,
    sessionId: id,
    sessionName: typeof sessionName === 'string' && sessionName.length > 0 ? sessionName : null,
    vendor: typeof vendor === 'string' && vendor.length > 0 ? vendor : null,
    stateDir: typeof stateDir === 'string' && stateDir.length > 0 ? stateDir : null,
    pending: pending === true,
    startedAt: typeof startedAt === 'string' ? startedAt : null,
    webPreviewUrl: typeof webPreviewUrl === 'string' && webPreviewUrl.length > 0 ? webPreviewUrl : null,
    deviceType: typeof deviceType === 'string' && deviceType.length > 0 ? deviceType : null,
    expiresAt: typeof expiresAt === 'string' && Number.isFinite(Date.parse(expiresAt)) ? expiresAt : null,
  };
}

export function clearRemoteSession(root: string, expectedSessionId: string): void {
  clearWorkspaceStateKey(root, 'remoteDevice', (value) => {
    if (typeof value !== 'object' || value === null) return false;
    return (value as { sessionId?: unknown }).sessionId === expectedSessionId;
  });
}

export function clearWorkspaceSupervisor(root: string, expected?: ProcessRecord | null): boolean {
  return withWorkspaceStateLock(root, () => {
    const current = readWorkspaceState(root)?.supervisor;
    if (current && expected !== undefined && !sameProcessRecord(current, expected)) return false;
    clearWorkspaceStateKey(root, 'supervisor', () => true);
    clearExpoMetroTunnel(root);
    if (expected === undefined || readPidFile(root) === expected?.pid) rmSync(supervisorPidFile(root), { force: true });
    return true;
  });
}

export function clearExpoMetroTunnel(root: string): void {
  clearWorkspaceStateKey(root, 'metroTunnel', (value) => {
    return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'expo';
  });
}

export function clearManagedMetroTunnel(
  root: string,
  expected: Pick<ManagedTunnelRecord, 'pid' | 'processToken'>,
): boolean {
  if (!existsSync(workspaceStateFile(root))) return true;
  return clearWorkspaceStateKey(root, 'metroTunnel', (value) => {
    if (typeof value !== 'object' || value === null) return false;
    const record = value as Partial<ManagedTunnelRecord>;
    return (
      record.kind === 'managed' &&
      record.pid === expected.pid &&
      (record.processToken ?? null) === (expected.processToken ?? null)
    );
  });
}

export function readPidFile(root: string): number | null {
  try {
    const pid = parseInt(readFileSync(supervisorPidFile(root), 'utf-8').trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}
