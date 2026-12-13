import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { StimContext } from '@stim-cli/core';
import { readWindowsRecord, type WindowsProcess } from '@stim-cli/core/state';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { withWorkspaceProcessLock } from '../engine/workspace-process-lock.ts';
import { readClaimSet } from '../ownership-claim.ts';
import { workspaceDir } from '../workspace/paths.ts';
import {
  WINDOWS_OWNER_HINT,
  windowsDir,
  windowsRuntimeClaim,
  windowsStopRequestFile,
  requiredWindowsRecord,
} from './state.ts';

const APP_EXIT_MS = 5000;
export const WINDOWS_SUPERVISOR_EXIT_MS: number = 15_000;

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

export async function stopWindowsProcesses(
  records: readonly WindowsProcess[],
  waitMs: number = APP_EXIT_MS,
  operation?: StimContext,
): Promise<void> {
  let live = [...new Map(records.map((record) => [record.pid, record])).values()];
  for (const name of ['SIGTERM', 'SIGKILL'] as const) {
    operation?.signal.throwIfAborted();
    live = live.filter((record) => {
      const identity = inspectProcessIdentity(record);
      if (identity === 'gone' || identity === 'different') return false;
      if (identity !== 'same') {
        throw Object.assign(
          new Error(`Cannot verify Windows owner pid ${record.pid}; no signal was sent. ${WINDOWS_OWNER_HINT}`),
          {
            code: 'STIM_WINDOWS_OWNER_UNVERIFIED',
            remedy: WINDOWS_OWNER_HINT,
          },
        );
      }
      return true;
    });
    for (const record of live) {
      operation?.signal.throwIfAborted();
      signal(record.pid, name);
    }
    const exited = await Promise.all(live.map((record) => waitForProcessExit(record, waitMs, operation?.signal)));
    live = live.filter((_, index) => !exited[index]);
    if (!live.length) return;
  }
  throw new Error(`Owned Windows process ${live.map((record) => record.pid).join(', ')} did not exit.`);
}

export async function stopWindowsAppHeld(root: string, operation?: StimContext): Promise<boolean> {
  operation?.signal.throwIfAborted();
  const record = requiredWindowsRecord(root);
  if (record?.host) {
    const { stopHostedDesktop } = await import('../device-host/hosted-macos.ts');
    await stopHostedDesktop('windows', root, record.host, operation?.signal);
    const { writeWorkspaceStateAsync } = await import('../workspace/workspace-state.ts');
    await writeWorkspaceStateAsync(root, {
      windows: { ...record, host: undefined, hostLaunched: undefined, supervisor: undefined },
    });
    return true;
  }
  if (record?.supervisor && record.supervisor.pid !== record.app?.pid) {
    if (process.platform === 'win32' && inspectProcessIdentity(record.supervisor) === 'same') {
      mkdirSync(windowsDir(root), { recursive: true });
      writeFileSync(windowsStopRequestFile(root), `${record.launchId}\n`);
      const exitedGracefully = await waitForProcessExit(
        record.supervisor,
        WINDOWS_SUPERVISOR_EXIT_MS,
        operation?.signal,
      );
      rmSync(windowsStopRequestFile(root), { force: true });
      if (!exitedGracefully) {
        await stopWindowsProcesses([record.supervisor], WINDOWS_SUPERVISOR_EXIT_MS, operation);
      }
    } else {
      await stopWindowsProcesses([record.supervisor], WINDOWS_SUPERVISOR_EXIT_MS, operation);
    }
  }
  const app = readWindowsRecord(root)?.app ?? record?.app;
  if (app) await stopWindowsProcesses([app], undefined, operation);
  operation?.signal.throwIfAborted();
  const claims = readClaimSet(windowsRuntimeClaim(root));
  if (claims.unresolved.length || claims.live.length) {
    throw Object.assign(
      new Error(
        `The Windows runtime claim ${windowsRuntimeClaim(root)} cannot be released. Inspect its recorded owner. Do not replace a PID or token with another running app. Run \`stim stop\` again.`,
      ),
      {
        code: 'STIM_WINDOWS_OWNER_UNVERIFIED',
        remedy: WINDOWS_OWNER_HINT,
      },
    );
  }
  return Boolean(record);
}

export function stopWindowsApp(root: string, operation?: StimContext): Promise<boolean> {
  return withWorkspaceProcessLock(workspaceDir(root), 'windows-launch', () => stopWindowsAppHeld(root, operation), {
    external: true,
    waitMs: 0,
    ownerPurpose: 'stop Windows app',
    signal: operation?.signal,
    declareSpawnsFor: operation,
  });
}
