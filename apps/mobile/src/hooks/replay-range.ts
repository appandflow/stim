import { useMacConnection } from '@/hooks/machines';
import { usePolledRequest } from '@/hooks/polled-request';
import type { DevicePlatform, Methods, ReplayRange } from '@/protocol/types';

const POLL_MS = 10_000;

export type ReplayRangeQuery =
  | { workspace: string; archive?: never; platform: DevicePlatform; slot?: string }
  | { archive: string; workspace?: never; platform: DevicePlatform; slot?: string };

export function useReplayRangeState(target: ReplayRangeQuery, enabled = true) {
  const { connection, state } = useMacConnection();
  const params: Methods['replay.range']['params'] | null =
    target.platform === 'macos' || target.platform === 'windows' || target.platform === 'linux'
      ? null
      : target.archive !== undefined
        ? { ...target, archive: target.archive, platform: target.platform }
        : { ...target, workspace: target.workspace, platform: target.platform };
  return usePolledRequest(connection, 'replay.range', params, {
    intervalMs: target.archive ? undefined : POLL_MS,
    active: enabled && state.kind === 'open' && params !== null,
  });
}

export function useReplayRange(target: ReplayRangeQuery): ReplayRange | null {
  return useReplayRangeState(target).data;
}
