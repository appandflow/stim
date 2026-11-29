import type { DiscoveredReads } from './discovered-reads.ts';
import { hiddenEditHold } from './hidden-edits.ts';
import { runningFromReason } from './running-from.ts';

// @ref LLP 0004#removing-a-discovered-worktree -- registered rules plus processes, agent sessions and hidden edits
/**
 * What stops Stim removing a discovered linked worktree the registered-worktree rules already let go, or null: a process
 * running from it, an agent session in it, or a tracked file hidden from status. It holds at every pressure level.
 */
export async function discoveredRemovalHold(
  path: string,
  {
    main,
    reads,
    reduceOnly,
    signal,
  }: { main: string | null; reads: DiscoveredReads; reduceOnly: boolean; signal?: AbortSignal },
): Promise<string | null> {
  if (reduceOnly)
    return 'it was found in a tool folder or by the full scan, so Stim reduces its outputs and never removes it';
  if (!main) return 'its main checkout is unknown, so another tool may manage it';
  const sessions = await reads.sessions(path, Date.now());
  const running = runningFromReason(path, await reads.processes());
  const keep = [...sessions, ...(running ? [running] : [])];
  return keep.length ? keep.join('; ') : hiddenEditHold(path, signal);
}
