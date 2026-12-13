import Ajv2020 from 'ajv/dist/2020.js';
import { METHODS, protocolJsonSchema } from '../src/protocol.ts';
import type * as Mobile from '../../../apps/mobile/src/protocol/types.ts';
import type * as Server from '../src/protocol.ts';

type BuildMethod = (typeof Server.BUILD_METHODS)[number] | (typeof Server.OFFLOAD_JOB_METHODS)[number];

type DeviceHostMethod = (typeof Server.DEVICE_HOST_METHODS)[number];
type EngineUpdateMethod = (typeof Server.ENGINE_UPDATE_METHODS)[number];
type PhoneMethod = Exclude<
  keyof Server.Methods,
  | BuildMethod
  | DeviceHostMethod
  | EngineUpdateMethod
  | 'desktop.authenticate'
  | 'desktop.reports.get'
  | 'desktop.reports.subscribe'
  | 'desktop.reports.invalidate'
  | 'desktop.settings.get'
  | 'desktop.settings.write'
  | 'desktop.logs.subscribe'
  | 'desktop.doctor.run'
  | 'desktop.remedy.subscribe'
  | 'desktop.stop.subscribe'
  | 'desktop.reload.subscribe'
  | 'desktop.start.subscribe'
  | 'desktop.run.subscribe'
  | 'desktop.build.subscribe'
  | 'desktop.gc.subscribe'
  | 'desktop.gc.item.subscribe'
  | 'desktop.worktree.remove.subscribe'
  | 'desktop.worktree.warm.subscribe'
  | 'desktop.plan.get'
  | 'desktop.plan.cancel'
  | 'desktop.setup.subscribe'
  | 'desktop.setup.answer'
  | 'route.setup'
  | 'machines.update.start'
  | 'machines.update.status'
  | 'device-host.sessions'
  | 'device-host.sessions.stop'
  | 'share.start'
  | 'share.stop'
  | 'share.list'
>;

type SharedMethod = PhoneMethod & keyof Mobile.Methods;

type ParamsTheServerRefuses = {
  [M in SharedMethod]: Mobile.Methods[M]['params'] extends Server.Methods[M]['params'] ? never : M;
}[SharedMethod];

type WithoutRecords<T> = T extends { records: unknown } ? Omit<T, 'records'> : T;

type ResultsTheAppMisreads = {
  [M in SharedMethod]: WithoutRecords<Server.Methods[M]['result']> extends WithoutRecords<Mobile.Methods[M]['result']>
    ? never
    : M;
}[SharedMethod];

describe('the shared phone protocol', () => {
  it('knows every server method and sends params the server accepts', () => {
    expectTypeOf<Exclude<PhoneMethod, keyof Mobile.Methods>>().toBeNever();
    expectTypeOf<Exclude<keyof Mobile.Methods, PhoneMethod>>().toBeNever();
    expectTypeOf<ParamsTheServerRefuses>().toBeNever();
  });

  it('reads every result and event the server sends', () => {
    expectTypeOf<ResultsTheAppMisreads>().toBeNever();
    expectTypeOf<Server.WorkspacesEvent>().toExtend<Mobile.WorkspacesEvent>();
    expectTypeOf<Server.WorkspaceEvent>().toExtend<Mobile.WorkspaceEvent>();
    expectTypeOf<Server.MachineEvent>().toExtend<Mobile.MachineEvent>();
    expectTypeOf<Server.ErrorEvent>().toExtend<Mobile.ErrorEvent>();
    expectTypeOf<Server.FrameEvent>().toExtend<Mobile.FrameEvent>();
    expectTypeOf<Server.MacosWindowsEvent>().toExtend<Mobile.MacosWindowsEvent>();
    expectTypeOf<Server.FrameDelayedEvent>().toExtend<Mobile.FrameDelayedEvent>();
    expectTypeOf<Server.ReplayEndedEvent>().toExtend<Mobile.ReplayEndedEvent>();
    expectTypeOf<Server.ControlEndedEvent>().toExtend<Mobile.ControlEndedEvent>();
    expectTypeOf<Server.NotificationEvent>().toExtend<Mobile.NotificationEvent>();
    expectTypeOf<
      Exclude<
        Server.ServerEvent['event'],
        | Server.BuildProgressEvent['event']
        | Server.TestOutputEvent['event']
        | Server.TestExitEvent['event']
        | Server.DesktopReportEvent['event']
        | Server.DesktopStopProgressEvent['event']
        | Server.DesktopStopEndedEvent['event']
        | Server.DesktopRemedyProgressEvent['event']
        | Server.DesktopRemedyEndedEvent['event']
        | Server.DesktopReloadProgressEvent['event']
        | Server.DesktopReloadEndedEvent['event']
        | Server.DesktopStartProgressEvent['event']
        | Server.DesktopStartEndedEvent['event']
        | Server.DesktopRunProgressEvent['event']
        | Server.DesktopRunEndedEvent['event']
        | Server.DesktopBuildProgressEvent['event']
        | Server.DesktopBuildEndedEvent['event']
        | Server.DesktopGcProgressEvent['event']
        | Server.DesktopGcEndedEvent['event']
        | Server.DesktopWorktreeRemoveProgressEvent['event']
        | Server.DesktopWorktreeRemoveEndedEvent['event']
        | Server.DesktopWorktreeWarmProgressEvent['event']
        | Server.DesktopWorktreeWarmEndedEvent['event']
      >
    >().toEqualTypeOf<Mobile.ServerEvent['event']>();
    expectTypeOf<WithoutRecords<Server.LogsEvent>>().toExtend<WithoutRecords<Mobile.LogsEvent>>();
    expectTypeOf<Mobile.LogRecord>().toExtend<Server.LogRecord>();
  });
});

test('Gradle artifact offers and downloads require a complete query with a resolved variant on the wire', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const accepts = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const query = {
    project: '',
    sourceDigest: 'a'.repeat(64),
    inputs: { complete: true, ignored: [], outputs: ['build'] },
    android: { variant: 'debug', abi: null, compilerCache: 'none', gradleBuildCache: true, pch: 'auto' },
  };
  const artifact = { fingerprint: 'b'.repeat(64), cacheKey: 'worker-key' };
  for (const method of ['build.offer', 'build.cached-artifact']) {
    const params = method === 'build.offer' ? { repo: 'app-1', native: 'gradle' } : { repo: 'app-1', artifact };
    expect(accepts({ id: 1, method, params: { ...params, gradleArtifact: query } })).toBe(true);
    for (const invalid of [
      { ...query, android: { ...query.android, variant: null } },
      { ...query, inputs: { ignored: [], outputs: [] } },
      { ...query, sourceDigest: 'not-a-digest' },
      { ...query, receipt: { privateFile: '/private/signing.jks' } },
    ])
      expect(accepts({ id: 1, method, params: { ...params, gradleArtifact: invalid } })).toBe(false);
  }
});

test('the wire schema accepts person-side session queries and stops while refusing ambiguous params and phases', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const acceptsResponse = validator.compile({ $ref: 'protocol#/$defs/ServerResponse' });
  const acceptsStop = validator.compile({ $ref: 'protocol#/$defs/HostedSessionStopResult' });
  for (const request of [
    { id: 1, method: 'device-host.sessions' },
    { id: 1, method: 'device-host.sessions', params: {} },
    { id: 1, method: 'device-host.sessions.stop', params: { session: 'session-id' } },
  ])
    expect(acceptsRequest(request)).toBe(true);
  for (const request of [
    { id: 1, method: 'device-host.sessions', params: { session: 'session-id' } },
    { id: 1, method: 'device-host.sessions.stop' },
    { id: 1, method: 'device-host.sessions.stop', params: { session: 1 } },
    { id: 1, method: 'device-host.sessions.stop', params: { session: 'session-id', client: 'other' } },
  ])
    expect(acceptsRequest(request)).toBe(false);
  expect(acceptsResponse({ id: 1, result: { sessions: [] } })).toBe(true);
  for (const state of ['stopping', 'stopped']) {
    const result = { id: 'session-id', state };
    expect(acceptsStop(result)).toBe(true);
    expect(acceptsResponse({ id: 1, result })).toBe(true);
  }
  expect(acceptsStop({ id: 'session-id', state: 'ready' })).toBe(false);
});

test('the wire schema validates Desktop report targets and pushed snapshots', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const acceptsEvent = validator.compile({ $ref: 'protocol#/$defs/ServerEvent' });
  expect(acceptsRequest({ id: 1, method: 'desktop.reports.get', params: { report: 'gc' } })).toBe(true);
  expect(
    acceptsRequest({ id: 1, method: 'desktop.reports.subscribe', params: { report: 'doctor', cwd: '/app' } }),
  ).toBe(true);
  expect(acceptsRequest({ id: 1, method: 'desktop.reports.get', params: { report: 'doctor' } })).toBe(false);
  expect(acceptsRequest({ id: 1, method: 'desktop.reports.get', params: { report: 'gc', delete: true } })).toBe(false);
  for (const platform of ['ios', 'android']) {
    expect(
      acceptsRequest({ id: 1, method: 'desktop.reports.get', params: { report: 'doctor', cwd: '/app', platform } }),
    ).toBe(true);
  }
  for (const params of [
    { report: 'doctor', cwd: '/app', platform: 'macos' },
    { report: 'doctor', cwd: '/app', platform: null },
    { report: 'gc', platform: 'ios' },
  ])
    expect(acceptsRequest({ id: 1, method: 'desktop.reports.get', params })).toBe(false);
  const event = {
    event: 'desktop-report',
    subscription: 's1',
    target: { report: 'gc' },
    snapshot: { pending: true, value: null },
  };
  expect(acceptsEvent(event)).toBe(true);
  expect(acceptsEvent({ ...event, snapshot: { pending: false, value: [], error: 7 } })).toBe(false);
});

test.each(['desktop.settings.get', 'desktop.doctor.run'])(
  '%s requires a folder and rejects ambiguous selectors',
  (method) => {
    const validator = new Ajv2020({ strict: false, validateFormats: false });
    validator.addSchema(protocolJsonSchema(), 'protocol');
    const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
    expect(acceptsRequest({ id: 1, method, params: { cwd: '/selected' } })).toBe(true);
    for (const params of [undefined, {}, { cwd: '' }, { cwd: 7 }, { cwd: '/app', workspace: '/app' }]) {
      expect(acceptsRequest({ id: 1, method, params })).toBe(false);
    }
    expect(acceptsRequest({ id: 1, method, params: { cwd: '/selected', platform: 'ios' } })).toBe(
      method === 'desktop.doctor.run',
    );
    expect(acceptsRequest({ id: 1, method, params: { cwd: '/selected', platform: 'web' } })).toBe(false);
  },
);

test('the private plan wire schema accepts native platforms and limits slots to iOS/Android', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const accepts = (params: unknown) => acceptsRequest({ id: 1, method: 'desktop.plan.get', params });
  for (const platform of ['ios', 'android', 'macos', 'windows', 'linux'])
    expect(accepts({ cwd: '/app', platform })).toBe(true);
  for (const platform of ['ios', 'android', 'macos', 'windows', 'linux'])
    expect(accepts({ cwd: '/app', platform, request: 'preview_1' })).toBe(true);
  for (const platform of ['ios', 'android']) expect(accepts({ cwd: '/app', platform, slot: 'preview' })).toBe(true);
  for (const params of [
    { cwd: '/app', platform: 'macos', slot: 'preview' },
    { cwd: '/app', platform: 'windows', slot: 'preview' },
    { cwd: '/app', platform: 'linux', slot: 'preview' },
    { cwd: '/app', platform: 'web' },
    { cwd: '/app', platform: 'ios', slot: '--device' },
    { cwd: '/app', platform: 'ios', extra: true },
  ])
    expect(accepts(params)).toBe(false);
  for (const request of ['', 'a'.repeat(129), '../other', 7])
    expect(accepts({ cwd: '/app', platform: 'ios', request })).toBe(false);
  const cancel = (params: unknown) => acceptsRequest({ id: 1, method: 'desktop.plan.cancel', params });
  expect(cancel({ request: 'preview_1' })).toBe(true);
  for (const params of [{}, { request: '' }, { request: '../other' }, { request: 7 }, { request: 'a', cwd: '/app' }])
    expect(cancel(params)).toBe(false);
});

test('the settings write wire schema distinguishes set text from unset and rejects ambiguous requests', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const request = (params: unknown) => ({ id: 1, method: 'desktop.settings.write', params });
  const target = { cwd: '/selected', key: 'ios.runtime', scope: 'workspace' };
  expect(acceptsRequest(request({ ...target, action: 'set', value: '26.4' }))).toBe(true);
  expect(acceptsRequest(request({ ...target, action: 'unset' }))).toBe(true);
  for (const params of [
    undefined,
    { ...target, action: 'set' },
    { ...target, action: 'set', value: 26.4 },
    { ...target, action: 'unset', value: '26.4' },
    { ...target, action: 'unset', scope: 'all' },
    { ...target, action: 'unset', extra: true },
    { ...target, action: 'unset', key: '' },
    { ...target, action: 'unset', cwd: '' },
  ])
    expect(acceptsRequest(request(params))).toBe(false);
});

test('the private GC wire schema accepts a dry run, a pressure level and one item, and refuses removed selectors', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const accepts = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const gc = (params: unknown) => ({ id: 1, method: 'desktop.gc.subscribe', params });
  expect(accepts(gc({ cwd: '/app', dryRun: true }))).toBe(true);
  expect(accepts(gc({ cwd: '/app', dryRun: false, pressure: 'critical' }))).toBe(true);
  for (const params of [
    {},
    { cwd: '/app' },
    { cwd: '/app', dryRun: 'yes' },
    { cwd: '/app', dryRun: false, pressure: 'max' },
    { cwd: '/app', dryRun: false, cache: 'archived:history' },
    { cwd: '/app', dryRun: false, delete: true },
    { cwd: '/app', dryRun: false, worktrees: true },
    { cwd: '/app', dryRun: false, olderThan: 7 },
    { cwd: '/app', dryRun: false, idleMs: 1000 },
  ])
    expect(accepts(gc(params))).toBe(false);
  const item = (value: unknown) => ({
    id: 1,
    method: 'desktop.gc.item.subscribe',
    params: { cwd: '/app', item: value },
  });
  for (const value of [
    { kind: 'cache', dir: '/caches/metro' },
    { kind: 'archive', id: 'app-1.2' },
    { kind: 'archive', id: 'app-1.2', part: 'recordings' },
    { kind: 'workspace-outputs' },
    { kind: 'watchman' },
    { kind: 'gradle-daemons' },
  ])
    expect(accepts(item(value))).toBe(true);
  for (const value of [
    undefined,
    { kind: 'cache' },
    { kind: 'cache', dir: '/caches/metro', delete: true },
    { kind: 'archive', id: '../x' },
    { kind: 'archive', id: 'app', part: 'everything' },
    { kind: 'watchman', dir: '/x' },
    { kind: 'parked' },
  ])
    expect(accepts(item(value))).toBe(false);
});

test('the private warming wire schema accepts only cwd', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const accepts = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const request = (params: unknown) => ({ id: 1, method: 'desktop.worktree.warm.subscribe', params });
  expect(accepts(request({ cwd: '/linked' }))).toBe(true);
  for (const params of [{}, { cwd: '' }, { cwd: 1 }, { cwd: '/linked', refresh: true }, { cwd: '/linked', signal: {} }])
    expect(accepts(request(params))).toBe(false);
});

test('the private removal wire schema accepts a separate target and rejects malformed effects', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const accepts = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const request = (params: unknown) => ({ id: 1, method: 'desktop.worktree.remove.subscribe', params });
  expect(accepts(request({ cwd: '/source' }))).toBe(true);
  expect(accepts(request({ cwd: '/source', target: '/linked', force: true }))).toBe(true);
  for (const params of [
    {},
    { cwd: '/source', target: '' },
    { cwd: '/source', target: 1 },
    { cwd: '/source', force: 'yes' },
    { cwd: '/source', delete: true },
  ])
    expect(accepts(request(params))).toBe(false);
});

test('RN cache queries cross the wire with platform-specific toolchains and refuse missing tools', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const accepts = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const query = {
    project: '',
    fingerprint: 'native-inputs',
    platform: 'android',
    isExpo: false,
    toolchain: { stimBuild: 'b1', jdk: '17' },
    android: { variant: 'debug', abi: null, compilerCache: 'none', gradleBuildCache: true, pch: 'auto' },
  };
  const artifact = { fingerprint: 'a'.repeat(64), cacheKey: `react-native-android-${'a'.repeat(64)}` };
  for (const method of ['build.offer', 'build.cached-artifact']) {
    const params = {
      repo: 'app-1',
      reactNativeArtifact: query,
      ...(method === 'build.cached-artifact' ? { artifact } : {}),
    };
    expect(accepts({ id: 1, method, params })).toBe(true);
    expect(
      accepts({
        id: 1,
        method,
        params: { ...params, reactNativeArtifact: { ...query, toolchain: { stimBuild: 'b1' } } },
      }),
    ).toBe(false);
  }
});

test('the wire schema accepts each input request, including a Duo touch revision', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const accepts = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const session = 'control-session';
  const touch = {
    session,
    confirm: true,
    phase: 'down' as const,
    x: 0.25,
    y: 0.75,
  } satisfies Required<Server.InputTouchParamsBase>;
  const duoRevision = '123e4567-E89B-42d3-a456-426614174000';
  const x2 = 0.75;
  const y2 = 0.25;
  const display = 0;
  const duoTouch = { ...touch, duoRevision } satisfies Required<
    Omit<Server.DuoInputTouchParams, 'x2' | 'y2' | 'display'>
  >;
  const standardTouch = { ...touch, x2, y2, display, mouseButton: 'middle', clickCount: 2 } satisfies Required<
    Omit<Server.StandardInputTouchParams, 'duoRevision'>
  >;
  type InputMethod = Extract<keyof Server.Methods, `input.${string}`>;
  const paramsByMethod = {
    'input.touch': [duoTouch, standardTouch],
    'input.text': [{ session, text: 'caf\u00e9\ud83d\ude00', confirm: true }],
    'input.scroll': [{ session, confirm: true, x: 0.25, y: 0.75, deltaX: 0, deltaY: -100 }],
    'input.key': [{ session, confirm: true, key: 'a', modifiers: ['command'] }],
    'input.window': [
      { session, confirm: true, window: null },
      { session, confirm: true, window: 1 },
    ],
    'input.clipboard.set': [{ session, text: 'hello', paste: true }],
    'input.clipboard.get': [{ session }],
    'input.button': [{ session, button: 'home' }],
    'input.rotate': [{ session, direction: 'left' }],
    'input.posture': [{ session, posture: 'folded' }],
    'input.simulator': [
      { session, action: 'read' },
      { session, action: 'shake' },
      { session, action: 'slow-animations', enabled: true },
    ],
  } satisfies {
    [M in InputMethod]: (M extends 'input.touch' ? Server.InputTouchParams : Required<Server.Methods[M]['params']>)[];
  };
  for (const [input, cases] of Object.entries(paramsByMethod)) {
    const hosted = `device-host.${input}`;
    for (const method of new Set<string>(METHODS).has(hosted) ? [input, hosted] : [input]) {
      for (const params of cases) assert.isTrue(accepts({ id: 1, method, params }), method);
    }
  }
  for (const method of ['input.touch', 'device-host.input.touch']) {
    assert.isFalse(
      accepts({ id: 1, method, params: { ...touch, duoRevision: '123e4567-e89b-42d3-a456-42661417400g' } }),
      method,
    );
    for (const conflict of [{ display }, { x2 }, { y2 }]) {
      assert.isFalse(accepts({ id: 1, method, params: { ...touch, duoRevision, ...conflict } }), method);
    }
  }
});

test('the build.start wire schema accepts podsOnWorker as a boolean and refuses other fields', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const accepts = (params: unknown) => acceptsRequest({ id: 1, method: 'build.start', params });
  const request = {
    repo: 'example-app',
    project: 'apps/mobile',
    platform: 'macos',
    fingerprint: 'abc123',
    stimBuild: 'build-1',
    macos: { product: 'App', infoPlist: 'Info.plist', bundleId: 'dev.example.app' },
  };
  expect(accepts(request)).toBe(true);
  expect(accepts({ ...request, podsOnWorker: true })).toBe(true);
  expect(accepts({ ...request, podsOnWorker: false })).toBe(true);
  for (const podsOnWorker of ['yes', 1, null]) expect(accepts({ ...request, podsOnWorker })).toBe(false);
  expect(accepts({ ...request, unknownField: true })).toBe(false);
});

test('the build.start wire schema accepts every BuildStartParams field, including nested optional ones', () => {
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const acceptsRequest = validator.compile({ $ref: 'protocol#/$defs/ClientRequest' });
  const accepts = (params: unknown) => acceptsRequest({ id: 1, method: 'build.start', params });
  const full = {
    repo: 'example-app',
    project: 'apps/mobile',
    platform: 'android',
    warmthProject: '0123456789abcdef',
    configuration: 'Debug',
    scheme: 'App',
    iosProjectPath: 'ios',
    runtime: 'iOS-27-0',
    fingerprint: 'abc123',
    fingerprintSources: [{ id: 'package.json', kind: 'file', hash: 'a'.repeat(64) }],
    fingerprintSchema: 2,
    fingerprintEnv: { set: { APP_VARIANT: 'staging', ASSET_PATH: { path: 'assets' } }, absent: ['USE_FRAMEWORKS'] },
    fingerprintNative: 'tracked',
    fingerprintLayout: { projectPath: null, gradleRoot: 'android', module: ':app' },
    fingerprintRuntime: { node: '22.22', evaluator: 'b'.repeat(64), packages: { expo: '58.0.0' } },
    fingerprintInputs: ['native-extra'],
    fingerprintPodspecs: {
      ExpoModulesCore: { neutral: '{"source":"file://<stim-checkout>/node_modules"}', paths: ['/Users/me/app'] },
    },
    native: {
      provider: 'xcode',
      sourceDigest: 'a'.repeat(64),
      cacheKey: 'key',
      arch: 'arm64',
      parameters: {},
    },
    packageName: 'dev.example.app',
    isExpo: true,
    optimizations: {},
    android: {
      variant: 'debug',
      abi: null,
      gradleBuildCache: true,
      pch: 'auto',
      compilerCache: 'none',
      gradleRoot: 'android',
      module: 'app',
    },
    macos: {
      product: 'App',
      infoPlist: 'Info.plist',
      bundleId: 'dev.example.app',
      resources: {},
      assetCatalog: null,
    },
    stimBuild: 'build-1',
    compat: 1,
    jdk: '17',
    cacheArtifact: true,
    podsOnWorker: true,
    reuseArtifact: true,
    plugin: {
      id: 'exact',
      package: '@stim-cli/plugin-exact',
      version: '1.0.0',
      integrity: 'sha512-exact',
      pins: { exact2: 'a'.repeat(40), bun: '1.4.2', rust: '1.97.0', checkout: 'exact2', url: null },
      payload: { env: { API_URL: 'x' } },
      checkout: { name: 'app', sibling: '../../.exact/exact2/exact2' },
    },
  } satisfies Required<Server.BuildStartParams>;
  expect(accepts(full)).toBe(true);
});
