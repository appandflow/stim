import 'react-native-unistyles/mocks';

import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { fireEvent, render, within } from '@testing-library/react-native';

import '@/design/unistyles';

import mockCaptured from '../../mock-server/fixtures/status.json';
import mockArchiveDetails from '../../mock-server/fixtures/archive-details.json';
import type { ArchiveDetailResult, EnvironmentState } from '@/protocol/types';
import type { ArchivedWorkspace } from '@/lib/archived';

import { WorkspaceDetail } from './workspace-detail';

let mockEnvironments: EnvironmentState[] = [];
let mockArchivesPending = false;
let mockArchives: ArchivedWorkspace[] = mockCaptured.payload.archived as ArchivedWorkspace[];
const mockPush = jest.fn();
let mockDetail: { data: ArchiveDetailResult | null; error: Error | null };
const mockConnection = { request: jest.fn() };
beforeEach(() => {
  mockArchivesPending = false;
  mockDetail = { data: mockArchiveDetails['stim--archive-1'] as ArchiveDetailResult, error: null };
  mockConnection.request.mockReset();
  mockArchives = mockCaptured.payload.archived as ArchivedWorkspace[];
  mockActions = { available: null, pending: null };
});
jest.mock('expo-router', () => {
  const { View, Text } = jest.requireActual('react-native');
  const Toolbar = Object.assign(View, { Menu: View, MenuAction: Text });
  return {
    Stack: { Screen: () => null, Toolbar },
    useRouter: () => ({ push: mockPush }),
    useIsFocused: () => true,
    useNavigation: () => ({ addListener: () => () => {}, canGoBack: () => true }),
  };
});
jest.mock('@/hooks/machines', () => ({
  useArchives: () => mockArchivesPending,
  useArchivesPending: () => mockArchivesPending,
  useHasCurrentStatus: () => true,
  useMacConnection: () => ({
    mac: { id: 'mac', name: 'Mac' },
    state: { kind: 'open', hostCapabilities: [] },
    home: null,
    connection: mockConnection,
  }),
  useHasStatus: () => true,
  useMachineStatus: () => ({ environments: mockEnvironments, archived: mockArchives }),
  useWorkspace: (_id: string, path: string) => ({
    env: mockEnvironments.find((env) => env.path === path),
    title: 'feat/unified',
    project: 'stim',
    inCheckout: 'apps/mobile',
  }),
}));
jest.mock('@/hooks/archive-detail', () => ({
  useArchiveDetail: () => mockDetail,
}));
jest.mock('@/hooks/app-foreground', () => ({ useAppForeground: () => true }));
jest.mock('@/hooks/header-inset', () => ({ useHeaderInset: () => 0 }));
jest.mock('@/hooks/build-plans', () => ({ useWorkspaceBuildPlans: () => () => undefined }));
let mockActions: { available: string[] | null; pending: null; run?: jest.Mock } = { available: null, pending: null };
jest.mock('@/hooks/workspace-actions', () => ({ useAction: () => mockActions }));
jest.mock('@/hooks/recents', () => ({ useRecents: () => ({ touch: () => {} }) }));
jest.mock('@/hooks/screen-reader', () => ({ useAnnounce: () => {} }));
jest.mock('@/hooks/use-now', () => ({ useNow: () => Date.parse('2026-10-05T12:00:00Z') }));
jest.mock('@/hooks/frames', () => ({ useFrame: () => ({ frame: null }) }));
jest.mock('@/hooks/device-zoom', () => ({ useZoomedAway: () => false, zoomKey: () => '' }));
jest.mock('@/hooks/workspace-logs', () => ({ useAgentActions: () => [], useBuildOutput: () => [] }));
jest.mock('@/components/lists', () => ({
  ScrollView: jest.requireActual<typeof import('react-native')>('react-native').ScrollView,
}));
jest.mock('@/components/action-toast', () => ({ ActionToast: () => null }));
jest.mock('@/components/connection-banner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/components/header-title', () => ({ HeaderTitle: () => null }));
jest.mock('@/components/read-only', () => ({ readOnlyReason: () => '' }));
jest.mock('@/components/build-progress', () => ({ PhaseBar: () => null }));
jest.mock('@/components/stim-build-animation', () => ({ StimBuildAnimation: () => null }));
jest.mock('@/components/agent-sessions', () => ({ AgentSessionLine: () => null }));
jest.mock('@/components/text', () => ({
  Text: jest.requireActual<typeof import('react-native')>('react-native').Text,
}));
jest.mock('@/components/touch', () => ({
  Touch: jest.requireActual<typeof import('react-native')>('react-native').Pressable,
}));
jest.mock('@/components/icon', () => ({ Icon: () => null }));
jest.mock('@/components/platform-glyph', () => ({
  PlatformGlyph: ({ platform }: { platform: string }) => {
    const { Text } = jest.requireActual('react-native');
    return <Text>{platform}</Text>;
  },
}));

function mobile(folder = 'mobile'): EnvironmentState {
  return {
    path: `/checkout/apps/${folder}`,
    live: true,
    memoryMb: 0,
    warnings: [],
    worktree: { path: '/checkout', branch: 'feat/unified' },
    ios: { udid: folder, name: 'iPhone', state: 'Booted', owned: true },
    android: { serial: 'emulator-1', name: 'Pixel', state: 'detected', owned: true, physical: false },
    lastBuilds: {
      ios: {
        platform: 'ios',
        status: 'ok',
        cacheHit: 'local',
        cacheSkipped: false,
        durationMs: 33000,
        startedAt: '2026-10-05T11:00:00Z',
        finishedAt: '2026-10-05T11:01:02Z',
        fingerprint: 'abc',
      },
      android: {
        platform: 'android',
        status: 'ok',
        cacheHit: false,
        cacheSkipped: false,
        durationMs: 62000,
        startedAt: '2026-10-05T11:00:00Z',
        finishedAt: '2026-10-05T11:01:02Z',
        fingerprint: 'abc',
      },
    },
  };
}
function desktop(): EnvironmentState {
  return {
    path: '/checkout/apps/desktop',
    live: true,
    memoryMb: 0,
    warnings: [],
    worktree: { path: '/checkout', branch: 'feat/unified' },
    macos: {
      launchId: 'desktop',
      arguments: [],
      product: 'Stim',
      bundle: '/Stim.app',
      bundleId: 'com.stim',
      executable: '/Stim',
      state: 'running',
      build: { state: 'ok', startedAt: '2026-10-05T11:00:00Z', durationMs: 4000 },
    },
  };
}
const body = (path = '/checkout/apps/mobile') => (
  <I18nProvider i18n={i18n}>
    <WorkspaceDetail path={path} />
  </I18nProvider>
);

it('keeps a single app Build card and devices free of project text', async () => {
  mockEnvironments = [mobile()];
  const screen = await render(body());
  const build = screen.getByLabelText('Build: iOS last build 0:33, hit, Android last build 1:02, cold');
  expect(within(build).getByText('ios')).toBeTruthy();
  expect(within(build).getByText('android')).toBeTruthy();
  expect(within(build).getByText('0:33 hit')).toBeTruthy();
  expect(within(build).getByText('1:02 cold')).toBeTruthy();
  expect(screen.queryAllByTestId('project-subtitle')).toHaveLength(0);
});

it('unions native and macOS builds into one card without project text', async () => {
  mockEnvironments = [mobile(), desktop()];
  const screen = await render(body());
  const builds = screen.getAllByLabelText(/^Build:/);
  expect(builds).toHaveLength(1);
  for (const platform of ['ios', 'android', 'macos']) expect(within(builds[0]).getByText(platform)).toBeTruthy();
  expect(within(builds[0]).getByText(/^Built /)).toBeTruthy();
  expect(screen.queryAllByTestId('project-subtitle')).toHaveLength(0);
  await fireEvent.press(builds[0]);
  expect(mockPush).toHaveBeenLastCalledWith({
    pathname: '/mac/[id]/build',
    params: { id: 'mac', path: '/checkout/apps/mobile', platform: 'ios' },
  });
});

it('names projects on shared-platform build rows and device tiles', async () => {
  mockEnvironments = [mobile('a'), mobile('b')];
  const screen = await render(body('/checkout/apps/b'));
  const build = screen.getByLabelText(/^Build:/);
  expect(
    within(build)
      .getAllByTestId('project-subtitle')
      .map((node) => node.props.children),
  ).toEqual(['apps/a', 'apps/b', 'apps/a', 'apps/b']);
  expect(screen.getAllByTestId('project-subtitle')).toHaveLength(8);
});

const archivedBody = () => (
  <I18nProvider i18n={i18n}>
    <WorkspaceDetail archive={mockCaptured.payload.archived[0].id} />
  </I18nProvider>
);

it('keeps live-only actions and devices absent from archived workspaces', async () => {
  const saved = mockArchives;
  mockArchives = [];
  mockArchivesPending = true;
  const screen = await render(archivedBody());
  expect(screen.queryByText('This archive is no longer available.')).toBeNull();
  mockArchives = saved;
  mockArchivesPending = false;
  await screen.rerender(archivedBody());
  for (const text of ['Stop', 'Reload', 'Allow Control...', 'Devices']) expect(screen.queryByText(text)).toBeNull();
  expect(screen.getByText('#2600 Merged')).toBeTruthy();
  expect(screen.queryByText('Draft')).toBeNull();
});

it('shows no recording when every listed slot has empty spans', async () => {
  mockDetail.data = { builds: {}, recordings: [{ platform: 'ios', slot: 'default', spans: [] }] };
  const screen = await render(archivedBody());
  expect(screen.getByText('No recording available.')).toBeTruthy();
  expect(screen.queryByText('Expired')).toBeNull();
});

it('keeps expired recordings available while the server still lists spans', async () => {
  const archive = mockArchives[0];
  mockArchives = [{ ...archive, expires: { ...archive.expires, recordings: '2026-10-05T11:59:59Z' } }];
  const screen = await render(archivedBody());
  expect(screen.getAllByText('Expired').length).toBeGreaterThan(0);
  expect(screen.getByText('tablet')).toBeTruthy();
});

describe('Reload for apps without a dev server', () => {
  beforeEach(() => {
    mockActions = { available: ['reload', 'stop'], pending: null, run: jest.fn(async () => null) };
  });

  it('is offered while status omits devServer, as a Stim that predates it does', async () => {
    mockEnvironments = [mobile()];
    const screen = await render(body());
    expect(screen.getByText('Reload')).toBeTruthy();
  });

  it('is not offered for a single app without a dev server, which keeps Stop', async () => {
    mockEnvironments = [{ ...mobile(), devServer: false }];
    const screen = await render(body());
    expect(screen.queryByText('Reload')).toBeNull();
    expect(screen.getByText('Stop')).toBeTruthy();
  });

  it('reloads only the checkout apps that have a dev server', async () => {
    mockEnvironments = [
      { ...mobile('a'), devServer: false },
      { ...mobile('b'), devServer: true, android: null },
    ];
    const screen = await render(body('/checkout/apps/a'));
    await fireEvent.press(screen.getByText('Reload'));
    expect(mockActions.run).toHaveBeenCalledWith('reload', { workspace: '/checkout/apps/b', platform: 'ios' });
  });

  it('is not offered when no live checkout app has a dev server', async () => {
    mockEnvironments = [
      { ...mobile('a'), devServer: false },
      { ...mobile('b'), devServer: false },
    ];
    const screen = await render(body('/checkout/apps/a'));
    expect(screen.queryByText('Reload')).toBeNull();
  });
});

describe('Workspace test runs', () => {
  it('renders a Rust-only workspace with active remote and failed local test runs without an empty-device notice', async () => {
    mockEnvironments = [
      {
        path: '/checkout/crates/engine',
        live: false,
        memoryMb: 0,
        warnings: [],
        platforms: [],
        devServer: false,
        stage: { kind: 'stopped', since: null, platform: null, closedApps: [] },
        worktree: { path: '/checkout', branch: 'feat/rust-crate' },
        tests: [
          {
            id: 'rust-run-1',
            kind: 'rust',
            runner: 'nextest',
            command: 'cargo nextest run --workspace',
            status: 'running',
            placement: 'remote',
            machine: 'build-mac:7869',
            startedAt: '2026-10-05T11:59:40Z',
            finishedAt: null,
            durationMs: null,
            exitCode: null,
            errorTail: null,
          },
          {
            id: 'rust-run-2',
            kind: 'rust',
            runner: 'cargo',
            command: 'cargo test --lib',
            status: 'failed',
            placement: 'local',
            machine: null,
            startedAt: '2026-10-05T11:55:00Z',
            finishedAt: '2026-10-05T11:55:04Z',
            durationMs: 4250,
            exitCode: 101,
            errorTail: 'test engine::tests::parses_header ... FAILED',
          },
        ],
      },
    ];
    const screen = await render(body('/checkout/crates/engine'));
    expect(screen.getByText('Tests')).toBeTruthy();
    expect(screen.getByText('Rust \u00B7 nextest')).toBeTruthy();
    expect(screen.getByText('cargo nextest run --workspace')).toBeTruthy();
    expect(screen.getByText('on build-mac:7869')).toBeTruthy();
    expect(screen.getByText('Rust \u00B7 cargo')).toBeTruthy();
    expect(screen.getByText('Failed (exit 101)')).toBeTruthy();
    expect(screen.getByText('test engine::tests::parses_header ... FAILED')).toBeTruthy();
    expect(screen.queryByText('Nothing is running. Ask your agent to run the app.')).toBeNull();
    expect(screen.queryByText('No device in this workspace yet.')).toBeNull();
  });

  it('shows Tests alongside Devices on a device-backed workspace', async () => {
    mockEnvironments = [
      {
        ...mobile(),
        tests: [
          {
            id: 'js-run-1',
            kind: 'js',
            runner: 'vitest',
            command: 'pnpm test',
            status: 'passed',
            placement: 'local',
            machine: null,
            startedAt: '2026-10-05T11:58:00Z',
            finishedAt: '2026-10-05T11:58:03Z',
            durationMs: 3100,
            exitCode: 0,
            errorTail: null,
          },
        ],
      },
    ];
    const screen = await render(body());
    expect(screen.getByText('Tests')).toBeTruthy();
    expect(screen.getByText('JS \u00B7 vitest')).toBeTruthy();
    expect(screen.getByText('Devices')).toBeTruthy();
  });
});

describe('Workspace services', () => {
  const services: NonNullable<EnvironmentState['services']> = [
    { name: 'db', running: true, ports: { pg: 45122 }, stoppedBy: null },
    { name: 'api', running: false, ports: {}, stoppedBy: 'idle', dependsOn: ['db'] },
  ];

  it('lists each declared service with its state and ports, and starts or stops one through the action', async () => {
    mockActions = {
      available: ['reload', 'stop', 'services-start', 'services-stop'],
      pending: null,
      run: jest.fn(async () => null),
    };
    mockEnvironments = [{ ...mobile(), services }];
    const screen = await render(body());
    expect(screen.getByText('Services')).toBeTruthy();
    expect(screen.getByLabelText('db, Running')).toBeTruthy();
    expect(screen.getByLabelText('api, Stopped while idle')).toBeTruthy();
    expect(screen.getByText('Starts after db')).toBeTruthy();
    expect(screen.getByText(':45122')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Start api'));
    expect(mockActions.run).toHaveBeenCalledWith('services-start', { service: 'api' });
    await fireEvent.press(screen.getByText('Start All'));
    expect(mockActions.run).toHaveBeenLastCalledWith('services-start', {});
    await fireEvent.press(screen.getByText('Stop All'));
    expect(mockActions.run).toHaveBeenLastCalledWith('services-stop', {});
  });

  it.each([
    ['all running', true, false, true],
    ['all stopped', false, true, false],
  ])('offers only the bulk action that applies when %s', async (_, running, startAll, stopAll) => {
    mockActions = {
      available: ['reload', 'stop', 'services-start', 'services-stop'],
      pending: null,
      run: jest.fn(async () => null),
    };
    mockEnvironments = [{ ...mobile(), services: services.map((service) => ({ ...service, running })) }];
    const screen = await render(body());
    expect(screen.queryByText('Start All') !== null).toBe(startAll);
    expect(screen.queryByText('Stop All') !== null).toBe(stopAll);
  });

  it('stops a running service the settings no longer declare and never offers to start a stopped one', async () => {
    mockActions = {
      available: ['reload', 'stop', 'services-start', 'services-stop'],
      pending: null,
      run: jest.fn(async () => null),
    };
    mockEnvironments = [
      {
        ...mobile(),
        services: [
          { name: 'old', running: true, ports: {}, stoppedBy: null, undeclared: true },
          { name: 'gone', running: false, ports: {}, stoppedBy: 'command', undeclared: true },
        ],
      },
    ];
    const screen = await render(body());
    expect(screen.getByLabelText('Stop old')).toBeTruthy();
    expect(screen.queryByLabelText('Start gone')).toBeNull();
    expect(screen.queryByText('Start All')).toBeNull();
    expect(screen.getByText('Stop All')).toBeTruthy();
  });

  it('shows state without controls when the Mac does not offer the services actions', async () => {
    mockActions = { available: ['reload', 'stop'], pending: null, run: jest.fn(async () => null) };
    mockEnvironments = [{ ...mobile(), services }];
    const screen = await render(body());
    expect(screen.getByLabelText('db, Running')).toBeTruthy();
    expect(screen.queryByLabelText('Stop db')).toBeNull();
    expect(screen.queryByText('Start All')).toBeNull();
  });

  it('adds no Services section to a workspace that declares none', async () => {
    mockEnvironments = [mobile()];
    const screen = await render(body());
    expect(screen.queryByText('Services')).toBeNull();
  });
});
