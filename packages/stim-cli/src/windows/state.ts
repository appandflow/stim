import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readWindowsRecord, type WindowsAppRecord, type WindowsProcess } from '@stim-cli/core/state';
import { captureProcessToken, processStartMicros, sameProcessRecord } from '../process-identity.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { readWorkspaceState, updateWorkspaceState } from '../workspace/workspace-state.ts';

export const WINDOWS_OWNER_HINT =
  'Inspect the named process and the workspace record. Do not replace a PID or token with another running app. Run `stim stop` again.';

export const windowsDir = (root: string): string => join(workspaceDir(root), 'windows');
export const windowsLogFile = (root: string): string => join(workspaceLogsDir(root), 'windows.ndjson');
export const windowsRuntimeClaim = (root: string): string => join(windowsDir(root), 'runtime.lock');
export const windowsStopRequestFile = (root: string): string => join(windowsDir(root), 'stop-request');

export const windowsAppPresent = (root: string): boolean =>
  readWorkspaceState(root)?.windows !== undefined || existsSync(windowsDir(root));

export function windowsProcess(pid: number): WindowsProcess {
  const processToken = captureProcessToken(pid);
  const start = processStartMicros(pid);
  if (!processToken || start.status !== 'running') {
    throw Object.assign(new Error(`Cannot verify Windows process ${pid}; refusing unmanaged launch.`), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      remedy: 'Ensure the process is still running and retry `stim windows`.',
    });
  }
  return { pid, processToken, startedAtMicros: start.startedAtMicros };
}

export function requiredWindowsRecord(root: string): WindowsAppRecord | null {
  const record = readWindowsRecord(root);
  if (!record && readWorkspaceState(root)?.windows !== undefined) {
    throw Object.assign(
      new Error(
        `The recorded Windows owner in ${root} is malformed. Repair the windows entry in ${join(workspaceDir(root), 'state.json')}; removing it discards the record stim stop needs while the app may still run. Do not substitute another app's PID or token.`,
      ),
      {
        code: 'STIM_WINDOWS_OWNER_UNVERIFIED',
        remedy: WINDOWS_OWNER_HINT,
      },
    );
  }
  return record;
}

export function updateWindowsRecord(root: string, owner: WindowsProcess, patch: Partial<WindowsAppRecord>): boolean {
  let updated = false;
  updateWorkspaceState(root, (state) => {
    const record = readWindowsRecord(root);
    if (!record || !sameProcessRecord(record.supervisor, owner)) return state;
    updated = true;
    return { ...state, windows: { ...record, ...patch } };
  });
  return updated;
}
