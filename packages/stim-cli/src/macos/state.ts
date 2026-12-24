import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readMacosRecord, type MacosAppRecord, type MacosProcess } from '@stim-cli/core/state';
import { captureProcessToken, processStartMicros, sameProcessRecord } from '../process-identity.ts';
import { workspaceDir, workspaceLogsDir, workspaceOutputDir } from '../workspace/paths.ts';
import { readWorkspaceState, updateWorkspaceState } from '../workspace/workspace-state.ts';

export const MACOS_OWNER_HINT =
  'Inspect the named process and the workspace record. Do not replace a PID or token with another running app. Run `stim stop` again.';

export const macosDir = (root: string): string => join(workspaceDir(root), 'macos');
/** The scratch directory of the Swift build. The app Stim runs stays in `macosDir`, so a disk that goes away does not take it along. */
export const macosBuildDir = (root: string): string => join(workspaceOutputDir(root), 'macos', 'build');
export const macosLogFile = (root: string): string => join(workspaceLogsDir(root), 'macos.ndjson');
export const macosRuntimeClaim = (root: string): string => join(macosDir(root), 'runtime.lock');

export const macosAppPresent = (root: string): boolean =>
  readWorkspaceState(root)?.macos !== undefined || existsSync(macosDir(root));

export function macosProcess(pid: number): MacosProcess {
  const processToken = captureProcessToken(pid);
  const start = processStartMicros(pid);
  if (!processToken || start.status !== 'running') {
    throw Object.assign(new Error(`Cannot verify macOS process ${pid}; refusing unmanaged launch.`), {
      code: 'STIM_CLAIM_UNAVAILABLE',
    });
  }
  return { pid, processToken, startedAtMicros: start.startedAtMicros };
}

export function requiredMacosRecord(root: string): MacosAppRecord | null {
  const record = readMacosRecord(root);
  if (!record && readWorkspaceState(root)?.macos !== undefined) {
    throw Object.assign(
      new Error(
        `The recorded macOS owner in ${root} is malformed. Repair the macos entry in ${join(workspaceDir(root), 'state.json')}; removing it discards the record stim stop needs while the app or its hosted session may still run. Do not substitute another app's PID or token.`,
      ),
      {
        code: 'STIM_MACOS_OWNER_UNVERIFIED',
      },
    );
  }
  return record;
}

export function updateMacosRecord(root: string, owner: MacosProcess, patch: Partial<MacosAppRecord>): boolean {
  let updated = false;
  updateWorkspaceState(root, (state) => {
    const record = readMacosRecord(root);
    if (!record || !sameProcessRecord(record.supervisor, owner)) return state;
    updated = true;
    return { ...state, macos: { ...record, ...patch } };
  });
  return updated;
}
