import type { StimContext } from '@stim-cli/core';
import { readLinuxRecord, type LinuxProcess } from '@stim-cli/core/state';
import { withWorkspaceProcessLock } from '../engine/workspace-process-lock.ts';
import { processGroupAlive, readClaimSet } from '../ownership-claim.ts';
import { waitForGroupExit, waitForTreeExit } from '../process-group-exit.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { LINUX_OWNER_HINT, linuxRuntimeClaim, requiredLinuxRecord } from './state.ts';

const APP_EXIT_MS = 5000;
export const LINUX_SUPERVISOR_EXIT_MS: number = 15_000;

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

export async function stopLinuxProcesses(
  records: readonly LinuxProcess[],
  waitMs: number = APP_EXIT_MS,
  operation?: StimContext,
  { signalGroup = false }: { signalGroup?: boolean } = {},
): Promise<void> {
  const useGroup = signalGroup && process.platform !== 'win32';
  let live = [...new Map(records.map((record) => [record.pid, record])).values()];
  const verifiedGroups = new Set<number>();
  for (const name of ['SIGTERM', 'SIGKILL'] as const) {
    operation?.signal.throwIfAborted();
    live = live.filter((record) => {
      const identity = inspectProcessIdentity(record);
      if (identity === 'same') {
        if (useGroup && processGroupAlive(record.pid)) verifiedGroups.add(record.pid);
        return true;
      }
      if (identity === 'gone' && useGroup && verifiedGroups.has(record.pid) && processGroupAlive(record.pid)) {
        return true;
      }
      if (identity === 'gone' || identity === 'different') return false;
      throw Object.assign(
        new Error(`Cannot verify Linux owner pid ${record.pid}; no signal was sent. ${LINUX_OWNER_HINT}`),
        {
          code: 'STIM_LINUX_OWNER_UNVERIFIED',
          remedy: LINUX_OWNER_HINT,
        },
      );
    });
    for (const record of live) {
      operation?.signal.throwIfAborted();
      if (useGroup && verifiedGroups.has(record.pid) && processGroupAlive(record.pid)) {
        signal(-record.pid, name);
      } else {
        signal(record.pid, name);
      }
    }
    const exited = await Promise.all(
      live.map((record) => {
        if (useGroup && verifiedGroups.has(record.pid)) {
          return inspectProcessIdentity(record) === 'gone'
            ? waitForGroupExit(record.pid, waitMs, operation?.signal)
            : waitForTreeExit(record, waitMs, operation?.signal);
        }
        return waitForProcessExit(record, waitMs, operation?.signal);
      }),
    );
    live = live.filter((_, index) => !exited[index]);
    if (!live.length) return;
  }
  throw new Error(`Owned Linux process ${live.map((record) => record.pid).join(', ')} did not exit.`);
}

export async function stopLinuxAppHeld(root: string, operation?: StimContext): Promise<boolean> {
  operation?.signal.throwIfAborted();
  const record = requiredLinuxRecord(root);
  if (record?.host) {
    const { stopHostedDesktop } = await import('../device-host/hosted-macos.ts');
    await stopHostedDesktop('linux', root, record.host, operation?.signal);
    const { writeWorkspaceStateAsync } = await import('../workspace/workspace-state.ts');
    await writeWorkspaceStateAsync(root, {
      linux: { ...record, host: undefined, hostLaunched: undefined, supervisor: undefined },
    });
    return true;
  }
  if (record?.supervisor && record.supervisor.pid !== record.app?.pid) {
    await stopLinuxProcesses([record.supervisor], LINUX_SUPERVISOR_EXIT_MS, operation);
  }
  const app = readLinuxRecord(root)?.app ?? record?.app;
  if (app) await stopLinuxProcesses([app], undefined, operation, { signalGroup: true });
  operation?.signal.throwIfAborted();
  const claims = readClaimSet(linuxRuntimeClaim(root));
  if (claims.unresolved.length || claims.live.length) {
    throw Object.assign(
      new Error(
        `The Linux runtime claim ${linuxRuntimeClaim(root)} cannot be released. Inspect its recorded owner. Do not replace a PID or token with another running app. Run \`stim stop\` again.`,
      ),
      {
        code: 'STIM_LINUX_OWNER_UNVERIFIED',
        remedy: LINUX_OWNER_HINT,
      },
    );
  }
  return Boolean(record);
}

export function stopLinuxApp(root: string, operation?: StimContext): Promise<boolean> {
  return withWorkspaceProcessLock(workspaceDir(root), 'linux-launch', () => stopLinuxAppHeld(root, operation), {
    external: true,
    waitMs: 0,
    ownerPurpose: 'stop Linux app',
    signal: operation?.signal,
    declareSpawnsFor: operation,
  });
}
