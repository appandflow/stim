import { randomBytes } from 'node:crypto';
import { withWorkspaceStateLockAsync, writeWorkspaceState } from '../workspace/workspace-state.ts';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { findAgentDevice, getExecutor } from '../exec.ts';
import { projectAgentDeviceBin } from '../workspace/settings.ts';
import type { StimContext } from '@stim-cli/core';
import { processContext } from '../cli-operation.ts';
import { cancellableSleep, throwIfCancelled } from '../cancellation.ts';
import { isTermination, operationState, withDrainingCancellation } from './operation-state.ts';
import { formatElapsed } from '../command-output.ts';
import type { ClaimHolder } from '../ownership-claim.ts';
import { readJsonObject, settingDefinition, settingValueError, type RemoteDeviceBackend } from '@stim-cli/core/state';
import { pidExists } from '../metro.ts';
import { gateMetroOrigin, REMOTE_METRO_WRONG } from './metro-gate.ts';
import { workspaceDir, workspaceId, workspaceLogsDir, workspaceStateFile } from '../workspace/paths.ts';
import { clearRemoteSession, readMetroTunnel, readRemoteSession, remoteSessionExpired } from '../stimd/metro/state.ts';
import { ownedDeviceLabel } from '../workspace/project.ts';
import { remoteCommand } from './node-cli.ts';
import {
  acceptAlertArgs,
  closeArgs,
  connectArgs,
  daemonEnv,
  disconnectArgs,
  installArgs,
  metroHintFrom,
  openArgs,
  remoteProfile,
  remoteProfilePath,
} from './agent-device.ts';
import {
  agentDeviceRouterSupport,
  authStatusArgs,
  connectCloudArgs,
  deviceRouterSessionName,
  disconnectCloudArgs,
  formatMaxUsd,
  MIN_DEVICEROUTER_AGENT_DEVICE_VERSION,
  parseAuthStatus,
  parseConnectCloudOutput,
  parseDisconnectCloudOutput,
  pendingDeviceRouterSessionId,
  routerAcceptAlertArgs,
  routerInstallArgs,
  routerOpenArgs,
  type AuthStatusResult,
} from './devicerouter.ts';
import { planMetroReach, PUBLIC_METRO_ENV, type ManagedProvider, type TunnelMode } from './metro-reach.ts';
import { devClientDeepLink, INSTALL_ERROR, LAUNCH_ERROR } from './app-install.ts';
import { isBundleProof, readMetroRecords } from './launch-verify.ts';
import {
  createSessionArgs,
  easCliSupport,
  easCliUpgradeRemedy,
  getSessionArgs,
  inspectSessionForTeardown,
  isDefinitiveMissingSessionError,
  MIN_EAS_CLI_DEVICE_VERSION,
  MIN_EAS_CLI_SIMULATOR_VERSION,
  ownedSessionName,
  parseCreatedSession,
  parseSessionListPage,
  remoteDaemonFrom,
  stopSessionArgs,
  verifyStoppedSession,
  type RemoteDaemon,
} from './eas-simulator.ts';
import { withWorkspaceProcessLock, type WorkspaceProcessLockOptions } from './workspace-process-lock.ts';
import { describeEasProjectLockHolder, withEasProjectLock } from './eas-project-lock.ts';
import { nativeRunWaitNotice } from './native-run.ts';
import {
  easMachineStateRoot,
  readEasSessionLedger,
  recordEasSessionClaim,
  removeEasSessionClaim,
  removeEasSessionClaimAsync,
} from './eas-session-ledger.ts';
import { checkEasAuth } from './remote-cache.ts';
import { getConfigDir, loadConfig } from '../workspace/config.ts';

export type { RemoteDeviceBackend } from '@stim-cli/core/state';

export const REMOTE_SESSION_ERROR = 'STIM_NO_REMOTE_SESSION';
const REMOTE_METRO_ERROR = 'STIM_REMOTE_METRO_UNREACHABLE';

function readErrorString(err: unknown, key: 'code' | 'stdout'): string | undefined {
  if (typeof err !== 'object' || err === null || !(key in err)) return undefined;
  const value = Object.getOwnPropertyDescriptor(err, key)?.value;
  return typeof value === 'string' ? value : undefined;
}

export function isManagedRemoteBackend(
  backend: RemoteDeviceBackend | null | undefined,
): backend is 'eas' | 'devicerouter' {
  return backend === 'eas' || backend === 'devicerouter';
}

export function managedRemoteTarget<T extends { ctx: { backend: RemoteDeviceBackend } }>(
  remote: T | null | undefined,
): { device: T; backend: 'eas' | 'devicerouter' } | null {
  if (!remote || !isManagedRemoteBackend(remote.ctx.backend)) return null;
  return { device: remote, backend: remote.ctx.backend };
}

function resolveMetroOrigin({
  metroPort,
  publicUrl = null,
  mode = 'auto',
  isExpo = false,
  available = [],
}: {
  metroPort: number | string;
  publicUrl?: string | null;
  mode?: TunnelMode;
  isExpo?: boolean;
  available?: readonly ManagedProvider[];
}): { origin: string; gate: boolean } | { failed: string; remedy: string } {
  const plan = planMetroReach({ mode, metroPort, publicUrl, isExpo, available });
  if ('origin' in plan) return plan;
  if ('failed' in plan) return plan;
  return {
    failed: 'Metro has no address the device can reach yet.',
    remedy: 'This is a Stim bug: the tunnel step did not run before the launch.',
  };
}

interface RemoteDeviceRecord {
  deviceName: string;
  owned: true;
  remote: true;
}

interface OpFailure {
  failed: true;
  code: string;
  reason: string;
}

export interface BootResult {
  ok?: boolean;
  udid?: string;
  failed?: boolean;
  code?: string;
  reason?: string;
  remedy?: string;
}

export interface AbandonCreatedSessionResult {
  ok?: true;
  failed?: true;
  code?: string;
  reason?: string;
  remedy?: string;
  sessionId: string | null;
}
interface InstallResult {
  ok?: boolean;
  appPath?: string;
  failed?: boolean;
  code?: string;
  reason?: string;
}
interface LaunchResult {
  ok?: boolean;
  mode?: string;
  url?: string;
  jsLocation?: string;
  failed?: boolean;
  code?: string;
  reason?: string;
}

const EAS_PROJECT_NOT_CONFIGURED = /EAS project not configured/i;

function describe(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown };
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  if ((err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') return String(e?.message ?? err);
  return stderr || String(e?.message ?? err);
}

export interface RemoteContext {
  root: string;
  label: string;
  sessionName: string;
  backend: RemoteDeviceBackend;
  easBin: string;
  agentDeviceBin: string;
  agentDeviceArgs?: string[];
  operation?: StimContext;
  platform?: 'ios' | 'android';
  maxDurationMinutes?: number | null;
  maxUsd?: number | null;
  stateDir?: string | null;
  deviceType?: string | null;
  publicMetroUrl?: string | null;
  tunnelMode?: TunnelMode;
  isExpo?: boolean;
  sleep?: (ms: number) => Promise<void>;
  existingDaemon?: RemoteDaemon | null;
  easLedgerRoot?: string;
  removeEasSessionClaim?: (...args: Parameters<typeof removeEasSessionClaim>) => boolean | Promise<boolean>;
}

interface RemoteSession {
  id: string | null;
  daemon: RemoteDaemon;
  profilePath: string;
}

const PROXY_CREDENTIAL_ENV = ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'] as const;

function easExecOptions(root: string): { cwd: string; omitEnv: typeof PROXY_CREDENTIAL_ENV } {
  return { cwd: root, omitEnv: PROXY_CREDENTIAL_ENV };
}

const EAS_OPERATION_TIMEOUT_MS = 30_000;
const EAS_SESSION_CREATE_TIMEOUT_MS = 600_000;
const AGENT_DEVICE_TIMEOUT_MS = 120_000;
const AGENT_DEVICE_INSTALL_TIMEOUT_MS = 600_000;
const DEVICEROUTER_CONNECT_TIMEOUT_MS = 360_000;

function easBoundedExecOptions(root: string): {
  cwd: string;
  omitEnv: typeof PROXY_CREDENTIAL_ENV;
  timeoutMs: number;
} {
  return { ...easExecOptions(root), timeoutMs: EAS_OPERATION_TIMEOUT_MS };
}

function writeProfile(ctx: RemoteContext, daemon: RemoteDaemon): string {
  const path = remoteProfilePath(ctx.root);
  mkdirSync(dirname(path), { recursive: true });
  const profile = remoteProfile({ daemon, platform: ctx.platform ?? 'ios', label: ctx.label });
  writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`);
  return path;
}

function routerEnvOptions(
  cwd: string,
  stateDir: string | null | undefined,
  timeoutMs: number,
): {
  cwd: string;
  env?: Record<string, string>;
  omitEnv: readonly string[];
  timeoutMs: number;
  killSignal: 'SIGKILL';
} {
  if (stateDir) {
    return {
      cwd,
      env: { AGENT_DEVICE_STATE_DIR: stateDir },
      omitEnv: PROXY_CREDENTIAL_ENV,
      timeoutMs,
      killSignal: 'SIGKILL',
    };
  }
  return {
    cwd,
    omitEnv: [...PROXY_CREDENTIAL_ENV, 'AGENT_DEVICE_STATE_DIR'],
    timeoutMs,
    killSignal: 'SIGKILL',
  };
}

function deviceRouterManualDisconnect(sessionName: string, stateDir: string | null | undefined): string {
  const prefix = stateDir ? `AGENT_DEVICE_STATE_DIR=${JSON.stringify(stateDir)} ` : '';
  return `Run \`${prefix}agent-device disconnect --session ${sessionName} --shutdown\`.`;
}

async function disconnectDeviceRouter(
  ctx: Pick<RemoteContext, 'root' | 'agentDeviceBin' | 'agentDeviceArgs' | 'operation'>,
  sessionName: string,
  {
    cwd = ctx.root,
    stateDir = null,
    verifiedExpired = false,
  }: { cwd?: string; stateDir?: string | null; verifiedExpired?: boolean } = {},
): Promise<{ status: 'torn-down' | 'failed'; reason?: string }> {
  const manual = deviceRouterManualDisconnect(sessionName, stateDir);
  let stdout: string;
  try {
    stdout = await remoteCommand(
      ctx,
      ctx.agentDeviceBin,
      disconnectCloudArgs(sessionName),
      routerEnvOptions(cwd, stateDir, AGENT_DEVICE_TIMEOUT_MS),
      true,
    );
  } catch (err) {
    return {
      status: 'failed',
      reason: `Could not confirm DeviceRouter disconnect for session ${sessionName} (${describe(err)}). The session may bill until its cap; ${manual}`,
    };
  }
  const verified = parseDisconnectCloudOutput(stdout);
  if (!verified.ok) {
    return {
      status: 'failed',
      reason: `Could not confirm DeviceRouter disconnect for session ${sessionName} (${verified.reason}). The session may bill until its cap; ${manual}`,
    };
  }
  if (!verified.released && !verifiedExpired) {
    return {
      status: 'failed',
      reason: `agent-device found no local cloud connection for session ${sessionName}, so broker release could not be confirmed before its cap expires. ${manual}`,
    };
  }
  return { status: 'torn-down' };
}

function deviceRouterDeps(ctx: RemoteContext) {
  let active: {
    id: string;
    sessionName: string;
    stateDir: string | null;
    vendor: string | null;
    deadlineAt: string | null;
  } | null = null;
  let created: string | null = null;
  const platform = ctx.platform ?? 'ios';

  const activeExecOptions = (timeoutMs: number) =>
    routerEnvOptions(ctx.root, active ? active.stateDir : (ctx.stateDir ?? null), timeoutMs);

  return {
    checkCapacity: async () => null,

    ensureDevice: async (): Promise<RemoteDeviceRecord> => ({
      deviceName: 'DeviceRouter',
      owned: true,
      remote: true,
    }),

    ensureBooted: async ({ out = () => {} }: { out?: (msg: string) => void } = {}): Promise<BootResult> => {
      active = null;
      created = null;
      const note = (message: string): void => {
        try {
          out(message);
        } catch {}
      };
      let recorded = readRemoteSession(ctx.root);
      if (recorded && (recorded.backend ?? 'eas') !== 'devicerouter') {
        return {
          failed: true,
          code: 'STIM_REMOTE_BACKEND_MISMATCH',
          reason: `Session ${recorded.sessionId} belongs to ${recorded.backend ?? 'eas'}, not devicerouter.`,
          remedy: 'Run `stim stop` for this workspace before selecting a different remote backend.',
        };
      }
      if (recorded && recorded.platform !== platform) {
        return {
          failed: true,
          code: 'STIM_REMOTE_PLATFORM_MISMATCH',
          reason: `Session ${recorded.sessionId} belongs to ${recorded.platform ?? 'an unknown platform'}, not ${platform}.`,
          remedy: 'Run `stim stop` for this workspace before selecting a different remote platform.',
        };
      }
      if (recorded && !recorded.pending && ctx.deviceType && recorded.deviceType !== ctx.deviceType) {
        return {
          failed: true,
          code: 'STIM_REMOTE_DEVICE_MISMATCH',
          reason: `DeviceRouter session ${recorded.sessionId} runs ${recorded.deviceType ? `"${recorded.deviceType}"` : 'the model DeviceRouter chose'}, not "${ctx.deviceType}". Stim will not reuse a session on a different model.`,
          remedy: `Run \`stim stop\` to end that session, then run \`stim ${platform} --remote devicerouter --device-type "${ctx.deviceType}"\` again.`,
        };
      }
      const recordedExpired = Boolean(recorded && remoteSessionExpired(recorded, Date.now()));
      if (recorded && (recorded.pending || recordedExpired)) {
        const staleSession = recorded.sessionName ?? ctx.sessionName;
        const staleStateDir = recorded.stateDir ?? null;
        note(
          recorded.pending
            ? `Unconfirmed DeviceRouter booking ${staleSession} found; disconnecting before booking a new session.`
            : `Recorded DeviceRouter session ${recorded.sessionId} expired; disconnecting before replacement.`,
        );
        const cleanup = await disconnectDeviceRouter(ctx, staleSession, {
          stateDir: staleStateDir,
          verifiedExpired: recordedExpired,
        });
        if (cleanup.status === 'failed') {
          return {
            failed: true,
            code: 'STIM_REMOTE_SESSION_CLEANUP',
            reason: cleanup.reason ?? `Could not confirm disconnect of DeviceRouter session ${recorded.sessionId}.`,
            remedy: deviceRouterManualDisconnect(staleSession, staleStateDir),
          };
        }
        const staleId = recorded.sessionId;
        await withWorkspaceStateLockAsync(ctx.root, () => clearRemoteSession(ctx.root, staleId));
        recorded = null;
      }

      const sessionName = recorded?.sessionName ?? ctx.sessionName;
      const rawRecordedStateDir = recorded ? (recorded.stateDir ?? null) : (ctx.stateDir ?? null);
      const effectiveStateDir = rawRecordedStateDir ? resolvePath(ctx.root, rawRecordedStateDir) : null;
      const maxMinutes = ctx.maxDurationMinutes ?? 15;
      const maxUsd = ctx.maxUsd ?? 1;
      const pendingId = pendingDeviceRouterSessionId(sessionName);
      const pendingExpiresAt = new Date(Date.now() + maxMinutes * 60_000 + SESSION_END_MARGIN_MS).toISOString();
      const pendingRecordExpiresAt =
        recorded?.expiresAt && Date.parse(recorded.expiresAt) > Date.parse(pendingExpiresAt)
          ? recorded.expiresAt
          : pendingExpiresAt;
      await withWorkspaceStateLockAsync(ctx.root, () =>
        writeWorkspaceState(ctx.root, {
          remoteDevice: {
            backend: 'devicerouter',
            platform,
            sessionId: recorded?.sessionId ?? pendingId,
            sessionName,
            ...(effectiveStateDir ? { stateDir: effectiveStateDir } : {}),
            pending: true,
            startedAt: recorded?.startedAt ?? new Date().toISOString(),
            expiresAt: pendingRecordExpiresAt,
            ...(ctx.deviceType
              ? { deviceType: ctx.deviceType }
              : recorded?.deviceType
                ? { deviceType: recorded.deviceType }
                : {}),
          },
        }),
      );
      const clearOrRestorePending = async (restoreRecorded: boolean) => {
        try {
          if (restoreRecorded && recorded) {
            await withWorkspaceStateLockAsync(ctx.root, () =>
              writeWorkspaceState(ctx.root, { remoteDevice: { ...recorded } }),
            );
            return;
          }
          await withWorkspaceStateLockAsync(ctx.root, () =>
            clearRemoteSession(ctx.root, recorded?.sessionId ?? pendingId),
          );
        } catch {}
      };
      note(
        recorded
          ? `Revalidating DeviceRouter session ${recorded.sessionId}.`
          : `Booking DeviceRouter ${platform} session ${sessionName} (cap: ${maxMinutes}m, $${formatMaxUsd(maxUsd)}).`,
      );
      let stdout: string;
      try {
        stdout = await remoteCommand(
          ctx,
          ctx.agentDeviceBin,
          connectCloudArgs({
            platform,
            sessionName,
            maxMinutes,
            maxUsd,
            deviceType: ctx.deviceType ?? null,
          }),
          routerEnvOptions(ctx.root, effectiveStateDir, DEVICEROUTER_CONNECT_TIMEOUT_MS),
        );
      } catch (err) {
        const cancelled = Boolean(
          ctx.operation && (operationState(ctx.operation).runSignal ?? ctx.operation.signal).aborted,
        );
        const timedOut = readErrorString(err, 'code') === 'ETIMEDOUT';
        const rawStdout = readErrorString(err, 'stdout') ?? '';
        const parsedError = rawStdout.trim() ? parseConnectCloudOutput(rawStdout, sessionName) : null;
        const detail =
          parsedError && !parsedError.ok
            ? parsedError.message
            : cancelled
              ? 'DeviceRouter connect was cancelled'
              : timedOut
                ? `DeviceRouter connect did not finish within ${DEVICEROUTER_CONNECT_TIMEOUT_MS / 60_000} minutes`
                : describe(err);
        const confirmedNoBooking =
          !cancelled && !timedOut && Boolean(parsedError && !parsedError.ok && !parsedError.cleanupUnconfirmed);
        if (!confirmedNoBooking) {
          const cleaned = await disconnectDeviceRouter(ctx, sessionName, { stateDir: effectiveStateDir });
          if (cleaned.status === 'torn-down') {
            await clearOrRestorePending(false);
            return {
              failed: true,
              code: cancelled ? 'STIM_CANCELLED' : REMOTE_SESSION_ERROR,
              reason: `${detail}. Any pending DeviceRouter session was disconnected.`,
            };
          }
          return {
            failed: true,
            code: 'STIM_REMOTE_SESSION_CLEANUP',
            reason: `${detail}. ${cleaned.reason ?? ''}`.trim(),
            remedy: `${deviceRouterManualDisconnect(sessionName, effectiveStateDir)} Or run \`stim stop\` to retry teardown.`,
          };
        }
        await clearOrRestorePending(true);
        return {
          failed: true,
          code:
            parsedError && !parsedError.ok && parsedError.code === 'UNAUTHORIZED'
              ? 'STIM_REMOTE_DEVICEROUTER_UNAVAILABLE'
              : REMOTE_SESSION_ERROR,
          reason: `DeviceRouter connect failed: ${detail}`,
          remedy:
            (parsedError && !parsedError.ok ? parsedError.hint : null) ??
            'Check your DeviceRouter account, limits, and `agent-device connect cloud list`, then retry.',
        };
      }

      const parsed = parseConnectCloudOutput(stdout, sessionName);
      if (!parsed.ok) {
        if (parsed.cleanupUnconfirmed) {
          const cleaned = await disconnectDeviceRouter(ctx, sessionName, { stateDir: effectiveStateDir });
          if (cleaned.status === 'failed') {
            return {
              failed: true,
              code: 'STIM_REMOTE_SESSION_CLEANUP',
              reason: `${parsed.message} ${cleaned.reason ?? ''}`.trim(),
              remedy: `${deviceRouterManualDisconnect(sessionName, effectiveStateDir)} Or run \`stim stop\` to retry teardown.`,
            };
          }
          await clearOrRestorePending(false);
        } else {
          await clearOrRestorePending(true);
        }
        return {
          failed: true,
          code: parsed.code === 'UNAUTHORIZED' ? 'STIM_REMOTE_DEVICEROUTER_UNAVAILABLE' : REMOTE_SESSION_ERROR,
          reason: parsed.message,
          remedy: parsed.hint ?? 'Check `agent-device auth status` and retry.',
        };
      }

      active = {
        id: parsed.sessionId,
        sessionName: parsed.sessionName,
        stateDir: effectiveStateDir,
        vendor: parsed.vendor,
        deadlineAt: parsed.deadlineAt,
      };
      created = recorded?.sessionId === parsed.sessionId ? null : parsed.sessionId;
      if (!created && recorded) {
        const restored = {
          ...recorded,
          sessionName: parsed.sessionName,
          ...(effectiveStateDir ? { stateDir: effectiveStateDir } : {}),
          ...(parsed.vendor ? { vendor: parsed.vendor } : {}),
          ...(parsed.deadlineAt ? { expiresAt: parsed.deadlineAt } : {}),
        };
        delete restored.pending;
        await withWorkspaceStateLockAsync(ctx.root, () => writeWorkspaceState(ctx.root, { remoteDevice: restored }));
      }
      const deviceSummary = parsed.grantedDevice?.model
        ? `${parsed.grantedDevice.model}${parsed.grantedDevice.osVersion ? ` (${parsed.grantedDevice.osVersion})` : ''}`
        : null;
      const where = [parsed.vendor, deviceSummary].filter(Boolean).join(', ');
      note(
        created
          ? `Connected DeviceRouter session ${parsed.sessionId}${where ? ` (${where})` : ''}.`
          : `Reusing DeviceRouter session ${parsed.sessionId}${where ? ` (${where})` : ''}.`,
      );
      return { ok: true, udid: parsed.sessionId };
    },

    installArtifact: async (artifactPath: string): Promise<InstallResult> => {
      if (!active) return notConnected(INSTALL_ERROR);
      try {
        await remoteCommand(
          ctx,
          ctx.agentDeviceBin,
          routerInstallArgs(active.sessionName, artifactPath),
          activeExecOptions(AGENT_DEVICE_INSTALL_TIMEOUT_MS),
        );
        return { ok: true, appPath: artifactPath };
      } catch (err) {
        return {
          failed: true,
          code: INSTALL_ERROR,
          reason: `agent-device install failed for ${artifactPath}: ${describe(err)}`,
        };
      }
    },

    launchApp: async ({
      appId,
      metroPort,
      devClientScheme = null,
    }: {
      appId: string;
      metroPort: number | string | null;
      devClientScheme?: string | null;
    }): Promise<LaunchResult> => {
      if (!active) return notConnected(LAUNCH_ERROR);
      if (metroPort === null) {
        try {
          await remoteCommand(
            ctx,
            ctx.agentDeviceBin,
            routerOpenArgs(active.sessionName, appId, null, null),
            activeExecOptions(AGENT_DEVICE_TIMEOUT_MS),
          );
          return { ok: true, mode: 'launch' };
        } catch (err) {
          return { failed: true, code: LAUNCH_ERROR, reason: `agent-device open ${appId} failed: ${describe(err)}` };
        }
      }
      const origin = resolveMetroOrigin({
        metroPort,
        publicUrl: ctx.publicMetroUrl ?? null,
        mode: ctx.tunnelMode ?? 'auto',
        isExpo: ctx.isExpo ?? false,
      });
      if ('failed' in origin) {
        return { failed: true, code: REMOTE_METRO_ERROR, reason: `${origin.failed} ${origin.remedy}` };
      }
      const url = devClientScheme ? devClientDeepLink(devClientScheme, origin.origin) : null;
      try {
        await remoteCommand(
          ctx,
          ctx.agentDeviceBin,
          routerOpenArgs(active.sessionName, appId, url, metroHintFrom(origin.origin)),
          activeExecOptions(AGENT_DEVICE_TIMEOUT_MS),
        );
        if (url) {
          try {
            await remoteCommand(
              ctx,
              ctx.agentDeviceBin,
              routerAcceptAlertArgs(active.sessionName),
              activeExecOptions(AGENT_DEVICE_TIMEOUT_MS),
            );
          } catch {}
        }
        return { ok: true, mode: url ? 'openurl' : 'launch', url: url ?? undefined, jsLocation: origin.origin };
      } catch (err) {
        return { failed: true, code: LAUNCH_ERROR, reason: `agent-device open ${appId} failed: ${describe(err)}` };
      }
    },

    createdSessionId: (): string | null => created,

    abandonCreatedSession: async (): Promise<AbandonCreatedSessionResult> => {
      if (!created || !active) return { ok: true, sessionId: null };
      const id = created;
      const sessionName = active.sessionName;
      const stopped = await disconnectDeviceRouter(ctx, sessionName, { stateDir: active.stateDir });
      if (stopped.status === 'torn-down') {
        active = null;
        created = null;
        return { ok: true, sessionId: id };
      }
      return {
        failed: true,
        code: 'STIM_REMOTE_SESSION_CLEANUP',
        reason: stopped.reason ?? `Could not confirm disconnect of DeviceRouter session ${id}.`,
        remedy: deviceRouterManualDisconnect(sessionName, active.stateDir),
        sessionId: id,
      };
    },

    webPreviewUrl: (): string | null => null,
    sessionVendor: (): string | null => active?.vendor ?? null,
    sessionExpiresAt: (): string | null => active?.deadlineAt ?? null,
    activeStateDir: (): string | null => (active ? active.stateDir : (ctx.stateDir ?? null)),
    activeSessionName: (): string => active?.sessionName ?? ctx.sessionName,

    failureRemedy: (): string =>
      active
        ? `DeviceRouter session ${active.id} is still running and billed until its cap or \`stim stop\` disconnects it. Fix the error above and run this command again to reuse the session, or run \`stim stop\` to end it.`
        : 'Check `agent-device auth status` and DeviceRouter availability, then run this command again.',
  };
}

function remoteDeviceDeps(ctx: RemoteContext) {
  if (ctx.backend === 'devicerouter') return deviceRouterDeps(ctx);
  let session: RemoteSession | null = null;
  let createdSession: string | null = null;

  const easEnv = easExecOptions(ctx.root);

  return {
    checkCapacity: async () => null,

    ensureDevice: async (): Promise<RemoteDeviceRecord> => ({
      deviceName: ctx.backend === 'proxy' ? 'remote device (your daemon)' : 'EAS Simulator',
      owned: true,
      remote: true,
    }),

    ensureBooted: async ({ out = () => {} }: { out?: (msg: string) => void } = {}): Promise<BootResult> => {
      session = null;
      createdSession = null;
      const note = (message: string): void => {
        try {
          out(message);
        } catch {
          /* device ownership must not depend on terminal output */
        }
      };
      let daemon = ctx.existingDaemon ?? null;
      let id: string | null = null;
      let createdHere: string | null = null;

      if (!daemon) {
        const recorded = readRemoteSession(ctx.root);
        if (recorded && (recorded.backend ?? 'eas') !== 'eas') {
          return {
            failed: true,
            code: 'STIM_REMOTE_BACKEND_MISMATCH',
            reason: `Session ${recorded.sessionId} belongs to ${recorded.backend ?? 'another backend'}, not eas.`,
            remedy: 'Run `stim stop` for this workspace before selecting a different remote backend.',
          };
        }
        if (recorded && recorded.platform !== (ctx.platform ?? 'ios')) {
          return {
            failed: true,
            code: 'STIM_REMOTE_PLATFORM_MISMATCH',
            reason: `Session ${recorded.sessionId} belongs to ${recorded.platform ?? 'an unknown platform'}, not ${ctx.platform ?? 'ios'}.`,
            remedy: 'Run `stim stop` for this workspace before selecting a different remote platform.',
          };
        }
        if (recorded) {
          const existing = await readLiveDaemon(ctx, recorded.sessionId);
          if (existing && ctx.deviceType && recorded.deviceType !== ctx.deviceType) {
            return {
              failed: true,
              code: 'STIM_REMOTE_DEVICE_MISMATCH',
              reason: `EAS Simulator session ${recorded.sessionId} runs ${recorded.deviceType ? `"${recorded.deviceType}"` : 'the model EAS chose'}, not "${ctx.deviceType}". Stim will not reuse a session on a different model.`,
              remedy: `Run \`stim stop\` to end that session, then run \`stim ${ctx.platform ?? 'ios'} --remote eas --device-type "${ctx.deviceType}"\` again to start one on the requested model.`,
            };
          }
          if (existing) {
            note(`Reusing EAS Simulator session ${recorded.sessionId}.`);
            daemon = existing;
            id = recorded.sessionId;
          } else {
            note(`Recorded session ${recorded.sessionId} is not usable; verifying it before replacement.`);
            const cleanup = await teardownRemote(ctx, { sessionId: recorded.sessionId });
            if (cleanup.status === 'failed' || cleanup.reason) {
              return {
                failed: true,
                code: 'STIM_REMOTE_SESSION_CLEANUP',
                reason: cleanup.reason ?? `Could not verify recorded EAS session ${recorded.sessionId}.`,
                remedy: 'Inspect the recorded session, then run `stim stop` again.',
              };
            }
            const sessionId = recorded.sessionId;
            await withWorkspaceStateLockAsync(ctx.root, () => clearRemoteSession(ctx.root, sessionId));
          }
        }
      }

      if (!daemon) {
        note(`Creating EAS Simulator session ${ctx.sessionName} (this takes a moment).`);
        let stdout: string;
        try {
          stdout = await remoteCommand(
            ctx,
            ctx.easBin,
            createSessionArgs({
              name: ctx.sessionName,
              platform: ctx.platform ?? 'ios',
              maxDurationMinutes: ctx.maxDurationMinutes ?? null,
              device: ctx.deviceType ?? null,
            }),
            { ...easEnv, timeoutMs: EAS_SESSION_CREATE_TIMEOUT_MS, killSignal: 'SIGKILL' },
          );
        } catch (err) {
          const cancelled = ctx.operation && (operationState(ctx.operation).runSignal ?? ctx.operation.signal).aborted;
          if ((err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' || cancelled) {
            const failure = cancelled
              ? 'eas sim was cancelled'
              : `eas sim did not finish within ${EAS_SESSION_CREATE_TIMEOUT_MS / 60_000} minutes`;
            const partial = parseCreatedSession(String((err as { stdout?: unknown }).stdout ?? ''));
            if (partial) {
              return abandonSession(ctx, partial.id, `${failure} after creating session ${partial.id}.`);
            }
            const name = ctx.sessionName;
            const remedy = `Run \`eas simulator:list --name ${name}\` and stop any live session with \`eas simulator:stop --id <id>\`.`;
            try {
              const output = await remoteCommand(
                ctx,
                ctx.easBin,
                [
                  'simulator:list',
                  '--name',
                  name,
                  '--status',
                  'new',
                  '--status',
                  'queued',
                  '--status',
                  'starting',
                  '--status',
                  'in-progress',
                  '--limit',
                  '100',
                  '--json',
                  '--non-interactive',
                ],
                easBoundedExecOptions(ctx.root),
                true,
              );
              const parsed = parseSessionListPage(output);
              if (!parsed.ok) throw new Error(parsed.reason, { cause: err });
              if (parsed.page.hasNextPage)
                throw new Error(`EAS returned more than 100 sessions for ${name}`, { cause: err });
              const stopped: string[] = [];
              for (const listedSession of parsed.page.sessions) {
                if (
                  !listedSession ||
                  typeof listedSession !== 'object' ||
                  !('name' in listedSession) ||
                  !('id' in listedSession) ||
                  typeof listedSession.name !== 'string' ||
                  typeof listedSession.id !== 'string' ||
                  !listedSession.id
                ) {
                  throw new Error('EAS returned a malformed session', { cause: err });
                }
                if (listedSession.name !== name) continue;
                const result = await stopCreatedSession(ctx, listedSession.id);
                if (!result.ok) {
                  return {
                    failed: true,
                    code: 'STIM_REMOTE_SESSION_CLEANUP',
                    reason: `${failure}; ${result.reason}`,
                    remedy: result.remedy,
                  };
                }
                stopped.push(listedSession.id);
              }
              return {
                failed: true,
                reason: stopped.length
                  ? `${failure}; EAS session ${stopped.join(', ')} was stopped.`
                  : `${failure}; EAS lists no live session named ${name}.`,
              };
            } catch (error) {
              return {
                failed: true,
                code: 'STIM_REMOTE_SESSION_CLEANUP',
                reason: `${failure}; ${describe(error)}. The session may bill until its cap.`,
                remedy,
              };
            }
          }
          const failure = describe(err);
          if (EAS_PROJECT_NOT_CONFIGURED.test(failure)) {
            return {
              failed: true,
              code: 'STIM_REMOTE_EAS_UNAVAILABLE',
              reason: 'The Expo app is not linked to an EAS project, so no EAS Simulator session was created.',
              remedy: `Link it with \`eas init --id <project-id> --non-interactive\` (existing project) or \`eas init --account <account-name> --non-interactive\` (new project), then run \`stim ${ctx.platform ?? 'ios'} --remote eas\` again.`,
            };
          }
          return { failed: true, reason: `eas sim failed: ${failure}` };
        }
        const created = parseCreatedSession(stdout);
        if (!created) {
          return { failed: true, reason: 'eas sim returned no session; run it by hand to see what it reported.' };
        }
        id = created.id;
        createdHere = created.id;
        try {
          daemon = created.daemon ?? (await waitForDaemon(ctx, created.id, note));
        } catch (error) {
          return abandonSession(ctx, created.id, describe(error));
        }
        if (!daemon) {
          return abandonSession(
            ctx,
            created.id,
            `Session ${created.id} never published an agent-device endpoint. It may be an appium or argent session rather than an agent-device one.`,
          );
        }
      }

      let profilePath: string;
      try {
        profilePath = writeProfile(ctx, daemon);
      } catch (err) {
        const reason = `Could not write the remote connection profile: ${describe(err)}`;
        if (createdHere) return abandonSession(ctx, createdHere, reason);
        return { failed: true, reason };
      }
      try {
        await remoteCommand(ctx, ctx.agentDeviceBin, closeArgs(profilePath), {
          cwd: ctx.root,
          env: daemonEnv(daemon),
          timeoutMs: AGENT_DEVICE_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        });
      } catch {
        /* nothing to close, or a lease already expired: connect proceeds */
      }
      try {
        await remoteCommand(ctx, ctx.agentDeviceBin, connectArgs(profilePath), {
          cwd: ctx.root,
          env: daemonEnv(daemon),
          timeoutMs: AGENT_DEVICE_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        });
      } catch (err) {
        if (createdHere) return abandonSession(ctx, createdHere, `agent-device connect failed: ${describe(err)}`);
        return { failed: true, reason: `agent-device connect failed: ${describe(err)}` };
      }

      session = { id, daemon, profilePath };
      createdSession = createdHere;
      if (daemon.webPreviewUrl) note(`Watch this device: ${daemon.webPreviewUrl}`);
      return { ok: true, udid: id ?? daemonHostLabel(daemon.baseUrl) };
    },

    installArtifact: async (artifactPath: string): Promise<InstallResult> => {
      if (!session) return notConnected(INSTALL_ERROR);
      try {
        await remoteCommand(ctx, ctx.agentDeviceBin, installArgs(session.profilePath, artifactPath), {
          cwd: ctx.root,
          env: daemonEnv(session.daemon),
          timeoutMs: AGENT_DEVICE_INSTALL_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        });
        return { ok: true, appPath: artifactPath };
      } catch (err) {
        return {
          failed: true,
          code: INSTALL_ERROR,
          reason: `agent-device install failed for ${artifactPath}: ${describe(err)}`,
        };
      }
    },

    launchApp: async ({
      appId,
      metroPort,
      devClientScheme = null,
    }: {
      appId: string;
      metroPort: number | string | null;
      devClientScheme?: string | null;
    }): Promise<LaunchResult> => {
      if (!session) return notConnected(LAUNCH_ERROR);
      if (metroPort === null) {
        try {
          await remoteCommand(ctx, ctx.agentDeviceBin, openArgs(session.profilePath, appId, null, null), {
            cwd: ctx.root,
            env: daemonEnv(session.daemon),
            timeoutMs: AGENT_DEVICE_TIMEOUT_MS,
            killSignal: 'SIGKILL',
          });
          return { ok: true, mode: 'launch' };
        } catch (err) {
          return { failed: true, code: LAUNCH_ERROR, reason: `agent-device open ${appId} failed: ${describe(err)}` };
        }
      }
      const origin = resolveMetroOrigin({
        metroPort,
        publicUrl: ctx.publicMetroUrl ?? null,
        mode: ctx.tunnelMode ?? 'auto',
        isExpo: ctx.isExpo ?? false,
      });
      if ('failed' in origin) {
        return { failed: true, code: REMOTE_METRO_ERROR, reason: `${origin.failed} ${origin.remedy}` };
      }

      const url = devClientScheme ? devClientDeepLink(devClientScheme, origin.origin) : null;
      try {
        await remoteCommand(
          ctx,
          ctx.agentDeviceBin,
          openArgs(session.profilePath, appId, url, metroHintFrom(origin.origin)),
          {
            cwd: ctx.root,
            env: daemonEnv(session.daemon),
            timeoutMs: AGENT_DEVICE_TIMEOUT_MS,
            killSignal: 'SIGKILL',
          },
        );
        if (url) {
          try {
            await remoteCommand(ctx, ctx.agentDeviceBin, acceptAlertArgs(session.profilePath), {
              cwd: ctx.root,
              env: daemonEnv(session.daemon),
              timeoutMs: AGENT_DEVICE_TIMEOUT_MS,
              killSignal: 'SIGKILL',
            });
          } catch {
            /* no alert to accept: the ordinary case once a device has seen one */
          }
        }
        return { ok: true, mode: url ? 'openurl' : 'launch', url: url ?? undefined, jsLocation: origin.origin };
      } catch (err) {
        return {
          failed: true,
          code: LAUNCH_ERROR,
          reason: `agent-device open ${appId} failed: ${describe(err)}`,
        };
      }
    },

    createdSessionId: (): string | null => createdSession,

    abandonCreatedSession: async (): Promise<AbandonCreatedSessionResult> => {
      if (!createdSession) return { ok: true, sessionId: null };
      const id = createdSession;
      const stopped = await stopCreatedSession(ctx, id);
      if (stopped.ok) {
        session = null;
        createdSession = null;
      }
      return stopped;
    },

    webPreviewUrl: (): string | null => session?.daemon.webPreviewUrl ?? null,
    sessionVendor: (): string | null => null,
    sessionExpiresAt: (): string | null => null,
    activeStateDir: (): string | null => null,
    activeSessionName: (): string => ctx.sessionName,

    failureRemedy: (): string =>
      ctx.backend === 'eas' && session?.id
        ? `EAS Simulator session ${session.id} is still running and billed until it reaches its time limit or \`stim stop\` ends it. Fix the error above and run this command again to reuse the session, or run \`stim stop\` to end it.`
        : 'Check that the remote daemon is reachable and still has the device, then run this command again.',
  };
}

function resolveNumericRemoteSetting(
  key: 'remote.easMaxDurationMinutes' | 'remote.deviceRouterMaxMinutes' | 'remote.deviceRouterMaxUsd',
  configured: unknown,
  placeholder: string,
): { value: number } | { failed: string; remedy: string; code: string } {
  const setting = settingDefinition(key);
  const problem = setting && configured !== undefined ? settingValueError(setting, configured) : null;
  if (problem) {
    return {
      failed: `Invalid ${key} value ${JSON.stringify(configured)}. Expected ${problem}.`,
      remedy: `Run \`stim settings set ${key} ${placeholder} --scope machine\`, then retry.`,
      code: 'STIM_BAD_ARG',
    };
  }
  return { value: typeof configured === 'number' ? configured : Number(setting?.default) };
}

function resolveDeviceRouterAuthStateDir(
  root: string,
  platform: 'ios' | 'android',
  env: NodeJS.ProcessEnv,
  operation?: StimContext,
): string | null {
  const recorded = readRemoteSession(root);
  if (
    recorded?.backend === 'devicerouter' &&
    recorded.platform === platform &&
    !recorded.pending &&
    !remoteSessionExpired(recorded, Date.now())
  ) {
    const recordedStateDir = recorded.stateDir?.trim();
    return recordedStateDir ? resolvePath(root, recordedStateDir) : null;
  }
  const envStateDir = env.AGENT_DEVICE_STATE_DIR?.trim();
  return envStateDir ? resolvePath(operation?.cwd ?? root, envStateDir) : null;
}

export async function resolveRemoteContext({
  root,
  backend,
  platform = 'ios',
  easBin,
  operation,
  env = operation?.env ?? process.env,
  lookupAgentDevice = findAgentDevice,
  readEasCliVersion = readInstalledEasCliVersionAsync,
  readAgentDeviceVersion = readInstalledAgentDeviceVersionAsync,
  checkAuth = checkEasAuth,
  checkDeviceRouterAuth = readDeviceRouterAuthStatusAsync,
  maxDurationMinutes = null,
  maxUsd = null,
  deviceType = null,
}: {
  root: string;
  backend: RemoteDeviceBackend;
  platform?: 'ios' | 'android';
  easBin: string | null;
  tunnelMode?: TunnelMode;
  publicUrl?: string | null;
  isExpo?: boolean;
  metroPort?: number | string;
  available?: readonly ManagedProvider[];
  env?: NodeJS.ProcessEnv;
  lookupAgentDevice?: typeof findAgentDevice;
  readEasCliVersion?: (easBin: string, root: string, operation?: StimContext) => string | null | Promise<string | null>;
  readAgentDeviceVersion?: (
    bin: string,
    args: string[],
    root: string,
    operation?: StimContext,
  ) => string | null | Promise<string | null>;
  checkAuth?: typeof checkEasAuth;
  checkDeviceRouterAuth?: (
    bin: string,
    args: string[],
    root: string,
    operation?: StimContext,
    stateDir?: string | null,
  ) => AuthStatusResult | Promise<AuthStatusResult>;
  operation?: StimContext;
  maxDurationMinutes?: number | null;
  maxUsd?: number | null;
  deviceType?: string | null;
}): Promise<{ ctx: RemoteContext } | { failed: string; remedy: string; code?: string }> {
  let reason: string | undefined;
  const bin = projectAgentDeviceBin(root, env);
  const agentDevice = lookupAgentDevice(env, bin, (failure) => {
    reason = failure;
  });
  if (!agentDevice) {
    const fix = env.STIM_AGENT_DEVICE_BIN?.trim()
      ? 'Correct or unset `STIM_AGENT_DEVICE_BIN`'
      : bin
        ? 'Correct or unset `agentDeviceBin`'
        : 'Install it (`npm i -g agent-device`)';
    return {
      failed: reason ?? 'agent-device is not installed, and it is what drives a remote device.',
      remedy: `${fix}, then run \`stim ${platform} --remote ${backend}\` again.`,
    };
  }

  const baseUrl = env.AGENT_DEVICE_DAEMON_BASE_URL?.trim();
  const token = env.AGENT_DEVICE_DAEMON_AUTH_TOKEN?.trim();
  let existingDaemon: RemoteDaemon | null = null;
  if (backend === 'proxy') {
    if (!baseUrl && !token) {
      return {
        failed: 'The proxy backend requires AGENT_DEVICE_DAEMON_BASE_URL and AGENT_DEVICE_DAEMON_AUTH_TOKEN.',
        remedy:
          'Export AGENT_DEVICE_DAEMON_BASE_URL and AGENT_DEVICE_DAEMON_AUTH_TOKEN, then run the device command with `--remote proxy` again.',
        code: 'STIM_REMOTE_PROXY_CONFIG',
      };
    }
    if (!baseUrl) {
      return {
        failed: 'The proxy backend requires AGENT_DEVICE_DAEMON_BASE_URL.',
        remedy: 'Export AGENT_DEVICE_DAEMON_BASE_URL, then run the device command with `--remote proxy` again.',
        code: 'STIM_REMOTE_PROXY_CONFIG',
      };
    }
    if (!token) {
      return {
        failed: 'The proxy backend requires AGENT_DEVICE_DAEMON_AUTH_TOKEN.',
        remedy: 'Export AGENT_DEVICE_DAEMON_AUTH_TOKEN, then run the device command with `--remote proxy` again.',
        code: 'STIM_REMOTE_PROXY_CONFIG',
      };
    }
    existingDaemon = { baseUrl, token };
  } else if (backend === 'devicerouter') {
    const versionOutput = await readAgentDeviceVersion(agentDevice.command, agentDevice.args, root, operation);
    const { supported, version } = agentDeviceRouterSupport(versionOutput);
    if (!supported) {
      return {
        failed: version
          ? `agent-device ${version} does not support DeviceRouter; --remote devicerouter needs agent-device ${MIN_DEVICEROUTER_AGENT_DEVICE_VERSION} or later.`
          : `Could not read an agent-device version; --remote devicerouter needs agent-device ${MIN_DEVICEROUTER_AGENT_DEVICE_VERSION} or later.`,
        remedy: bin
          ? 'Update the copy named by `agentDeviceBin`, then retry.'
          : `Run \`npm install --global --prefix "$HOME/.local" agent-device@latest\`, then run \`stim ${platform} --remote devicerouter\` again.`,
        code: 'STIM_REMOTE_DEVICEROUTER_UNAVAILABLE',
      };
    }
    const authStateDir = resolveDeviceRouterAuthStateDir(root, platform, env, operation);
    const auth = await checkDeviceRouterAuth(agentDevice.command, agentDevice.args, root, operation, authStateDir);
    if (!auth.ok || !auth.authenticated) {
      return {
        failed: !auth.ok
          ? `Could not verify DeviceRouter authentication (${auth.reason ?? 'agent-device auth status failed'}).`
          : 'agent-device is not authenticated to Callstack DeviceRouter; the devicerouter backend needs a CLI login or AGENT_DEVICE_CLOUD_API_KEY.',
        remedy: `Run \`agent-device auth login\` (or set AGENT_DEVICE_CLOUD_API_KEY), then run \`stim ${platform} --remote devicerouter\` again.`,
        code: 'STIM_REMOTE_DEVICEROUTER_UNAVAILABLE',
      };
    }
  } else if (!easBin) {
    return {
      failed: 'The eas backend requires eas-cli.',
      remedy: 'Install eas-cli, then run the device command with `--remote eas` again.',
      code: 'STIM_REMOTE_EAS_UNAVAILABLE',
    };
  } else {
    const versionOutput = await readEasCliVersion(easBin, root, operation);
    const { supported, version } = easCliSupport(versionOutput, MIN_EAS_CLI_SIMULATOR_VERSION);
    if (!supported) {
      return {
        failed: version
          ? `eas-cli ${version} (${easBin}) has no EAS Simulator commands; the eas backend needs eas-cli ${MIN_EAS_CLI_SIMULATOR_VERSION} or later.`
          : `Could not read an eas-cli version from \`${easBin} --version\`; the eas backend needs eas-cli ${MIN_EAS_CLI_SIMULATOR_VERSION} or later.`,
        remedy: `${easCliUpgradeRemedy(MIN_EAS_CLI_SIMULATOR_VERSION)}, then run the device command with \`--remote eas\` again.`,
        code: 'STIM_REMOTE_EAS_UNAVAILABLE',
      };
    }
    if (deviceType && !easCliSupport(versionOutput, MIN_EAS_CLI_DEVICE_VERSION).supported) {
      return {
        failed: `eas-cli ${version} (${easBin}) cannot choose the EAS Simulator model; --device-type on the eas backend needs eas-cli ${MIN_EAS_CLI_DEVICE_VERSION} or later.`,
        remedy: `${easCliUpgradeRemedy(MIN_EAS_CLI_DEVICE_VERSION)}, or drop --device-type to let EAS pick the model.`,
        code: 'STIM_BAD_ARG',
      };
    }
    const auth = await checkAuth({
      context: operation,
      projectRoot: root,
      resolveBin: () => ({ file: easBin, source: 'path' }),
    });
    if ('failed' in auth && auth.failed && auth.code === 'logged-out') {
      return {
        failed:
          'eas-cli is not logged in to an Expo account; the eas backend needs one to create an EAS Simulator session.',
        remedy: 'Run `eas login` (or set EXPO_TOKEN), then run the device command with `--remote eas` again.',
        code: 'STIM_REMOTE_EAS_UNAVAILABLE',
      };
    }
  }

  let sessionMaxMinutes = maxDurationMinutes;
  let sessionMaxUsd = maxUsd;
  if (backend === 'eas' && sessionMaxMinutes === null) {
    const resolved = resolveNumericRemoteSetting(
      'remote.easMaxDurationMinutes',
      loadConfig()?.remote?.easMaxDurationMinutes,
      '<minutes>',
    );
    if ('failed' in resolved) return resolved;
    sessionMaxMinutes = resolved.value;
  }
  if (backend === 'devicerouter') {
    const config = loadConfig();
    if (sessionMaxMinutes === null) {
      const resolved = resolveNumericRemoteSetting(
        'remote.deviceRouterMaxMinutes',
        config?.remote?.deviceRouterMaxMinutes,
        '<minutes>',
      );
      if ('failed' in resolved) return resolved;
      sessionMaxMinutes = resolved.value;
    }
    if (sessionMaxUsd === null) {
      const resolved = resolveNumericRemoteSetting(
        'remote.deviceRouterMaxUsd',
        config?.remote?.deviceRouterMaxUsd,
        '<amount>',
      );
      if ('failed' in resolved) return resolved;
      sessionMaxUsd = resolved.value;
    }
  }

  const rawStateDir = env.AGENT_DEVICE_STATE_DIR?.trim();
  const resolvedStateDir =
    backend === 'devicerouter' && rawStateDir ? resolvePath(operation?.cwd ?? root, rawStateDir) : null;
  const label = `${ownedDeviceLabel(root)}-${workspaceId(root)}`;
  return {
    ctx: {
      root,
      // agent-device stores remote connection state per session name under ~/.agent-device/remote-connections/.
      label,
      sessionName:
        backend === 'devicerouter'
          ? deviceRouterSessionName(root, platform)
          : `${ownedSessionName(label)}-${randomBytes(3).toString('hex')}`,
      backend,
      platform,
      easBin: easBin ?? '',
      agentDeviceBin: agentDevice.command,
      agentDeviceArgs: agentDevice.args,
      operation,
      maxDurationMinutes: sessionMaxMinutes,
      maxUsd: sessionMaxUsd,
      stateDir: resolvedStateDir,
      deviceType: backend === 'eas' || backend === 'devicerouter' ? deviceType : null,
      publicMetroUrl: null,
      existingDaemon,
    },
  };
}

async function readInstalledAgentDeviceVersionAsync(
  bin: string,
  args: string[],
  root: string,
  operation?: StimContext,
): Promise<string | null> {
  try {
    return await remoteCommand({ operation, agentDeviceBin: bin, agentDeviceArgs: args }, bin, ['--version'], {
      cwd: root,
      omitEnv: PROXY_CREDENTIAL_ENV,
      timeoutMs: 10_000,
      killSignal: 'SIGKILL',
    });
  } catch {
    return null;
  }
}

async function readDeviceRouterAuthStatusAsync(
  bin: string,
  args: string[],
  root: string,
  operation?: StimContext,
  stateDir: string | null = null,
): Promise<AuthStatusResult> {
  try {
    const stdout = await remoteCommand(
      { operation, agentDeviceBin: bin, agentDeviceArgs: args },
      bin,
      authStatusArgs(),
      routerEnvOptions(root, stateDir, 15_000),
    );
    return parseAuthStatus(stdout);
  } catch (err) {
    return { ok: false, authenticated: false, source: null, reason: describe(err) };
  }
}

export async function readInstalledEasCliVersionAsync(
  easBin: string,
  root: string,
  operation?: StimContext,
): Promise<string | null> {
  try {
    return await remoteCommand({ operation, easBin }, easBin, ['--version'], easBoundedExecOptions(root));
  } catch {
    return null;
  }
}

export function binOnPath(bin: string): boolean {
  try {
    return Boolean(getExecutor().findExecutable(bin));
  } catch {
    return false;
  }
}

// eas sim can return before its agent-device endpoint exists; cloud VM boot can take minutes.
const DAEMON_WAIT_MS = 180_000;
const DAEMON_POLL_MS = 5_000;

async function waitForDaemon(
  ctx: RemoteContext,
  sessionId: string,
  out: (msg: string) => void,
): Promise<RemoteDaemon | null> {
  const signal = ctx.operation ? (operationState(ctx.operation).runSignal ?? ctx.operation.signal) : undefined;
  const sleep = ctx.sleep ?? ((ms: number) => cancellableSleep(ms, { signal, what: 'remote device boot' }));
  const attempts = Math.ceil(DAEMON_WAIT_MS / DAEMON_POLL_MS);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const daemon = await readDaemon(ctx, sessionId);
    if (daemon) return daemon;
    if (attempt === 0) out(`Waiting for session ${sessionId} to become reachable.`);
    throwIfCancelled(signal, 'remote device boot');
    await sleep(DAEMON_POLL_MS);
  }
  return null;
}

async function stopCreatedSession(ctx: RemoteContext, sessionId: string): Promise<AbandonCreatedSessionResult> {
  let stopOutput: string;
  try {
    stopOutput = await remoteCommand(
      ctx,
      ctx.easBin,
      stopSessionArgs(sessionId),
      easBoundedExecOptions(ctx.root),
      true,
    );
  } catch (err) {
    return {
      failed: true,
      code: 'STIM_REMOTE_SESSION_CLEANUP',
      reason: `Stim could not stop session ${sessionId} (${describe(err)}). The session bills until its cap.`,
      remedy: `Run \`eas simulator:stop --id ${sessionId}\`.`,
      sessionId,
    };
  }
  const verified = verifyStoppedSession(stopOutput, sessionId);
  if (!verified.ok) {
    return {
      failed: true,
      code: 'STIM_REMOTE_SESSION_CLEANUP',
      reason: `Stim could not verify that session ${sessionId} stopped (${verified.reason}). The session bills until its cap.`,
      remedy: `Run \`eas simulator:stop --id ${sessionId}\`.`,
      sessionId,
    };
  }
  return { ok: true, sessionId };
}

async function abandonSession(ctx: RemoteContext, sessionId: string, reason: string): Promise<BootResult> {
  const stopped = await stopCreatedSession(ctx, sessionId);
  if (stopped.ok) return { failed: true, reason: `${reason} The session was stopped.` };
  return {
    failed: true,
    code: stopped.code,
    reason: `${reason} ${stopped.reason} ${stopped.remedy}`,
    remedy: stopped.remedy,
  };
}

export function withRemoteSessionLock<T>(
  root: string,
  fn: () => Promise<T>,
  options: WorkspaceProcessLockOptions = {},
): Promise<T> {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    canonicalRoot = resolvePath(root);
  }
  return withWorkspaceProcessLock(workspaceDir(canonicalRoot), 'remote-session', fn, {
    external: true,
    waitMs: 4 * 60_000,
    ...options,
  });
}

const EAS_START_HOLD_MS =
  5 * EAS_OPERATION_TIMEOUT_MS +
  3 * AGENT_DEVICE_TIMEOUT_MS +
  EAS_SESSION_CREATE_TIMEOUT_MS +
  Math.ceil(DAEMON_WAIT_MS / DAEMON_POLL_MS) * (EAS_OPERATION_TIMEOUT_MS + DAEMON_POLL_MS);

const SESSION_END_MARGIN_MS = 5 * 60_000;

export async function ensureRemoteBootOwned<T extends BootResult>(
  options: Parameters<typeof bootOwned<T>>[0],
): Promise<T | BootResult> {
  const { operation } = options;
  if (!operation) return bootOwned(options);
  const state = operationState(operation);
  const previous = state.runSignal;
  if (previous) state.runSignal = AbortSignal.any([previous, operation.signal]);
  try {
    return await withDrainingCancellation(operation, operation.signal, () => bootOwned(options), {
      drainTermination: true,
    });
  } finally {
    if (isTermination(operation.signal.reason)) state.cancelled ??= 'terminated by SIGTERM';
    if (!state.runSignal?.aborted) state.runSignal = previous;
  }
}

async function bootOwned<T extends BootResult>({
  root,
  platform,
  backend = 'eas',
  sessionName,
  startedAt,
  deviceType = null,
  maxDurationMinutes = null,
  operation,
  boot,
  createdSessionId,
  abandonCreatedSession,
  webPreviewUrl = () => null,
  sessionVendor = () => null,
  sessionExpiresAt = () => null,
  sessionStateDir = null,
  activeSessionName = () => sessionName,
  writeState,
  register = () => {},
  withProjectLock = withEasProjectLock,
  withLock = withRemoteSessionLock,
  removeEasSessionClaim: removeClaim = removeEasSessionClaim,
  ledgerRoot = easMachineStateRoot(),
  notice = () => {},
  now = Date.now,
}: {
  root: string;
  platform: 'ios' | 'android';
  backend?: 'eas' | 'devicerouter';
  sessionName: string;
  startedAt: string;
  deviceType?: string | null;
  maxDurationMinutes?: number | null;
  operation?: StimContext;
  boot: () => Promise<T>;
  createdSessionId: () => string | null;
  abandonCreatedSession: () => AbandonCreatedSessionResult | Promise<AbandonCreatedSessionResult>;
  webPreviewUrl?: () => string | null;
  sessionVendor?: () => string | null;
  sessionExpiresAt?: () => string | null;
  sessionStateDir?: string | null | (() => string | null);
  activeSessionName?: () => string;
  writeState: (root: string, patch: Record<string, unknown>) => unknown;
  register?: () => unknown;
  withProjectLock?: typeof withEasProjectLock;
  withLock?: typeof withRemoteSessionLock;
  removeEasSessionClaim?: typeof removeEasSessionClaim;
  ledgerRoot?: string;
  notice?: (line: string) => void;
  now?: () => number;
}): Promise<T | BootResult> {
  if (backend === 'devicerouter') {
    try {
      return await withLock(
        root,
        async () => {
          await register();
          const booted = await boot();
          if (booted.failed) return booted;
          const sessionId = createdSessionId();
          if (!sessionId) return booted;
          const resolvedSessionName = activeSessionName();
          const vendor = sessionVendor();
          const expiresAt =
            sessionExpiresAt() ??
            (maxDurationMinutes
              ? new Date(now() + maxDurationMinutes * 60_000 + SESSION_END_MARGIN_MS).toISOString()
              : null);
          const resolvedStateDir = typeof sessionStateDir === 'function' ? sessionStateDir() : sessionStateDir;
          try {
            await writeState(root, {
              remoteDevice: {
                backend: 'devicerouter',
                platform,
                sessionId,
                sessionName: resolvedSessionName,
                ...(resolvedStateDir ? { stateDir: resolvedStateDir } : {}),
                startedAt,
                ...(vendor ? { vendor } : {}),
                ...(deviceType ? { deviceType } : {}),
                ...(expiresAt ? { expiresAt } : {}),
              },
            });
            return booted;
          } catch (err) {
            const cleanup = await abandonCreatedSession();
            if (cleanup.ok) {
              try {
                await withWorkspaceStateLockAsync(root, () =>
                  clearRemoteSession(root, pendingDeviceRouterSessionId(resolvedSessionName)),
                );
              } catch {}
              return {
                failed: true,
                code: 'STIM_REMOTE_SESSION_STATE',
                reason: `Could not record DeviceRouter session ${sessionId}: ${describe(err)}. The session was disconnected.`,
                remedy: 'Fix workspace state storage, then retry the remote command.',
              };
            }
            return {
              failed: true,
              code: cleanup.code ?? 'STIM_REMOTE_SESSION_CLEANUP',
              reason:
                `Could not record DeviceRouter session ${sessionId}: ${describe(err)}. ${cleanup.reason ?? ''}`.trim(),
              remedy: cleanup.remedy ?? `Run \`agent-device disconnect --session ${resolvedSessionName} --shutdown\`.`,
            };
          }
        },
        { signal: operation?.signal, declareSpawnsFor: operation },
      );
    } catch (err) {
      return {
        failed: true,
        code: readErrorString(err, 'code') ?? REMOTE_SESSION_ERROR,
        reason: describe(err),
        remedy: 'Retry the remote command after the other workspace operation finishes.',
      };
    }
  }
  const waitNotice = nativeRunWaitNotice({ write: notice, now, describe: describeEasProjectLockHolder });
  let stuck: { holder: ClaimHolder; heldMs: number } | null = null;
  let seen: { claimId: string; at: number } | null = null;
  let projectLocked = false;
  try {
    return await withProjectLock(
      root,
      () => {
        projectLocked = true;
        return withLock(
          root,
          async () => {
            await register();
            const booted = await boot();
            if (booted.failed) return booted;
            const sessionId = createdSessionId();
            if (!sessionId) return booted;
            try {
              await recordEasSessionClaim(
                {
                  sessionId,
                  name: sessionName,
                  platform,
                  workspaceRoot: root,
                  workspaceHome: getConfigDir(),
                  stateFile: workspaceStateFile(root),
                },
                ledgerRoot,
              );
              const preview = webPreviewUrl();
              await writeState(root, {
                remoteDevice: {
                  platform,
                  sessionId,
                  startedAt,
                  ...(preview ? { webPreviewUrl: preview } : {}),
                  ...(deviceType ? { deviceType } : {}),
                  ...(maxDurationMinutes
                    ? { expiresAt: new Date(now() + maxDurationMinutes * 60_000 + SESSION_END_MARGIN_MS).toISOString() }
                    : {}),
                },
              });
              return booted;
            } catch (err) {
              const cleanup = await abandonCreatedSession();
              if (cleanup.ok) {
                let removalFailure = 'the claim store did not remove it';
                try {
                  if (removeClaim(sessionId, ledgerRoot)) {
                    return {
                      failed: true,
                      code: 'STIM_REMOTE_SESSION_STATE',
                      reason: `Could not record EAS session ${sessionId}: ${describe(err)}. The session was stopped.`,
                      remedy: 'Fix workspace state storage, then retry the remote command.',
                    };
                  }
                } catch (error) {
                  removalFailure = describe(error);
                }
                return {
                  failed: true,
                  code: 'STIM_REMOTE_SESSION_CLEANUP',
                  reason: `Could not record EAS session ${sessionId}: ${describe(err)}. The session was stopped, but its ownership claim could not be removed: ${removalFailure}.`,
                  remedy: `The stopped session claim remains under ${ledgerRoot}. Repair that ownership ledger before retrying the remote command.`,
                };
              }
              return {
                failed: true,
                code: cleanup.code ?? 'STIM_REMOTE_SESSION_CLEANUP',
                reason: `Could not record EAS session ${sessionId}: ${describe(err)}. ${cleanup.reason ?? ''}`.trim(),
                remedy: cleanup.remedy ?? `Run \`eas simulator:stop --id ${sessionId}\`.`,
              };
            }
          },
          { signal: operation?.signal, declareSpawnsFor: operation },
        );
      },
      {
        signal: operation?.signal,
        declareSpawnsFor: operation,
        ownerPurpose: 'EAS remote start',
        machineRoot: ledgerRoot,
        waitMs: Number.POSITIVE_INFINITY,
        details: { workspace: root, platform },
        now,
        onHeld: (holder) => {
          const at = now();
          if (seen?.claimId !== holder.claimId) seen = { claimId: holder.claimId, at };
          const claimedAt = Date.parse(holder.startedAt);
          const heldMs = at - (Number.isFinite(claimedAt) ? Math.min(claimedAt, seen.at) : seen.at);
          if (heldMs > EAS_START_HOLD_MS) {
            stuck = { holder, heldMs };
            const error = new Error(`The eas-project lock was held past ${formatElapsed(EAS_START_HOLD_MS)}.`);
            (error as Error & { code?: string }).code = 'STIM_LOCK_TIMEOUT';
            throw error;
          }
          waitNotice(
            holder,
            `waiting for ${describeEasProjectLockHolder(holder, at)} to release the EAS project lock; one EAS session starts at a time on this machine`,
          );
        },
      },
    );
  } catch (err) {
    const code = (err as Error & { code?: string }).code ?? REMOTE_SESSION_ERROR;
    if (stuck && !projectLocked) {
      const { holder, heldMs }: { holder: ClaimHolder; heldMs: number } = stuck;
      return {
        failed: true,
        code,
        reason: `${describeEasProjectLockHolder(holder, now())} has held the EAS project lock for ${formatElapsed(heldMs)}; an EAS session start holds it for at most ${formatElapsed(EAS_START_HOLD_MS)}.`,
        remedy: `If pid ${holder.owner.pid} is stuck, stop it, then run the remote command again.`,
      };
    }
    return {
      failed: true,
      code,
      reason: describe(err),
      remedy: 'Retry the remote command after the other workspace operation finishes.',
    };
  }
}

function daemonHostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function notConnected(code: string): OpFailure {
  return {
    failed: true,
    code,
    reason: 'No remote session is connected; the device step did not complete.',
  };
}

// EAS retains remoteConfig after STOPPED, so reuse also requires a live status.
const LIVE_STATUSES = new Set(['NEW', 'IN_PROGRESS']);

async function readLiveDaemon(ctx: RemoteContext, sessionId: string): Promise<RemoteDaemon | null> {
  let stdout: string;
  try {
    stdout = await remoteCommand(ctx, ctx.easBin, getSessionArgs(sessionId), easBoundedExecOptions(ctx.root));
  } catch {
    throwIfCancelled(
      ctx.operation ? (operationState(ctx.operation).runSignal ?? ctx.operation.signal) : undefined,
      'remote device',
    );
    return null;
  }
  try {
    const inspection = inspectSessionForTeardown(stdout, sessionId);
    if (inspection.action !== 'stop' || !LIVE_STATUSES.has(inspection.status)) return null;
    const data = JSON.parse(stdout) as { remoteConfig?: unknown };
    return remoteDaemonFrom(data.remoteConfig);
  } catch {
    return null;
  }
}

async function readDaemon(ctx: RemoteContext, sessionId: string): Promise<RemoteDaemon | null> {
  let stdout: string;
  try {
    stdout = await remoteCommand(ctx, ctx.easBin, getSessionArgs(sessionId), easBoundedExecOptions(ctx.root));
  } catch {
    throwIfCancelled(
      ctx.operation ? (operationState(ctx.operation).runSignal ?? ctx.operation.signal) : undefined,
      'remote device',
    );
    return null;
  }
  try {
    const data = JSON.parse(stdout) as { remoteConfig?: unknown };
    return remoteDaemonFrom(data.remoteConfig);
  } catch {
    return null;
  }
}

export function remoteIosDeps(ctx: RemoteContext): {
  ctx: RemoteContext;
  checkDeviceCapacity: () => Promise<null>;
  ensureOwnedDevice: () => Promise<RemoteDeviceRecord>;
  ensureBooted: (opts?: { out?: (msg: string) => void }) => Promise<BootResult>;
  installIosApp: (a: { udid: string; appPath: string }) => Promise<InstallResult>;
  launchIosApp: (a: {
    udid: string;
    bundleId: string;
    metroPort: number | string | null;
    devClientScheme?: string | null;
  }) => Promise<LaunchResult>;
  createdSessionId: () => string | null;
  abandonCreatedSession: () => AbandonCreatedSessionResult | Promise<AbandonCreatedSessionResult>;
  webPreviewUrl: () => string | null;
  sessionVendor: () => string | null;
  sessionExpiresAt: () => string | null;
  activeStateDir: () => string | null;
  activeSessionName: () => string;
  failureRemedy: () => string;
} {
  const shared: RemoteContext = { ...ctx, platform: 'ios' };
  const core = remoteDeviceDeps(shared);
  return {
    ctx: shared,
    checkDeviceCapacity: core.checkCapacity,
    ensureOwnedDevice: core.ensureDevice,
    ensureBooted: core.ensureBooted,
    installIosApp: ({ appPath }) => core.installArtifact(appPath),
    launchIosApp: ({ bundleId, metroPort, devClientScheme }) =>
      core.launchApp({ appId: bundleId, metroPort, devClientScheme }),
    createdSessionId: core.createdSessionId,
    abandonCreatedSession: core.abandonCreatedSession,
    webPreviewUrl: core.webPreviewUrl,
    sessionVendor: core.sessionVendor,
    sessionExpiresAt: core.sessionExpiresAt,
    activeStateDir: core.activeStateDir,
    activeSessionName: core.activeSessionName,
    failureRemedy: core.failureRemedy,
  };
}

// adb reverse and 10.0.2.2 resolve on the remote host, so Android uses the public Metro origin.
export function remoteAndroidDeps(ctx: RemoteContext): {
  ctx: RemoteContext;
  checkCapacity: () => Promise<null>;
  ensureDevice: () => Promise<RemoteDeviceRecord>;
  ensureDeviceBooted: (opts?: { out?: (msg: string) => void }) => Promise<{
    ok?: boolean;
    serial?: string;
    failed?: boolean;
    reason?: string;
    code?: string;
    remedy?: string;
  }>;
  install: (a: { serial: string; apkPath: string }) => Promise<InstallResult>;
  launch: (a: {
    serial: string;
    packageName: string;
    metroPort: number | string | null;
    devClientScheme?: string | null;
  }) => Promise<LaunchResult>;
  createdSessionId: () => string | null;
  abandonCreatedSession: () => AbandonCreatedSessionResult | Promise<AbandonCreatedSessionResult>;
  webPreviewUrl: () => string | null;
  sessionVendor: () => string | null;
  sessionExpiresAt: () => string | null;
  activeStateDir: () => string | null;
  activeSessionName: () => string;
  failureRemedy: () => string;
} {
  const shared: RemoteContext = { ...ctx, platform: 'android' };
  const core = remoteDeviceDeps(shared);
  return {
    ctx: shared,
    checkCapacity: core.checkCapacity,
    ensureDevice: core.ensureDevice,
    ensureDeviceBooted: async (opts) => {
      const booted = await core.ensureBooted(opts);
      return booted.ok ? { ok: true, serial: booted.udid } : booted;
    },
    install: ({ apkPath }) => core.installArtifact(apkPath),
    launch: ({ packageName, metroPort, devClientScheme }) =>
      core.launchApp({ appId: packageName, metroPort, devClientScheme }),
    createdSessionId: core.createdSessionId,
    abandonCreatedSession: core.abandonCreatedSession,
    webPreviewUrl: core.webPreviewUrl,
    sessionVendor: core.sessionVendor,
    sessionExpiresAt: core.sessionExpiresAt,
    activeStateDir: core.activeStateDir,
    activeSessionName: core.activeSessionName,
    failureRemedy: core.failureRemedy,
  };
}

export async function endRecordedSession({
  root,
  sessionId,
  easBin,
  lookupAgentDevice = findAgentDevice,
  ledgerRoot,
  operation = processContext(root),
}: {
  root: string;
  sessionId: string;
  easBin: string | null;
  lookupAgentDevice?: typeof findAgentDevice;
  ledgerRoot?: string;
  operation?: StimContext;
}): Promise<{ status: 'torn-down' | 'failed'; reason?: string }> {
  const agentDevice = lookupAgentDevice(operation.env, projectAgentDeviceBin(root, operation.env));
  const record = readRemoteSession(root);
  if (record?.sessionId === sessionId && record.backend === 'devicerouter') {
    const sessionName = record.sessionName ?? deviceRouterSessionName(root, record.platform ?? 'ios');
    const stateDir = record.stateDir ?? null;
    const verifiedExpired = remoteSessionExpired(record, Date.now());
    if (!agentDevice) {
      return {
        status: 'failed',
        reason: `No agent-device binary to disconnect DeviceRouter session ${sessionId}; it may keep billing until its cap. ${deviceRouterManualDisconnect(sessionName, stateDir)}`,
      };
    }
    return withRemoteSessionLock(
      root,
      () =>
        disconnectDeviceRouter(
          {
            root,
            agentDeviceBin: agentDevice.command,
            agentDeviceArgs: agentDevice.args,
            operation,
          },
          sessionName,
          {
            cwd: existsSync(root) ? root : tmpdir(),
            stateDir,
            verifiedExpired,
          },
        ),
      { declareSpawnsFor: operation },
    );
  }
  if (record?.sessionId === sessionId && remoteSessionExpired(record, Date.now())) {
    const ledger = readEasSessionLedger(ledgerRoot);
    try {
      const removed = await removeEasSessionClaimAsync(sessionId, ledgerRoot);
      if (removed || (ledger.safe && !ledger.claims.has(sessionId))) return { status: 'torn-down' };
    } catch (error) {
      return {
        status: 'failed',
        reason: `EAS session ${sessionId} has ended, but its ownership claim could not be removed: ${describe(error)}.`,
      };
    }
  }
  if (!easBin) {
    return {
      status: 'failed',
      reason: `No eas-cli to stop session ${sessionId} with; it keeps billing until its max duration. Run \`eas simulator:stop --id ${sessionId}\`.`,
    };
  }
  return withRemoteSessionLock(
    root,
    () =>
      teardownRemote(
        {
          root,
          label: '',
          sessionName: '',
          backend: 'eas',
          easBin,
          agentDeviceBin: agentDevice?.command ?? '',
          agentDeviceArgs: agentDevice?.args,
          operation,
          existingDaemon: null,
          easLedgerRoot: ledgerRoot,
        },
        { sessionId },
      ),
    { declareSpawnsFor: operation },
  );
}

export async function teardownRemote(
  ctx: RemoteContext,
  { sessionId }: { sessionId: string | null },
): Promise<{ status: 'torn-down' | 'failed'; reason?: string }> {
  if (existsSync(ctx.root)) return endRemoteSession(ctx, sessionId, ctx.root);
  // eas-cli finds its project with pkg-dir from the working directory and refuses to run without a package.json
  // above it; simulator:get and simulator:stop need nothing else from the project once --id names the session.
  let cwd: string | undefined;
  try {
    cwd = await mkdtemp(join(tmpdir(), 'stim-eas-'));
    await writeFile(join(cwd, 'package.json'), '{}\n');
  } catch (error) {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    return {
      status: 'failed',
      reason: `Could not prepare a directory to run eas-cli from: ${describe(error)}. The session record was kept for retry.`,
    };
  }
  try {
    return await endRemoteSession(ctx, sessionId, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

async function endRemoteSession(
  ctx: RemoteContext,
  sessionId: string | null,
  cwd: string,
): Promise<{ status: 'torn-down' | 'failed'; reason?: string }> {
  const profilePath = remoteProfilePath(ctx.root);
  try {
    await remoteCommand(
      ctx,
      ctx.agentDeviceBin,
      disconnectArgs(profilePath),
      {
        cwd,
        timeoutMs: AGENT_DEVICE_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
      true,
    );
  } catch {
    // Nothing to report: a dead or already-released connection is the
    // ordinary case here, and the session stop below is what matters.
  }
  if (!sessionId) return { status: 'torn-down' };
  const ledger = readEasSessionLedger(ctx.easLedgerRoot);
  const claimNeedsRemoval = !ledger.safe || ledger.claims.has(sessionId);
  const removeClaim = async (): Promise<string | undefined> => {
    try {
      const removed = await (ctx.removeEasSessionClaim ?? removeEasSessionClaimAsync)(sessionId, ctx.easLedgerRoot);
      if (removed || !claimNeedsRemoval) return undefined;
      return `EAS session ${sessionId} is stopped, but its ownership claim could not be removed. The claim and workspace record were kept for reconciliation. Re-run stop.`;
    } catch (error) {
      return `EAS session ${sessionId} is stopped, but its ownership claim could not be removed: ${describe(error)}. The claim and workspace record were kept for reconciliation. Re-run stop.`;
    }
  };
  let sessionOutput: string;
  try {
    sessionOutput = await remoteCommand(ctx, ctx.easBin, getSessionArgs(sessionId), easBoundedExecOptions(cwd), true);
  } catch (err) {
    if (isDefinitiveMissingSessionError(err, sessionId)) {
      return { status: 'torn-down', reason: await removeClaim() };
    }
    return {
      status: 'failed',
      reason: `Could not verify EAS session ${sessionId}: ${describe(err)}. The session record was kept for retry.`,
    };
  }
  const inspection = inspectSessionForTeardown(sessionOutput, sessionId);
  if (inspection.action === 'refused') {
    return { status: 'failed', reason: `${inspection.reason} The session record was kept for retry.` };
  }
  if (inspection.action === 'already-stopped') {
    return { status: 'torn-down', reason: await removeClaim() };
  }

  let stopOutput: string;
  try {
    stopOutput = await remoteCommand(ctx, ctx.easBin, stopSessionArgs(sessionId), easBoundedExecOptions(cwd), true);
  } catch (err) {
    return {
      status: 'failed',
      reason: `eas simulator:stop ${sessionId} failed: ${describe(err)}. The session record was kept for retry.`,
    };
  }
  const verified = verifyStoppedSession(stopOutput, sessionId);
  if (!verified.ok) return { status: 'failed', reason: `${verified.reason} The session record was kept for retry.` };
  return { status: 'torn-down', reason: await removeClaim() };
}

export async function ensureMetroReachable({
  ctx,
  metroPort,
  isExpo,
  tunnelMode = 'auto',
  publicUrl = null,
  available = [],
  env = process.env,
  readTunnelRecord = readMetroTunnel,
  isTunnelAlive = pidExists,
  gateOrigin = gateMetroOrigin,
}: {
  ctx: RemoteContext;
  metroPort: number | string;
  isExpo: boolean;
  tunnelMode?: TunnelMode;
  publicUrl?: string | null;
  available?: readonly ManagedProvider[];
  env?: NodeJS.ProcessEnv;
  readTunnelRecord?: typeof readMetroTunnel;
  isTunnelAlive?: typeof pidExists;
  gateOrigin?: typeof gateMetroOrigin;
}): Promise<{ ok: true } | { failed: string; remedy: string; code?: string }> {
  const { root } = ctx;
  const platform = ctx.platform ?? 'ios';
  const publicMetroUrl = env[PUBLIC_METRO_ENV]?.trim() || publicUrl || null;
  const recorded = readTunnelRecord(root);
  const effectiveAvailable =
    recorded?.kind === 'managed' && isTunnelAlive(recorded.pid)
      ? ([recorded.provider, ...available.filter((provider) => provider !== recorded.provider)] as ManagedProvider[])
      : available;
  const plan = planMetroReach({
    mode: tunnelMode,
    metroPort,
    publicUrl: publicMetroUrl,
    isExpo,
    available: effectiveAvailable,
  });
  if ('failed' in plan) return plan;

  let resolvedUrl: string | null = null;
  let gate = false;
  let managed = false;
  if ('origin' in plan) {
    if (!plan.gate && ctx.backend === 'devicerouter') {
      return {
        failed: `metro.tunnel is "off", so a DeviceRouter device cannot reach ${plan.origin}.`,
        remedy:
          'Set metro.tunnel to "auto", "cloudflared", "ngrok", or "expo" (optionally with metro.publicUrl), or run a self-contained --release build.',
        code: REMOTE_METRO_ERROR,
      };
    }
    resolvedUrl = plan.origin;
    gate = plan.gate;
  } else if ('expoTunnel' in plan) {
    if (!recorded || recorded.kind !== 'expo') {
      return {
        failed:
          "This workspace's Metro tunnels itself (metro.tunnel is expo, or auto on an Expo project), but no Expo tunnel URL is recorded.",
        remedy: 'Run `stim start --remote` so Expo can establish its own tunnel before a remote device connects.',
      };
    }
    resolvedUrl = recorded.url;
    gate = true;
    managed = true;
  } else {
    const port = Number(metroPort);
    if (plan.start === 'tailscale' && (ctx.backend === 'eas' || ctx.backend === 'devicerouter')) {
      const name = ctx.backend === 'devicerouter' ? 'a DeviceRouter device' : 'an EAS Simulator';
      return {
        failed: `metro.tunnel is "tailscale", but ${name} is not on your tailnet and cannot reach it.`,
        remedy:
          'Use the proxy backend with a device on the same tailnet, set metro.tunnel to "auto" or "ngrok", or set metro.publicUrl to an existing endpoint.',
        code: REMOTE_METRO_ERROR,
      };
    }
    const providerMatches = recorded?.kind === 'managed' && recorded.provider === plan.start;
    if (
      recorded &&
      recorded.kind === 'managed' &&
      recorded.port === port &&
      providerMatches &&
      isTunnelAlive(recorded.pid)
    ) {
      resolvedUrl = recorded.url;
    } else {
      return {
        failed: `No live managed Metro tunnel is recorded for port ${port}.`,
        remedy: 'Run `stim start --remote`, then retry the device command.',
      };
    }
    gate = recorded.provider !== 'tailscale';
    managed = true;
  }

  if (gate && resolvedUrl) {
    const logsDir = workspaceLogsDir(root);
    const result = await gateOrigin({
      origin: resolvedUrl,
      managed,
      metroPort,
      platform,
      entryPoint: bundleEntryPoint(root, isExpo),
      readRecords: () => readMetroRecords(logsDir),
      isProof: isBundleProof,
    });
    if (result.failed) {
      return { failed: result.reason ?? 'Metro gate failed.', remedy: result.remedy ?? '', code: REMOTE_METRO_WRONG };
    }
  }
  ctx.publicMetroUrl = resolvedUrl;
  return { ok: true };
}

export function bundleEntryPoint(root: string, isExpo: boolean): string {
  if (!isExpo) return 'index';
  const declared = readJsonObject(resolvePath(root, 'package.json'))?.main;
  if (typeof declared !== 'string' || !declared.trim()) return 'index';
  const main = declared.trim();
  const local = main.startsWith('.') || /\.[cm]?[jt]sx?$/.test(main) || existsSync(resolvePath(root, main));
  const normalized = main.replace(/^\.\//, '').replace(/\.(?:[cm]?[jt]sx?)$/, '');
  return local ? normalized : `node_modules/${normalized}`;
}
