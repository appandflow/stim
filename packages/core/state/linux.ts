import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceName } from '../index.ts';
import { readJsonObject } from './json-file.ts';
import { inspectProcessIdentity } from '../process-identity.ts';
import { readWorkspaceState } from './workspace-state.ts';
import { validRunId } from './run-id.ts';

export interface LinuxProcess {
  pid: number;
  processToken: string;
}

export interface LinuxBuild {
  state: 'running' | 'ok' | 'failed';
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  configuration?: 'Debug' | 'Release';
  error?: string;
  errorCode?: string;
  buildMachine?: string;
  builtOn?: string;
  offloadedTo?: string;
  offloadFallback?: string;
  offloadReason?: string;
}

export interface HostedLinuxPlacement {
  machine: string;
  session: string;
  appSlot: number;
  appAttempt: string;
}

export interface LinuxAppRecord {
  launchId: string;
  runId?: string;
  arguments: string[];
  product: string;
  displayName?: string;
  /** Staged application directory holding the executable and sibling runtime files. */
  appDir: string;
  executable: string;
  build: LinuxBuild;
  supervisor?: LinuxProcess;
  app?: LinuxProcess;
  /** Set when `stim linux --remote` reserved a session on another Linux host; the app then has no local process. */
  host?: HostedLinuxPlacement;
  hostLaunched?: boolean | 'unverified';
}

export interface LinuxAppState extends LinuxAppRecord {
  state: 'running' | 'orphaned' | 'stopped' | 'unverified';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseBuildState(value: unknown): LinuxBuild['state'] | null {
  return value === 'running' || value === 'ok' || value === 'failed' ? value : null;
}

function processRecord(value: unknown): LinuxProcess | undefined {
  if (!isRecord(value)) return undefined;
  const { pid, processToken } = value;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || typeof processToken !== 'string')
    return undefined;
  return { pid, processToken };
}

function parseHostedLinuxPlacement(value: unknown): HostedLinuxPlacement | null {
  if (!isRecord(value)) return null;
  const { machine, session, appSlot, appAttempt } = value;
  if (
    typeof machine !== 'string' ||
    !machine ||
    typeof session !== 'string' ||
    !session ||
    typeof appSlot !== 'number' ||
    !Number.isInteger(appSlot) ||
    appSlot < 1 ||
    appSlot > 64 ||
    typeof appAttempt !== 'string' ||
    !appAttempt
  )
    return null;
  return { machine, session, appSlot, appAttempt };
}

export function parseLinuxRecord(value: unknown): LinuxAppRecord | null {
  if (!isRecord(value)) return null;
  const {
    launchId,
    runId,
    arguments: args,
    product,
    displayName,
    appDir,
    executable,
    build,
    supervisor,
    app,
    host,
    hostLaunched,
  } = value;
  if (typeof launchId !== 'string' || !isStringArray(args)) return null;
  if (typeof product !== 'string' || typeof appDir !== 'string' || typeof executable !== 'string') return null;
  if (!isRecord(build)) return null;
  const buildState = parseBuildState(build.state);
  if (!buildState || typeof build.startedAt !== 'string') return null;
  const parsedSupervisor = supervisor === undefined ? undefined : processRecord(supervisor);
  const parsedApp = app === undefined ? undefined : processRecord(app);
  if ((app !== undefined && !parsedApp) || (supervisor !== undefined && !parsedSupervisor)) return null;
  const placement = host === undefined ? undefined : parseHostedLinuxPlacement(host);
  if (placement === null) return null;
  if (hostLaunched !== undefined && typeof hostLaunched !== 'boolean' && hostLaunched !== 'unverified') return null;
  const parsedRunId = validRunId(runId);
  return {
    launchId,
    ...(parsedRunId ? { runId: parsedRunId } : {}),
    arguments: args,
    product,
    ...(typeof displayName === 'string' ? { displayName } : {}),
    appDir,
    executable,
    build: {
      state: buildState,
      startedAt: build.startedAt,
      ...(typeof build.finishedAt === 'string' ? { finishedAt: build.finishedAt } : {}),
      ...(typeof build.durationMs === 'number' ? { durationMs: build.durationMs } : {}),
      ...(build.configuration === 'Debug' || build.configuration === 'Release'
        ? { configuration: build.configuration }
        : {}),
      ...(typeof build.error === 'string' ? { error: build.error } : {}),
      ...(typeof build.errorCode === 'string' ? { errorCode: build.errorCode } : {}),
      ...(typeof build.buildMachine === 'string' ? { buildMachine: build.buildMachine } : {}),
      ...(typeof build.builtOn === 'string' ? { builtOn: build.builtOn } : {}),
      ...(typeof build.offloadedTo === 'string' ? { offloadedTo: build.offloadedTo } : {}),
      ...(typeof build.offloadFallback === 'string' ? { offloadFallback: build.offloadFallback } : {}),
      ...(typeof build.offloadReason === 'string' ? { offloadReason: build.offloadReason } : {}),
    },
    ...(parsedSupervisor ? { supervisor: parsedSupervisor } : {}),
    ...(parsedApp ? { app: parsedApp } : {}),
    ...(placement ? { host: placement } : {}),
    ...(hostLaunched !== undefined ? { hostLaunched } : {}),
  };
}

export function readLinuxRecord(root: string): LinuxAppRecord | null {
  return parseLinuxRecord(readWorkspaceState(root)?.linux);
}

export function readHostedLinuxApp(home: string): LinuxAppRecord | null {
  try {
    const root = realpathSync(join(home, 'linux-app'));
    return parseLinuxRecord(readJsonObject(join(home, 'workspaces', workspaceName(root), 'state.json'))?.linux);
  } catch {
    return null;
  }
}

export function linuxAppState(record: LinuxAppRecord | null): LinuxAppState | null {
  if (!record) return null;
  const app = record.app ? inspectProcessIdentity(record.app) : 'gone';
  const supervisor = record.supervisor ? inspectProcessIdentity(record.supervisor) : 'gone';
  const interrupted = record.build.state === 'running' && (supervisor === 'gone' || supervisor === 'different');
  return {
    ...record,
    ...(interrupted
      ? {
          build: {
            ...record.build,
            state: 'failed' as const,
            error: 'The build process exited before reporting a result.',
          },
        }
      : {}),
    state: record.host
      ? record.supervisor || !record.hostLaunched
        ? 'stopped'
        : record.hostLaunched === true
          ? 'running'
          : 'unverified'
      : app === 'unknown' || supervisor === 'unknown'
        ? 'unverified'
        : app === 'same'
          ? supervisor === 'same'
            ? 'running'
            : 'orphaned'
          : 'stopped',
  };
}
