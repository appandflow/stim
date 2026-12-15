import type { StimContext } from '@stim-cli/core';
import type { LinuxAppRecord } from '@stim-cli/core/state';
import { operationState } from '../engine/operation-state.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { getExecutor } from '../exec.ts';
import { clearClaimChild } from '../ownership-claim.ts';
import { sameProcessRecord } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { waitForLinuxRegistration } from './registration.ts';
import { linuxDisplayHint, linuxProcess } from './state.ts';
import { LINUX_SUPERVISOR_EXIT_MS, stopLinuxProcesses } from './stop.ts';

export async function launchLinuxApp(
  context: StimContext,
  root: string,
  record: LinuxAppRecord,
): Promise<LinuxAppRecord> {
  const claims = [...operationState(context).declaring];
  const child = spawnDeclared(
    context,
    () =>
      getExecutor().spawn(process.execPath, [spawnEntry('linux-run'), root, record.launchId], {
        cwd: root,
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...context.env, STIM_BACKGROUND_LAUNCH: '1' },
      }),
    { detached: true },
  );
  const supervisor = child.pid !== undefined ? linuxProcess(child.pid) : undefined;
  child.unref();
  const registered = await waitForLinuxRegistration(root, record.launchId, child, Date.now() + 30_000, (current) => {
    if (!supervisor || !sameProcessRecord(current.supervisor, supervisor)) {
      throw new Error('The Linux launch supervisor changed before handoff.');
    }
    for (const declared of claims) clearClaimChild(declared);
  });
  if (!registered) {
    if (supervisor) {
      try {
        await stopLinuxProcesses([supervisor], LINUX_SUPERVISOR_EXIT_MS, context);
      } catch {}
    }
    throw new Error(
      `Linux app ${record.product} did not register within 30s. See stim logs.${linuxDisplayHint(context.env)}`,
    );
  }
  return registered;
}
