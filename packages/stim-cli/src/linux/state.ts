import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readLinuxRecord, type LinuxAppRecord, type LinuxProcess } from '@stim-cli/core/state';
import { captureProcessToken, sameProcessRecord } from '../process-identity.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { readWorkspaceState, updateWorkspaceState } from '../workspace/workspace-state.ts';

export const LINUX_OWNER_HINT =
  'Inspect the named process and the workspace record. Do not replace a PID or token with another running app. Run `stim stop` again.';

export function linuxDisplayHint(env: NodeJS.ProcessEnv): string {
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return '';
  return ' No DISPLAY or WAYLAND_DISPLAY is set. For GUI apps, run Stim on a desktop or start a private Xvfb display. For the default systemd service, set DISPLAY with systemctl --user edit dev.stim.server.service and restart it. See stim guide linux.';
}

export const linuxDir = (root: string): string => join(workspaceDir(root), 'linux');
export const linuxLogFile = (root: string): string => join(workspaceLogsDir(root), 'linux.ndjson');
export const linuxRuntimeClaim = (root: string): string => join(linuxDir(root), 'runtime.lock');

export const linuxAppPresent = (root: string): boolean =>
  readWorkspaceState(root)?.linux !== undefined || existsSync(linuxDir(root));

export function linuxProcess(pid: number): LinuxProcess {
  const processToken = captureProcessToken(pid);
  if (!processToken) {
    throw Object.assign(new Error(`Cannot verify Linux process ${pid}; refusing unmanaged launch.`), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      remedy: 'Ensure the process is still running and retry `stim linux`.',
    });
  }
  return { pid, processToken };
}

export function requiredLinuxRecord(root: string): LinuxAppRecord | null {
  const record = readLinuxRecord(root);
  if (!record && readWorkspaceState(root)?.linux !== undefined) {
    throw Object.assign(
      new Error(
        `The recorded Linux owner in ${root} is malformed. Repair the linux entry in ${join(workspaceDir(root), 'state.json')}; removing it discards the record stim stop needs while the app may still run. Do not substitute another app's PID or token.`,
      ),
      {
        code: 'STIM_LINUX_OWNER_UNVERIFIED',
        remedy: LINUX_OWNER_HINT,
      },
    );
  }
  return record;
}

export function updateLinuxRecord(root: string, owner: LinuxProcess, patch: Partial<LinuxAppRecord>): boolean {
  let updated = false;
  updateWorkspaceState(root, (state) => {
    const record = readLinuxRecord(root);
    if (!record || !sameProcessRecord(record.supervisor, owner)) return state;
    updated = true;
    return { ...state, linux: { ...record, ...patch } };
  });
  return updated;
}
