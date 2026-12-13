import type { DevicePlatform } from '@/protocol/types';

export type WorkspaceFrameTargetInput = {
  workspace: string;
  archive?: never;
  platform: DevicePlatform;
  slot: string;
  physical?: boolean;
};

export type ArchiveFrameTargetInput = {
  archive: string;
  workspace?: never;
  platform: DevicePlatform;
  slot: string;
  physical?: false;
};

export type FrameTarget = WorkspaceFrameTargetInput | ArchiveFrameTargetInput;

/** The fields a subscription adds to a target; each hook passes the ones it asks the server for. */
export interface FrameOptions {
  fps?: number;
  maxEdge?: number;
  video?: readonly string[];
  startAt?: number | null;
  deviceFrame?: boolean;
  duoFrame?: boolean;
}

/**
 * The `frames.subscribe` params that name a device, and a key that changes when the device or any of the
 * requested options change. A hook adds its own options to `params`.
 */
export function frameTarget<P extends DevicePlatform>(
  target: WorkspaceFrameTargetInput & { platform: P },
  options?: FrameOptions,
): { key: string; params: { workspace: string; platform: P; slot: string; physical?: true } };
export function frameTarget<P extends DevicePlatform>(
  target: ArchiveFrameTargetInput & { platform: P },
  options?: FrameOptions,
): { key: string; params: { archive: string; platform: P; slot: string } };
export function frameTarget(
  target: FrameTarget,
  options?: FrameOptions,
): {
  key: string;
  params:
    | { workspace: string; platform: DevicePlatform; slot: string; physical?: true }
    | { archive: string; platform: DevicePlatform; slot: string };
};
export function frameTarget(target: FrameTarget, options: FrameOptions = {}) {
  const { workspace, archive, platform, slot, physical } = target;
  return {
    key: `${archive ? `archive:${archive}` : workspace}\n${platform}\n${slot}\n${physical ? 'physical' : ''}\n${options.fps}\n${options.maxEdge}\n${options.video?.join(',')}\n${options.startAt ?? ''}\n${options.deviceFrame ? 'frame' : ''}\n${options.duoFrame ? 'duo' : ''}`,
    params: archive ? { archive, platform, slot } : { workspace, platform, slot, ...(physical ? { physical } : {}) },
  };
}
