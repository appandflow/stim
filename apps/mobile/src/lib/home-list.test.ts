import captured from '../../mock-server/fixtures/status.json';
import { mergeArchives, mergeWorkspaces } from '@/lib/home';
import { worktreeApps } from '@/lib/worktree-page';
import type { StatusPayload } from '@/protocol/types';
import vectors from '../../../desktop/Tests/StimKitTests/Fixtures/workspace-row-vectors.json';

import type { HomeItem, HomeWorktree } from '@/lib/home';
import {
  checkoutProjects,
  homeSections,
  rowDevices,
  rowHosts,
  rowLabel,
  rowProblems,
  rowStatus,
} from '@/lib/home-list';
import type { BuildReport, DeviceActivity, EnvironmentState, SimState } from '@/protocol/types';

const NOW = Date.parse('2026-09-30T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;

const env = (path: string, extra: Partial<EnvironmentState> = {}): EnvironmentState => ({
  path,
  live: false,
  memoryMb: 0,
  warnings: [],
  ...extra,
});
const item = (project: string, title: string, e: EnvironmentState, inCheckout: string | null = null): HomeItem => ({
  key: `mac\n${e.path}`,
  macId: 'mac',
  macName: 'Mac mini',
  project,
  title,
  inCheckout,
  env: e,
});
const driven = (tool: string, sinceMs: number): DeviceActivity => ({
  state: 'driven',
  driver: { tool, pid: 1, since: ago(sinceMs) },
  basis: [],
});
const booted = (activity?: DeviceActivity) => ({ name: 'sim', udid: 'u', owned: true, state: 'Booted', activity });
const build = (extra: Partial<BuildReport> = {}): BuildReport =>
  ({
    platform: 'ios',
    slot: 'default',
    state: 'running',
    phase: 'compile',
    startedAt: ago(MIN),
    phaseStartedAt: ago(MIN / 2),
    outcome: 'cold',
    expectedMs: null,
    expectedPhaseMs: null,
    basis: 0,
    ...extra,
  }) as BuildReport;

describe('homeSections', () => {
  const rows = [
    item('z-live', 'z-old', env('/z/old', { live: true, phaseSince: ago(5 * MIN) })),
    item('z-live', 'a-live', env('/z/a', { live: true, phaseSince: ago(10 * MIN) })),
    item('z-live', 'linked', env('/z/linked/a', { worktree: { path: '/z/linked' }, phaseSince: ago(20 * MIN) })),
    item('z-live', 'linked', env('/z/linked/b', { worktree: { path: '/z/linked' }, phaseSince: ago(2 * MIN) })),
    item('z-live', 'z-idle', env('/z/idle', { phaseSince: ago(3 * MIN) })),
    item('z-live', 'a-null', env('/z/null')),
    { ...item('z-live', 'a-null', env('/other/null')), macName: 'Another Mac' },
    {
      key: 'source',
      macId: 'mac',
      macName: 'Mac mini',
      project: 'z-live',
      title: 'b-source',
      facts: { path: '/source' },
    } satisfies HomeWorktree,
    item('a-live', 'live', env('/a/live', { live: true, phaseSince: ago(4 * MIN) })),
    item('a-idle', 'idle', env('/a/idle', { phaseSince: ago(6 * MIN) })),
    item('z-idle', 'idle', env('/zi/idle', { phaseSince: ago(MIN) })),
    item('b-tie', 'idle', env('/b/idle', { phaseSince: ago(MIN) })),
    item('a-none', 'idle', env('/none')),
  ];

  it('sorts recent repos and live/idle rows by newest activity, using all checkout apps and putting missing activity last', () => {
    const sections = homeSections(rows, 'recent');
    expect(sections.map((section) => section.project)).toEqual([
      'z-live',
      'a-live',
      'b-tie',
      'z-idle',
      'a-idle',
      'a-none',
    ]);
    expect(sections[0].data.map((row) => row.title)).toEqual([
      'z-old',
      'a-live',
      'linked',
      'z-idle',
      'a-null',
      'a-null',
      'b-source',
    ]);
    expect(sections[0].data[4]).toMatchObject({ apps: [{ macName: 'Another Mac' }] });
  });

  it('keeps name sorting independent of activity, with live repos and rows first and title/machine ties unchanged', () => {
    const sections = homeSections(rows, 'name');
    expect(sections.map((section) => section.project)).toEqual([
      'a-live',
      'z-live',
      'a-idle',
      'a-none',
      'b-tie',
      'z-idle',
    ]);
    expect(sections[1].data.map((row) => row.title)).toEqual([
      'a-live',
      'z-old',
      'a-null',
      'a-null',
      'b-source',
      'linked',
      'z-idle',
    ]);
    expect(sections[1].data[2]).toMatchObject({ apps: [{ macName: 'Another Mac' }] });
  });

  it('counts source-only rows as idle and puts live repos and rows before idle apps and worktrees', () => {
    const sections = homeSections(
      [
        item('alpha', 'a-idle', env('/alpha/1')),
        item('beta', 'b-idle', env('/beta/1')),
        {
          key: 'source',
          macId: 'mac',
          macName: 'Mac mini',
          project: 'beta',
          title: 'b-first-source',
          facts: { path: '/beta/source' },
        } satisfies HomeWorktree,
        {
          key: 'only-source',
          macId: 'mac',
          macName: 'Mac mini',
          project: 'delta',
          title: 'd-source',
          facts: { path: '/delta/source' },
        } satisfies HomeWorktree,
        item('beta', 'b-live', env('/beta/2', { live: true })),
        item('beta', 'b-warming', env('/beta/3', { phase: 'warming' })),
        item('gamma', 'g-live', env('/gamma/1', { live: true })),
      ],
      'name',
    );
    expect(sections.map((s) => [s.project, s.live, s.idle, s.data.map((i) => i.title)])).toEqual([
      ['beta', 2, 2, ['b-live', 'b-warming', 'b-first-source', 'b-idle']],
      ['gamma', 1, 0, ['g-live']],
      ['alpha', 0, 1, ['a-idle']],
      ['delta', 0, 1, ['d-source']],
    ]);
  });
});

describe('monorepo workspace grouping', () => {
  const linked = (path: string, checkout: string, extra: Partial<EnvironmentState> = {}) =>
    env(path, { worktree: { path: checkout, repository: '/repo', branch: 'feat/shared' }, ...extra });

  it('shows a linked checkout once with each app route and counts its workspace once', () => {
    const mobile = item(
      'repo',
      'feat/shared',
      linked('/checkout/apps/mobile', '/checkout', { phase: 'ready' }),
      'apps/mobile',
    );
    const desktop = item(
      'repo',
      'feat/shared',
      linked('/checkout/apps/desktop', '/checkout', { live: true }),
      'apps/desktop',
    );
    const sections = homeSections([mobile, desktop]);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ live: 1, idle: 0 });
    expect(sections[0].data).toHaveLength(1);
    expect(sections[0].data[0]).toMatchObject({ apps: [desktop, mobile] });
  });

  it('groups primary checkout apps using server identity while retaining each app route', () => {
    const primary = [
      env('/repo/apps/mobile', { checkout: '/repo' }),
      env('/repo/apps/desktop', { checkout: '/repo', live: true }),
    ];
    const items = mergeWorkspaces([
      {
        id: 'mac',
        name: 'Mac',
        status: {
          environments: primary,
          capacity: captured.payload.capacity,
          deviceLeases: [],
          unprovisionedWorktrees: [],
          simctlAvailable: true,
          machine: null,
        },
      },
    ]);
    expect(items.map((app) => [app.project, app.title, app.inCheckout])).toEqual([
      ['repo', 'repo', 'apps/mobile'],
      ['repo', 'repo', 'apps/desktop'],
    ]);
    const sections = homeSections(items);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ project: 'repo', live: 1, idle: 0 });
    expect(sections[0].data).toHaveLength(1);
    expect(sections[0].data[0]).toMatchObject({ apps: [items[1], items[0]] });
    expect(worktreeApps('/repo/apps/mobile', primary)).toEqual([primary[1], primary[0]]);
  });

  it('keeps other checkouts, machines and unknown checkout identities separate', () => {
    const first = item('repo', 'feat/shared', linked('/one/apps/mobile', '/one'), 'apps/mobile');
    const anotherCheckout = item('repo', 'feat/shared', linked('/two/apps/mobile', '/two'), 'apps/mobile');
    const anotherMac = { ...first, key: 'other\n/one/apps/mobile', macId: 'other' };
    const primary = item('repo', 'repo', env('/repo/apps/mobile', { checkout: '/repo' }));
    const noIdentity = item('repo', 'feat/shared', env('/one'));
    const oldNested = item('repo', 'feat/shared', env('/one/apps/desktop'), 'apps/desktop');
    const nested = item('repo', 'feat/shared', linked('/one/nested/app', '/one/nested'), 'app');
    expect(
      homeSections([first, anotherCheckout, anotherMac, primary, noIdentity, oldNested, nested])[0].data,
    ).toHaveLength(7);
  });
});

describe('checkoutProjects', () => {
  it('names only repos whose workspaces sit in different folders', () => {
    const projects = checkoutProjects([
      item('mono', 'a', env('/m/a'), 'apps/mobile'),
      item('mono', 'b', env('/m/b'), 'apps/web'),
      item('app', 'c', env('/a/c'), 'apps/mobile'),
      item('app', 'd', env('/a/d'), 'apps/mobile'),
    ]);
    expect([...projects]).toEqual(['mono']);
  });
});

describe('rowStatus', () => {
  it('reads Last seen for a machine that is not connected, whatever the stale status says', () => {
    const e = env('/w', { live: true, build: build() });
    expect(rowStatus(e, NOW, { lastSeenAt: NOW - 3 * MIN })).toMatchObject({
      kind: 'offline',
      text: 'Last seen 3m ago',
    });
    expect(rowStatus(e, NOW, { lastSeenAt: null }).text).toBe('Offline');
  });
});

const vectorNow = Date.parse(vectors.now);

describe('workspace row vectors', () => {
  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const e = c.workspace as unknown as EnvironmentState;
    const { kind, text, label, tone } = rowStatus(e, vectorNow, null);
    expect({ kind, text, label, tone }).toEqual(c.status);
    expect(rowProblems(e, vectorNow)).toEqual(c.problems);
    expect(rowDevices(e, vectorNow)).toEqual(c.devices);
  });
});

const hostedSim = (machine: string, extra: Partial<SimState> = {}): SimState => ({
  udid: '',
  name: 'stim-hosted (iPhone 18 27.0)',
  owned: false,
  state: 'ready',
  host: {
    machine,
    session: 's',
    selected: machine,
    agent: { driver: 'none', setting: 'hosting.agentDriver' },
    device: { name: 'iPhone 18', runtime: 'iOS 27.0' },
  },
  ...extra,
});
const offloaded = (host: string) =>
  build({ phase: 'pods', placement: { host, phase: 'pods', startedAt: ago(MIN), phaseStartedAt: ago(MIN / 2) } });

describe('rowHosts', () => {
  it('names the machine of an offloaded build and of running hosted devices, each once, without the default port', () => {
    const e = env('/w', {
      live: true,
      build: offloaded('mini-a-2:7443'),
      ios: hostedSim('mini-a-2:7443'),
      slots: [{ slot: 'ipad', ios: hostedSim('mini-a:7443') }],
    });
    expect(rowHosts(e)).toEqual({ build: 'mini-a-2', devices: ['mini-a-2', 'mini-a'] });
  });

  it('names nothing for work that runs on the reporting machine, or for a hosted device that is not ready', () => {
    const e = env('/w', {
      live: true,
      build: build(),
      ios: booted(),
      slots: [{ slot: 'ipad', ios: hostedSim('mini-a-2:7443', { state: 'stopped' }) }],
    });
    expect(rowHosts(e)).toEqual({ build: null, devices: [] });
  });
});

describe('rowLabel', () => {
  it('speaks where an offloaded build and a hosted device run', () => {
    const e = env('/w', {
      live: true,
      build: offloaded('mini-a-2:7443'),
      ios: hostedSim('mini-a-2:7443', { activity: driven('Claude Code', 5 * MIN) }),
    });
    expect(
      rowLabel({
        item: item('stim', 'feat/x', e),
        now: NOW,
        status: rowStatus(e, NOW, null),
        problems: [],
        sessions: [],
        folder: false,
        showsMachine: false,
      }),
    ).toBe(
      'feat/x, Building iOS on mini-a-2, pods, 1 minute elapsed, Cold build, iOS on mini-a-2, driven by Claude Code for 5 minutes',
    );
  });

  it('speaks the state, errors, build step and driven devices, and the machine only when it tells rows apart', () => {
    const e = env('/w', {
      live: true,
      build: build({ detail: { step: 'compile', unit: 'targets', done: 97, total: 214 } } as Partial<BuildReport>),
      ios: booted(driven('agent-device', 5 * MIN)),
      logs: { dir: '/l', errorsSinceMarker: 2 },
    });
    const row = item('stim', 'feat/x', e);
    const status = rowStatus(e, NOW, null);
    const problems = rowProblems(e, NOW);
    const label = (showsMachine: boolean) =>
      rowLabel({ item: row, now: NOW, status, problems, sessions: [], folder: false, showsMachine });
    expect(label(false)).toBe(
      'feat/x, Building iOS, compile, 1 minute elapsed, Cold build, 97 of 214 targets, 2 errors, iOS, driven by agent-device for 5 minutes',
    );
    expect(label(true)).toMatch(/, on Mac mini$/);
  });

  it('speaks a driven workspace once, through its devices, with their slots', () => {
    const e = env('/w', {
      live: true,
      ios: booted(driven('agent-device', 5 * MIN)),
      slots: [{ slot: 'ipad', ios: booted() }],
    });
    const row = item('stim', 'feat/z', e);
    const status = rowStatus(e, NOW, null);
    expect(
      rowLabel({ item: row, now: NOW, status, problems: [], sessions: [], folder: false, showsMachine: false }),
    ).toBe('feat/z, iOS, driven by agent-device for 5 minutes, iOS slot ipad running');
  });

  it('speaks the warming step and remote EAS sessions', () => {
    const e = env('/w', { remoteDevices: [{}, {}] } as Partial<EnvironmentState>);
    const status = rowStatus(e, NOW, null);
    const row = item('stim', 'feat/y', e);
    expect(
      rowLabel({ item: row, now: NOW, status, problems: [], sessions: [], folder: false, showsMachine: false }),
    ).toBe('feat/y, Running, 2 EAS sessions');
    const warming = env('/w', { phase: 'warming', warmStep: 'copy' });
    expect(
      rowLabel({
        item: item('stim', 'feat/y', warming),
        now: NOW,
        status: rowStatus(warming, NOW, null),
        problems: [],
        sessions: [],
        folder: false,
        showsMachine: false,
      }),
    ).toBe('feat/y, Warming, Copying ignored files');
  });
});

it.each(['recent', 'name'] as const)(
  'groups archived rows by project in removal order without counting them as live or idle (%s)',
  (sort) => {
    const archives = mergeArchives([{ id: 'mac', name: 'Mac', status: captured.payload as StatusPayload }]);
    const sections = homeSections(archives, sort);
    const rows = [
      ['stim', 0, 0],
      ['app-b', 0, 0],
    ];
    expect(sections.map((section) => [section.project, section.live, section.idle])).toEqual(
      sort === 'name' ? rows.reverse() : rows,
    );
    const stim = sections.find((section) => section.project === 'stim')!;
    expect(stim.data.map((entry) => entry.title)).toEqual(['feat/archived-workspaces', 'feat/phone-list']);
    expect(stim.data.every((entry) => 'apps' in entry && entry.apps.every((app) => 'archive' in app))).toBe(true);
  },
);
