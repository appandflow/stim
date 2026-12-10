import { t } from '@lingui/core/macro';

import type { Tone } from '@/design/tone';
import { activityBadge } from '@/lib/format';
import { workspaceTitleAt } from '@/lib/workspace-names';
import { devicesOf } from '@/lib/workspaces';
import type { StatusPayload } from '@/protocol/types';

type Capacity = NonNullable<StatusPayload['capacity']>;

export interface LoadView {
  value: string;
  state: string;
  tone: Tone;
}

/** The 5-minute load per core, with the state Stim placed it in. */
export function loadView(load: NonNullable<Capacity['load']>): LoadView {
  const { loadPerCore } = load;
  const value = t`${loadPerCore} per core`;
  switch (load.state) {
    case 'free':
      return { value, state: t`Free`, tone: 'default' };
    case 'busy':
      return { value, state: t`Busy`, tone: 'warning' };
    case 'holding':
      return { value, state: t`Holding new builds`, tone: 'error' };
  }
}

export interface Meter {
  kind: 'devices' | 'ios' | 'android' | 'builds' | 'tests';
  label: string;
  value: string;
  full: boolean;
  /** Why the count is unknown, for a device meter that could not count. */
  reason: string | null;
}

/** The device, per-platform device, build and test slot meters; each is present only while reported. */
export function slotMeters(capacity: Capacity): Meter[] {
  const meters: Meter[] = [];
  const { devices, builds, tests, platformDevices } = capacity;
  if (devices) {
    const used = devices.inUse ?? '?';
    meters.push({
      kind: 'devices',
      label: t`Devices`,
      value: `${used} / ${devices.max}`,
      full: devices.inUse !== null && devices.inUse >= devices.max,
      reason: devices.inUse === null ? (devices.unknown ?? null) : null,
    });
  }
  for (const [kind, label, slots] of [
    ['ios', t`iOS simulators`, platformDevices?.ios],
    ['android', t`Android emulators`, platformDevices?.android],
  ] as const) {
    if (!slots) continue;
    meters.push({
      kind,
      label,
      value: `${slots.inUse ?? '?'} / ${slots.max}`,
      full: slots.inUse !== null && slots.inUse >= slots.max,
      reason: slots.inUse === null ? (slots.unknown ?? null) : null,
    });
  }
  if (builds) {
    meters.push({
      kind: 'builds',
      label: t`Builds`,
      value: `${builds.inUse} / ${builds.max}`,
      full: builds.inUse >= builds.max,
      reason: null,
    });
  }
  if (tests) {
    meters.push({
      kind: 'tests',
      label: t`Tests`,
      value: `${tests.inUse} / ${tests.max}`,
      full: tests.inUse >= tests.max,
      reason: null,
    });
  }
  return meters;
}

export interface SlotHolderRow {
  key: string;
  platform: 'ios' | 'android' | null;
  title: string;
  subtitle: string;
}

/** The devices holding the device slots, with the idle time of the device each workspace records for the slot. */
export function deviceHolderRows(capacity: Capacity, status: StatusPayload, now: number): SlotHolderRow[] {
  return (capacity.devices?.holders ?? []).map((holder, index) => {
    const env = holder.workspace ? status.environments.find((e) => e.path === holder.workspace) : undefined;
    const device = env
      ? devicesOf(env).find((d) => d.platform === holder.platform && d.slot === (holder.slot ?? 'default'))
      : undefined;
    const idle = activityBadge(device?.activity, now)?.text ?? null;
    const slot = holder.slot && holder.slot !== 'default' ? holder.slot : null;
    return {
      key: `${holder.platform}\n${holder.workspace ?? ''}\n${holder.slot ?? ''}\n${holder.label}\n${index}`,
      platform: holder.platform,
      title: holder.label,
      subtitle: [slot, holder.booting ? t`Booting` : idle, holder.workspace ? null : t`Not recorded by a workspace`]
        .filter(Boolean)
        .join(' \u00B7 '),
    };
  });
}

function isWindowsPath(path: string): boolean {
  return path.startsWith('\\\\') || /^[A-Za-z]:/.test(path);
}

function trimTrailingSeparators(path: string): string {
  const windows = isWindowsPath(path);
  const minLength = windows && !path.startsWith('\\\\') && path.length >= 3 ? 3 : 1;
  let end = path.length;
  while (end > minLength && (path[end - 1] === '/' || (windows && path[end - 1] === '\\'))) end -= 1;
  return path.slice(0, end);
}

function pathMatchesOrContains(path: string, ancestor: string): boolean {
  if (!ancestor) return false;
  if (path === ancestor) return true;
  if (ancestor === '/') return path.startsWith('/');
  if (isWindowsPath(ancestor)) {
    if (ancestor.endsWith('\\') || ancestor.endsWith('/')) return path.startsWith(ancestor);
    return path.startsWith(`${ancestor}\\`) || path.startsWith(`${ancestor}/`);
  }
  return path.startsWith(`${ancestor}/`);
}

function testWorkspaceTitle(path: string, status: StatusPayload): string {
  const target = trimTrailingSeparators(path);
  let bestPath: string | null = null;
  let bestLength = -1;
  let bestBranch: string | null = null;
  for (const env of status.environments) {
    const normalized = trimTrailingSeparators(env.path);
    if (pathMatchesOrContains(target, normalized) && normalized.length > bestLength) {
      bestPath = env.path;
      bestLength = normalized.length;
      bestBranch = null;
    }
  }
  for (const worktree of status.unprovisionedWorktrees ?? []) {
    const normalized = trimTrailingSeparators(worktree.path);
    if (pathMatchesOrContains(target, normalized) && normalized.length > bestLength) {
      bestPath = worktree.path;
      bestLength = normalized.length;
      bestBranch = worktree.branch ?? null;
    }
  }
  if (bestBranch) return bestBranch;
  return workspaceTitleAt(bestPath ?? path, status);
}

/** The runs holding active test slots: a local workspace, an offloaded client, or an unresolved claim. */
export function testHolderRows(capacity: Capacity, status: StatusPayload): SlotHolderRow[] {
  return (capacity.tests?.holders ?? []).map((holder, index) => {
    const { client, slot } = holder;
    const title = holder.workspace
      ? testWorkspaceTitle(holder.workspace, status)
      : client
        ? t`Offloaded for ${client}`
        : t`Unresolved claim`;
    return {
      key: `${slot}\n${holder.workspace ?? ''}\n${client ?? ''}\n${index}`,
      platform: null,
      title,
      subtitle: t`Slot ${slot}`,
    };
  });
}
