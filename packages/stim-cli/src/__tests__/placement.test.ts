import { busyBuildMachineRemedy } from '../build-placement.ts';
import {
  decideDevicePlacement,
  screenRemedy,
  type PlacementHere,
  type PlacementOffer,
  type PlacementProbe,
} from '../device-host/placement.ts';

const here: PlacementHere = {
  loadPerCore: 1.2,
  maxLoadPerCore: 2,
  memoryPressure: 'normal',
  devices: { count: 1, max: 3, queued: 0 },
  budgetRefusal: null,
};
const choice = {
  deviceType: 'iPhone 17 Pro',
  deviceTypeId: 'iphone',
  runtime: '27.0',
  runtimeId: 'ios27',
  architecture: 'arm64' as const,
};
const offered = (
  machine: string,
  load: number | null = 0.5,
  memory = 100,
  host: { maxLoadPerCore?: number; available?: number; declined?: string; memoryPressure?: string } = {},
): { machine: string; offer: PlacementOffer } => ({
  machine,
  offer: {
    platform: 'ios',
    choice,
    declined: host.declined ?? null,
    capacity: { available: host.available ?? 1 },
    resources: {
      loadPerCore: load,
      ...(host.maxLoadPerCore ? { maxLoadPerCore: host.maxLoadPerCore } : {}),
      memoryFreeBytes: memory,
      memoryPressure: host.memoryPressure ?? 'normal',
    },
  },
});
const full: PlacementHere = { ...here, devices: { count: 3, max: 3, queued: 0 } };
const decide = (local = here, offers: PlacementProbe[] = [offered('mini')], extra = {}) =>
  decideDevicePlacement({ platform: 'ios', here: local, offers, noWait: false, ...extra });

test('fallback includes every declined, incompatible, full, pressured and unreachable host', () => {
  const base = offered('base').offer;
  const offers: PlacementProbe[] = [
    { machine: 'declined', offer: { ...base, declined: 'All configured hosted device reservations are occupied' } },
    { machine: 'choice', offer: { ...base, choice: null } },
    { machine: 'full', offer: { ...base, capacity: { available: 0 } } },
    { machine: 'pressure', offer: { ...base, resources: { ...base.resources, memoryPressure: 'warning' } } },
    { machine: 'wrong-platform', offer: { ...base, platform: 'android' } },
    { machine: 'offline', failure: 'unreachable' },
  ];
  const result = decide(full, offers);
  expect(result).toMatchObject({
    kind: 'local',
    reason: expect.stringContaining('waiting locally'),
    skipped: offers.map((each) => ({ machine: each.machine, reason: expect.any(String) })),
  });
  expect(result.skipped[0]?.reason).toBe('declined: All configured hosted device reservations are occupied');
  expect(result.skipped.map((each) => each.code)).toEqual([
    'declined',
    'no-matching-device',
    'no-capacity',
    'memory',
    'no-matching-device',
    'unreachable',
  ]);
  expect(result.code).toBe('no-host-admits');
});

describe('remote and remote-only placement', () => {
  const place = (placement: 'auto' | 'remote' | 'remote-only', local = here, offers = [offered('mini')], extra = {}) =>
    decide(local, offers, { placement, ...extra });

  it('remote places on a host although this machine has room, where auto stays local', () => {
    expect(place('auto').kind).toBe('local');
    expect(place('remote')).toMatchObject({
      kind: 'host',
      code: 'placed',
      machines: [{ machine: 'mini', reason: expect.stringContaining('remote tries remote machines first') }],
    });
    expect(place('remote', { ...here, devices: { count: null, max: 3, queued: 0 } }).kind).toBe('host');
  });
});

describe('a hosting Mac that cannot show an app', () => {
  const mac = (machine: string, screen: PlacementOffer['screen']): PlacementProbe => {
    const { offer } = offered(machine);
    const arm64 = { architecture: 'arm64' as const, macosVersion: '27.0' };
    return { machine, offer: { ...offer, platform: 'macos', choice: arm64, ...(screen ? { screen } : {}) } };
  };
  const locked = mac('locked', { screenLocked: true, hasDisplay: true });
  const dark = mac('dark', { screenLocked: false, hasDisplay: false });
  const place = (placement: 'auto' | 'remote' | 'remote-only', offers: PlacementProbe[]) =>
    decideDevicePlacement({ platform: 'macos', here: full, offers, noWait: false, placement });

  it.each(['auto', 'remote', 'remote-only'] as const)('%s skips it for a Mac that can', (placement) => {
    const ready = mac('ready', { screenLocked: false, hasDisplay: true });
    expect(place(placement, [locked, dark, ready])).toMatchObject({
      kind: 'host',
      machines: [{ machine: 'ready' }],
      skipped: [
        { machine: 'locked', code: 'screen-locked' },
        { machine: 'dark', code: 'no-display' },
      ],
    });
  });

  it.each([
    ['an older stim-server that reports nothing', undefined],
    ['a Mac that could not tell', { screenLocked: null, hasDisplay: null }],
  ])('still takes %s', (_name, screen) => {
    expect(place('remote-only', [mac('mini', screen)])).toMatchObject({
      kind: 'host',
      machines: [{ machine: 'mini' }],
    });
  });

  it('refuses remote-only without waiting for a slot, and names each Mac to unlock or wake', () => {
    const refused = place('remote-only', [locked, dark]);
    expect(refused.kind).toBe('refused');
    expect(refused).not.toHaveProperty('hostsFull');
    expect(screenRemedy(refused.skipped)).toMatch(/unlock the screen of locked\..*display on dark\./);
    expect(screenRemedy([{ machine: 'mini', code: 'no-capacity' }])).toBeNull();
  });

  it('keeps taking simulators', () => {
    const { offer } = offered('mini');
    const screen = { screenLocked: true, hasDisplay: false };
    expect(decide(full, [{ machine: 'mini', offer: { ...offer, screen } }]).kind).toBe('host');
  });
});

test('treats future build refusal reasons like an absent reason', () => {
  const candidate = { machine: 'mini', code: 'busy', msg: 'Unavailable' };
  const future = JSON.parse('{"refusalReason":"quota"}');
  expect(busyBuildMachineRemedy('mini', [{ ...candidate, ...future }])).toBe(
    busyBuildMachineRemedy('mini', [candidate]),
  );
  expect(busyBuildMachineRemedy('mini', [], future.refusalReason)).toBeUndefined();
});
