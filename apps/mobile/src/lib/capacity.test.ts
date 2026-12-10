import fixture from '../../mock-server/fixtures/status.json';
import added from '../../mock-server/fixtures/capacity.json';

import { deviceHolderRows, loadView, slotMeters, testHolderRows } from '@/lib/capacity';
import type { StatusPayload } from '@/protocol/types';

const older = fixture.payload as StatusPayload;
const status = { ...fixture.payload, capacity: { ...fixture.payload.capacity, ...added.capacity } } as StatusPayload;
const capacityOf = (payload: StatusPayload) => {
  if (!payload.capacity) throw new Error('the capture has no capacity');
  return payload.capacity;
};
const capacity = capacityOf(status);
const devices = capacity.devices ?? { max: 0, inUse: 0, holders: [] };
const now = Date.parse(fixture.capturedAt);

describe('loadView', () => {
  it('tones the load by the state Stim reports', () => {
    const load = { cpus: 12, loadPerCore: 2.4, busyAt: 2, limit: null };
    expect(loadView({ ...load, state: 'free' })).toMatchObject({
      value: '2.4 per core',
      state: 'Free',
      tone: 'default',
    });
    expect(loadView({ ...load, state: 'busy' })).toMatchObject({ state: 'Busy', tone: 'warning' });
    expect(loadView({ ...load, state: 'holding' })).toMatchObject({ tone: 'error' });
  });

  it('reads a whole-number load per core', () => {
    expect(loadView({ cpus: 8, loadPerCore: 4, busyAt: 2, limit: null, state: 'busy' }).value).toBe('4 per core');
  });
});

describe('slotMeters', () => {
  it('shows a meter only for a cap that is set, full when every slot is held', () => {
    expect(slotMeters(capacityOf(older))).toEqual([]);
    expect(slotMeters(capacity)).toEqual([
      { kind: 'devices', label: 'Devices', value: '6 / 6', full: true, reason: null },
      { kind: 'ios', label: 'iOS simulators', value: '4 / 4', full: true, reason: null },
      { kind: 'android', label: 'Android emulators', value: '2 / 3', full: false, reason: null },
      { kind: 'builds', label: 'Builds', value: '2 / 2', full: true, reason: null },
    ]);
    expect(slotMeters({ ...capacity, devices: { ...devices, inUse: 5 } })[0]).toMatchObject({
      value: '5 / 6',
      full: false,
    });
  });

  it('shows a per-platform cap on its own, and an uncountable one as a question mark with the reason', () => {
    expect(
      slotMeters({
        ...capacity,
        devices: undefined,
        builds: undefined,
        platformDevices: { android: { max: 2, inUse: 1 } },
      }),
    ).toEqual([{ kind: 'android', label: 'Android emulators', value: '1 / 2', full: false, reason: null }]);
    expect(
      slotMeters({
        ...capacity,
        devices: undefined,
        builds: undefined,
        platformDevices: { ios: { max: 2, inUse: null, unknown: 'simctl did not answer' } },
      }),
    ).toEqual([{ kind: 'ios', label: 'iOS simulators', value: '? / 2', full: false, reason: 'simctl did not answer' }]);
  });

  it('shows an uncountable device total as a question mark with the reason', () => {
    const meters = slotMeters({
      ...capacity,
      devices: { max: 4, inUse: null, unknown: 'simctl did not answer', holders: [] },
    });
    expect(meters[0]).toEqual({
      kind: 'devices',
      label: 'Devices',
      value: '? / 4',
      full: false,
      reason: 'simctl did not answer',
    });
  });

  it('shows a tests meter after builds only while capacity.tests is present, marking it full at the cap', () => {
    const partial = slotMeters({
      ...capacity,
      devices: undefined,
      platformDevices: undefined,
      tests: { max: 2, inUse: 1, holders: [] },
    });
    expect(partial).toEqual([
      { kind: 'builds', label: 'Builds', value: '2 / 2', full: true, reason: null },
      { kind: 'tests', label: 'Tests', value: '1 / 2', full: false, reason: null },
    ]);
    const full = slotMeters({
      ...capacity,
      devices: undefined,
      platformDevices: undefined,
      builds: undefined,
      tests: { max: 2, inUse: 2, holders: [] },
    });
    expect(full).toEqual([{ kind: 'tests', label: 'Tests', value: '2 / 2', full: true, reason: null }]);
  });
});

describe('deviceHolderRows', () => {
  it('names the slot and the idle time of the device the workspace records, and flags an unrecorded device', () => {
    const rows = deviceHolderRows(capacity, status, now);
    expect(rows).toHaveLength(6);
    expect(rows[2]).toMatchObject({ platform: 'ios', title: 'wide-insets' });
    expect(rows[2]?.subtitle).toMatch(/^duo \u00B7 Idle /);
    expect(rows[5]).toMatchObject({
      title: 'stim-old-checkout (iPhone 17 27.0)',
      subtitle: 'Not recorded by a workspace',
    });
  });

  it('shows a booting device as booting', () => {
    const booting = {
      ...devices,
      holders: devices.holders.slice(0, 1).map((holder) => ({ ...holder, booting: true as const })),
    };
    expect(deviceHolderRows({ ...capacity, devices: booting }, status, now)[0]).toMatchObject({ subtitle: 'Booting' });
  });
});

describe('testHolderRows', () => {
  it('returns no rows when capacity.tests is absent', () => {
    expect(testHolderRows(capacity, status)).toEqual([]);
  });

  it('names local workspaces, offloaded clients, and unresolved claims with their slot number', () => {
    const rows = testHolderRows(
      {
        ...capacity,
        tests: {
          max: 4,
          inUse: 4,
          holders: [
            {
              slot: 0,
              workspace: '/Users/dev/Developer/tlon-apps/.worktrees/wide-insets/apps/tlon-mobile',
              client: null,
              since: '2026-09-25T04:22:27.012Z',
            },
            {
              slot: 1,
              workspace: '/Users/dev/Developer/other/.worktrees/unlisted-branch/apps/app',
              client: null,
              since: null,
            },
            {
              slot: 2,
              workspace: null,
              client: 'janics-macbook-pro',
              since: '2026-09-25T04:23:01.000Z',
            },
            {
              slot: 3,
              workspace: null,
              client: null,
              since: null,
              unresolved: true,
            },
          ],
        },
      },
      status,
    );
    expect(rows).toMatchObject([
      { platform: null, title: 'janic/wide-insets', subtitle: 'Slot 0' },
      { platform: null, title: 'unlisted-branch', subtitle: 'Slot 1' },
      { platform: null, title: 'Offloaded for janics-macbook-pro', subtitle: 'Slot 2' },
      { platform: null, title: 'Unresolved claim', subtitle: 'Slot 3' },
    ]);
  });

  it('resolves the deepest registered ancestor when stim test runs from a subdirectory', () => {
    const baseEnv = status.environments[0]!;
    const subStatus: StatusPayload = {
      ...status,
      environments: [
        { ...baseEnv, path: '/dev/my-app', checkout: '/dev/my-app', worktree: null },
        { ...baseEnv, path: '/dev/my-app/packages/core', checkout: '/dev/my-app/packages/core', worktree: null },
      ],
      unprovisionedWorktrees: [
        { path: '/dev/other/.worktrees/feat-rust', branch: 'feat/rust', repository: '/dev/other' },
      ],
    };
    const rows = testHolderRows(
      {
        ...capacity,
        tests: {
          max: 4,
          inUse: 4,
          holders: [
            { slot: 0, workspace: '/dev/my-app/tests', client: null, since: null },
            { slot: 1, workspace: '/dev/my-app/packages/core/src/', client: null, since: null },
            { slot: 2, workspace: '/dev/other/.worktrees/feat-rust/crates/cli', client: null, since: null },
            { slot: 3, workspace: '/dev/my-app-other/tests', client: null, since: null },
            { slot: 4, workspace: '/dev/my-app\\other/tests', client: null, since: null },
          ],
        },
      },
      subStatus,
    );
    expect(rows).toMatchObject([
      { title: 'my-app', subtitle: 'Slot 0' },
      { title: 'core', subtitle: 'Slot 1' },
      { title: 'feat/rust', subtitle: 'Slot 2' },
      { title: 'tests', subtitle: 'Slot 3' },
      { title: 'tests', subtitle: 'Slot 4' },
    ]);
  });
});
