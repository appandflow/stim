import type { StimContext } from '@stim-cli/core';
import type { WindowsAppRecord } from '@stim-cli/core/state';
import { windowsProcess } from './state.ts';
import { stopWindowsProcesses, WINDOWS_SUPERVISOR_EXIT_MS } from './stop.ts';
import { operationState } from '../engine/operation-state.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { getExecutor } from '../exec.ts';
import { clearClaimChild } from '../ownership-claim.ts';
import { sameProcessRecord } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { waitForWindowsRegistration } from './registration.ts';

export async function launchWindowsApp(
  context: StimContext,
  root: string,
  record: WindowsAppRecord,
): Promise<WindowsAppRecord> {
  const claims = [...operationState(context).declaring];
  const child = spawnDeclared(context, () =>
    getExecutor().spawn(process.execPath, [spawnEntry('windows-run'), root, record.launchId], {
      cwd: root,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...context.env, STIM_BACKGROUND_LAUNCH: '1' },
    }),
  );
  const supervisor = child.pid !== undefined ? windowsProcess(child.pid) : undefined;
  child.unref();
  const registered = await waitForWindowsRegistration(root, record.launchId, child, Date.now() + 30_000, (current) => {
    if (!supervisor || !sameProcessRecord(current.supervisor, supervisor)) {
      throw new Error('The Windows launch supervisor changed before handoff.');
    }
    for (const declared of claims) clearClaimChild(declared);
  });
  if (!registered) {
    if (supervisor) {
      try {
        await stopWindowsProcesses([supervisor], WINDOWS_SUPERVISOR_EXIT_MS, context);
      } catch {}
    }
    throw new Error(`Windows app ${record.product} did not register within 30s; see stim logs.`);
  }

  return registered;
}
