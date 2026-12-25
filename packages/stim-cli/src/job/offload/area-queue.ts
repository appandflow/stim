import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { areaWaitRoot } from '@stim-cli/server/build';
import { withDirLock } from '@stim-cli/core';
import { inspectClaimSet, releaseClaim, type ClaimHandle } from '@stim-cli/core/ownership-claim';
import { liveWaiters, takeWaitTicket } from '../../engine/wait-queue.ts';

// @ref LLP 0009#placement-and-fallback -- one queue across the worker's per-connection job processes
export function areaQueue(clientDir: string, repo: string, kind: 'test' | 'build') {
  const area = join(clientDir, 'repos', repo);
  const queue = { root: areaWaitRoot(clientDir, repo), label: 'checkout wait' };
  const dir = dirname(queue.root);
  let ticket: ClaimHandle | undefined;
  let waited = false;
  function blocker() {
    const claims = inspectClaimSet(area + '.claims', { label: 'checkout' });
    const holder = claims.exclusive ?? claims.shared[0];
    if (holder) return `${holder.details.kind === 'test' ? 'test' : 'build'} job (pid ${holder.owner.pid})`;
    const first = liveWaiters(queue)[0];
    return first && first.claimId !== ticket?.claimId ? `${first.details.kind} job (pid ${first.owner.pid})` : null;
  }
  return {
    offer(): 'busy' | 'warm' | 'cold' {
      waited = Boolean(blocker());
      return waited ? 'busy' : existsSync(join(area, 'src')) ? 'warm' : 'cold';
    },
    /** What the run waits for, null once it may start; `refused` when it can run elsewhere instead of waiting for room. */
    poll(slot: boolean, capacity: () => string | null): { waiting: string | null } | { refused: string } {
      ticket ??= withDirLock(join(dir, 'order.lock'), () => takeWaitTicket(queue, { kind }, liveWaiters(queue)), {
        ensureParent: () => mkdirSync(dir, { recursive: true }),
      });
      const running = blocker();
      if (running) waited = true;
      if (running) return { waiting: `${running} for this checkout` };
      const full = capacity();
      return full === null || waited || slot ? { waiting: full } : { refused: full };
    },
    close(): void {
      if (ticket) releaseClaim(ticket);
      ticket = undefined;
    },
  };
}
