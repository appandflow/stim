import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { generateNoiseKeyPair } from '@stim-cli/core/noise';
import { statusViews } from '@stim-cli/core/phone-protocol';
import { isJsonObject, withDerivedFacts, type StatusPayload } from '@stim-cli/core/state';
import { METHODS, protocolJsonSchema } from '../src/protocol.ts';

const generator = fileURLToPath(new URL('../../../scripts/generate-protocol-schema.mjs', import.meta.url));
const demoServerModule = fileURLToPath(new URL('../../../apps/demo-server/src/demo.ts', import.meta.url));
const demoFixturesModule = fileURLToPath(new URL('../../../apps/demo-server/test/load-fixtures.ts', import.meta.url));
const mockFixturesModule = fileURLToPath(new URL('../../../apps/mobile/mock-server/fixtures.mjs', import.meta.url));
const mockFakeModule = fileURLToPath(new URL('../../../apps/mobile/mock-server/fake.mjs', import.meta.url));
const mockPayloadsModule = fileURLToPath(new URL('../../../apps/mobile/mock-server/payloads.mjs', import.meta.url));

test('the checked-in generated protocol schema matches the core types', () => {
  expect(() => execFileSync(process.execPath, [generator, '--check'], { encoding: 'utf8' })).not.toThrow();
});

test('the request schema has one branch for every protocol method', () => {
  const { $defs } = protocolJsonSchema();
  assert(isJsonObject($defs) && isJsonObject($defs.ClientRequest) && Array.isArray($defs.ClientRequest.oneOf));
  const methods = $defs.ClientRequest.oneOf.map((branch: unknown) => {
    assert(isJsonObject(branch) && isJsonObject(branch.properties) && isJsonObject(branch.properties.method));
    return branch.properties.method.const;
  });

  expect(methods.toSorted()).toEqual(METHODS.toSorted());
});

test('the worker path rules are in the schema for test.start dir and build.area.drop repo', () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ClientRequest' });
  const start = (dir: string) => ({
    id: 1,
    method: 'test.start',
    params: { repo: 'a'.repeat(16), dir, argv: ['x'], script: null, manager: 'pnpm', extra: [] },
  });
  for (const dir of ['', 'app', 'apps/mobile']) expect(validate(start(dir))).toBe(true);
  for (const dir of ['/app', 'a//b', '.', 'a/../b', '.GIT', 'a/.git/b', 'a/']) expect(validate(start(dir))).toBe(false);
  const drop = (repo: string) => ({ id: 1, method: 'build.area.drop', params: { repo } });
  expect(validate(drop('a'.repeat(16)))).toBe(true);
  for (const repo of ['abc.claims', 'abc.CLAIMS']) expect(validate(drop(repo))).toBe(false);
});

test('the event schema carries the remote test output and exit events', () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ServerEvent' });
  expect(validate({ event: 'test.output', job: 'j', stream: 'stderr', data: 'aGk=' })).toBe(true);
  expect(validate({ event: 'test.exit', job: 'j', code: 0, signal: null, started: true })).toBe(true);
  expect(
    validate({
      event: 'test.exit',
      job: 'j',
      code: null,
      signal: null,
      started: false,
      error: { code: 'x', message: 'y' },
    }),
  ).toBe(true);
  expect(validate({ event: 'test.output', job: 'j', stream: 'other', data: '' })).toBe(false);
});

test('HostedDeviceSession enforces appSlot and matching device kind per platform', () => {
  const validator = new Ajv2020({ strict: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const validate = validator.getSchema('protocol#/$defs/HostedDeviceSession');
  assert(validate, 'expected HostedDeviceSession validator');
  const base = {
    id: '12345678-1234-4123-8123-123456789abc',
    client: 'laptop',
    workspace: '/work/app',
    slot: 'default',
    attempt: 'attempt-1',
    state: 'ready',
    createdAt: '2026-09-25T04:00:00.000Z',
  };
  const iosDevice = {
    udid: '12345678-1234-4123-8123-123456789def',
    name: 'iPhone 17 Pro',
    deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
    runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-26-0',
    deviceType: 'iPhone 17 Pro',
    runtime: 'iOS 26.0',
    architecture: 'arm64',
  };
  const androidDevice = {
    avdName: 'stim-pixel',
    serial: 'emulator-5554',
    consolePort: 5554,
    systemImage: 'system-images;android-35;google_apis;arm64-v8a',
    deviceProfile: 'pixel_8',
    architecture: 'arm64-v8a',
  };
  const macosDevice = {
    architecture: 'arm64',
    macosVersion: '15.4',
    appSlot: 2,
  };

  expect(validate({ ...base, platform: 'macos', appSlot: 2, device: macosDevice })).toBe(true);
  expect(validate({ ...base, platform: 'macos', appSlot: 2, state: 'preparing', device: null })).toBe(true);
  expect(validate({ ...base, platform: 'ios', device: iosDevice })).toBe(true);
  expect(validate({ ...base, platform: 'android', consolePort: 5554, device: androidDevice })).toBe(true);

  expect(validate({ ...base, platform: 'macos', device: macosDevice })).toBe(false);
  expect(validate({ ...base, platform: 'ios', appSlot: 2, device: iosDevice })).toBe(false);
  expect(validate({ ...base, platform: 'android', appSlot: 2, device: androidDevice })).toBe(false);
  expect(validate({ ...base, platform: 'macos', appSlot: 2, device: iosDevice })).toBe(false);
  expect(validate({ ...base, platform: 'ios', device: androidDevice })).toBe(false);
  expect(validate({ ...base, platform: 'android', device: macosDevice })).toBe(false);
});

test('desktop-setup-progress limits asking to build, device-host or null', () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ServerEvent' });
  const event = (asking: unknown) => ({
    event: 'desktop-setup-progress',
    subscription: 's1',
    journal: {
      v: 1,
      expiresAt: '2026-09-25T05:00:00.000Z',
      capabilities: ['build'],
      steps: [],
      granted: [],
      done: false,
    },
    asking,
  });
  for (const asking of ['build', 'device-host', null]) expect(validate(event(asking))).toBe(true);
  for (const asking of ['test', 'settings']) expect(validate(event(asking))).toBe(false);
});

function serverResponseResultBranches(schema: ReturnType<typeof protocolJsonSchema>): Record<string, unknown>[] {
  const { $defs } = schema;
  assert(isJsonObject($defs) && isJsonObject($defs.ServerResponse) && Array.isArray($defs.ServerResponse.oneOf));
  const branches: Record<string, unknown>[] = [];
  for (const branch of $defs.ServerResponse.oneOf) {
    if (!isJsonObject(branch) || !isJsonObject(branch.properties) || !isJsonObject(branch.properties.result)) continue;
    const result = branch.properties.result;
    if (Array.isArray(result.anyOf)) {
      for (const option of result.anyOf) {
        if (isJsonObject(option)) branches.push(option);
      }
    } else if (Array.isArray(result.oneOf)) {
      for (const option of result.oneOf) {
        if (isJsonObject(option)) branches.push(option);
      }
    } else {
      branches.push(result);
    }
  }
  return branches;
}

function findTypedResultBranches(
  validator: Ajv2020,
  schema: ReturnType<typeof protocolJsonSchema>,
  valid: unknown,
  invalid: unknown,
): Record<string, unknown>[] {
  return serverResponseResultBranches(schema).filter((branch) => {
    const ref = typeof branch.$ref === 'string' ? branch.$ref : null;
    const check = ref ? validator.getSchema(`protocol${ref}`) : validator.compile({ $defs: schema.$defs, ...branch });
    assert(check, `expected validator for ServerResponse result branch ${JSON.stringify(branch)}`);
    return check(valid) && !check(invalid);
  });
}

test('machine.details reply with a configured build machine matches MachineDetails and ServerResponse', () => {
  const schema = protocolJsonSchema();
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(schema, 'protocol');
  const validateDetails = validator.getSchema('protocol#/$defs/MachineDetails');
  const validateResponse = validator.getSchema('protocol#/$defs/ServerResponse');
  assert(validateDetails && validateResponse, 'expected MachineDetails and ServerResponse validators');

  const details = {
    gc: { volumes: [] },
    stats: { builds: 4 },
    buildMachines: [
      {
        machine: 'studio-mac:7443',
        state: 'approved',
        priority: 1,
        diagnosis: {
          layer: 'server',
          code: 'connect-failed',
          title: 'Not answering',
          message: 'Timed out once.',
          remedy: 'Run stim service status.',
        },
        dnsName: 'studio-mac.tail0000.ts.net',
        fingerprint: 'aa:bb:cc:dd',
        deviceId: 'fff01a8e',
        requestedAt: '2026-09-24T23:34:58.162Z',
        tailnet: {
          name: 'example.com',
          suffix: 'tail0000.ts.net',
          id: 'T123456',
        },
        expiresAt: '2026-09-25T00:34:58.162Z',
        host: {
          name: 'Stim Host',
          screenRecording: true,
          accessibility: true,
        },
        offloadable: false,
        reasons: ['no Xcode there', 'no iOS-26-0 simulator runtime there; this follows from the Xcode problem'],
        problems: [
          {
            code: 'xcode',
            reason: 'no Xcode there',
            commands: ['sudo xcode-select -s /Applications/Xcode.app/Contents/Developer'],
            lead: 'select Xcode',
          },
          {
            code: 'runtime',
            reason: 'no iOS-26-0 simulator runtime there; this follows from the Xcode problem',
            followsFrom: 'xcode',
          },
        ],
        notes: [
          {
            code: 'ndk',
            reason: 'NDK 27.1.12297006 is not installed there; Gradle downloads it on the first build',
            commands: ['sdkmanager "ndk;27.1.12297006"'],
            lead: 'install the package now so the first build does not download it',
          },
        ],
        capacity: {
          running: 0,
          max: 2,
          diskFreeBytes: 812_000_000_000,
          minDiskFreeBytes: 10_737_418_240,
          cpus: 10,
          loadPerCore: 0.4,
          builds: 0,
          maxBuilds: 2,
          maxLoadPerCore: 2,
          memoryUsedBytes: 9_663_676_416,
          memoryTotalBytes: 17_179_869_184,
          declined: null,
        },
      },
    ],
    buildMachinesAt: '2026-09-25T04:00:00.000Z',
    buildMachinesPending: false,
    buildClients: [
      {
        id: 'laptop-1',
        name: 'Laptop',
        builds: 3,
        failed: 1,
        buildMs: 42_000,
        today: { builds: 2, failed: 0, buildMs: 28_000 },
        lastAt: '2026-09-25T03:55:00.000Z',
      },
    ],
    measuredAt: '2026-09-25T04:00:00.000Z',
  };

  const wrongDetails = { ...details, buildMachines: 'not-an-array' };
  expect(validateDetails(details)).toBe(true);
  expect(validateDetails(wrongDetails)).toBe(false);
  expect(validateResponse({ id: 1, result: details })).toBe(true);
  expect(findTypedResultBranches(validator, schema, details, wrongDetails)).toEqual([
    { $ref: '#/$defs/MachineDetails' },
  ]);
});

test('build.offer reply with worker bundler matches BuildOfferResult and ServerResponse', () => {
  const schema = protocolJsonSchema();
  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(schema, 'protocol');
  const validateOffer = validator.getSchema('protocol#/$defs/BuildOfferResult');
  const validateResponse = validator.getSchema('protocol#/$defs/ServerResponse');
  assert(validateOffer && validateResponse, 'expected BuildOfferResult and ServerResponse validators');

  const offer = {
    toolchain: {
      stimBuild: 'a1b2c3d4',
      compat: 13,
      os: 'darwin',
      arch: 'arm64',
      xcode: 'Xcode 26.0 / Build version 17A321',
      simulatorSdk: '26.0',
      macosSdk: '26.0',
      cocoapods: '1.16.2',
      bundler: 'Bundler version 2.6.2',
      runtimes: ['com.apple.CoreSimulator.SimRuntime.iOS-26-0'],
      jdk: '17',
      jdks: ['17'],
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      androidSdk: { ndk: ['27.1.12297006'], buildTools: ['35.0.0'], platforms: ['android-35'] },
      androidLicenses: true,
      androidHome: '/Users/dev/Library/Android/sdk',
    },
    capacity: {
      running: 0,
      max: 2,
      diskFreeBytes: 500_000_000_000,
      minDiskFreeBytes: 10_737_418_240,
      declined: null,
    },
    warm: { checkout: true, dependencies: true, build: false, project: false },
  };

  const wrongOffer = { ...offer, toolchain: null };
  expect(validateOffer(offer)).toBe(true);
  expect(validateOffer(wrongOffer)).toBe(false);
  expect(validateResponse({ id: 1, result: offer })).toBe(true);
  expect(findTypedResultBranches(validator, schema, offer, wrongOffer)).toEqual([{ $ref: '#/$defs/BuildOfferResult' }]);
});

test('demo-server initial workspaces and workspace snapshots match ServerEvent in the generated schema', async () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ServerEvent' });
  const demoMod: {
    DemoMachine: new (
      fixtures: unknown,
      name: string,
      auth: { token: undefined; keyPair: ReturnType<typeof generateNoiseKeyPair>; devices: Map<string, unknown> },
    ) => {
      connect(
        peer: { send(text: string): void; close(): void },
        device: { id: string; name: string },
      ): { receive(text: string): Promise<void>; close(): void };
    };
  } = await import(demoServerModule);
  const fixturesMod: { loadFixtures: () => { status: StatusPayload } } = await import(demoFixturesModule);
  const fixtures = fixturesMod.loadFixtures();
  const machine = new demoMod.DemoMachine(fixtures, 'Demo Mac', {
    token: undefined,
    keyPair: generateNoiseKeyPair(),
    devices: new Map(),
  });
  const received: unknown[] = [];
  const connection = machine.connect(
    {
      send: (text) => received.push(JSON.parse(text)),
      close: () => {},
    },
    { id: 'abcd1234', name: 'Phone' },
  );
  try {
    await connection.receive(JSON.stringify({ id: 1, method: 'hello', params: {} }));
    await connection.receive(JSON.stringify({ id: 2, method: 'workspaces.subscribe', params: {} }));
    await vi.advanceTimersByTimeAsync(0);
    let nextId = 3;
    for (const env of fixtures.status.environments) {
      const subId = nextId++;
      await connection.receive(
        JSON.stringify({ id: subId, method: 'workspace.subscribe', params: { workspace: env.path } }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const reply = received.find((message) => isJsonObject(message) && message.id === subId);
      assert(
        isJsonObject(reply) && isJsonObject(reply.result) && typeof reply.result.subscription === 'string',
        `expected subscription for ${env.path}`,
      );
      await connection.receive(
        JSON.stringify({ id: nextId++, method: 'unsubscribe', params: { subscription: reply.result.subscription } }),
      );
    }
  } finally {
    connection.close();
  }
  const events = received.filter((message) => isJsonObject(message) && typeof message.event === 'string');
  const workspacesEvent = events.find((message) => isJsonObject(message) && message.event === 'workspaces');
  const workspaceEvents = events.filter((message) => isJsonObject(message) && message.event === 'workspace');
  assert(workspacesEvent, 'expected an initial workspaces event from DemoMachine');
  expect(workspaceEvents).toHaveLength(fixtures.status.environments.length);
  for (const event of events) {
    expect(validate(event)).toBe(true);
  }
});

test('mock-server initial workspaces and workspace snapshots match ServerEvent for every fixture set', async () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ServerEvent' });
  const fixturesMod: {
    loadFixtures: (opts?: { slotWaits?: boolean; capacity?: boolean }) => {
      capturedAt: string;
      stimVersion: string;
      home: string;
      status: StatusPayload;
      logs: { ts: number }[];
      plans: Record<string, unknown>;
      machineDetails: Record<string, unknown>;
      frames: Record<string, unknown>;
      archiveDetails: Record<string, unknown>;
    };
  } = await import(mockFixturesModule);
  const fakeMod: {
    createFakeHandlers: (
      machine: Record<string, unknown>,
      connection: {
        send: (message: unknown) => void;
        every: (method: string, ms: number, tick: (subscription: string) => void) => string;
        later: (fn: () => void) => void;
        active: (subscription: string) => boolean;
        stop: (subscription: string) => void;
      },
    ) => Record<string, (params?: Record<string, unknown>) => { result?: unknown; error?: [string, string] }>;
  } = await import(mockFakeModule);
  const payloadsMod: { shiftTimestamps: <T>(value: T, deltaMs: number) => T } = await import(mockPayloadsModule);

  const LINUX_OWNER_ROOT = /^\/home\/floco\//;
  const fixtureSets = [
    { name: 'default', slotWaits: false, capacity: false, linuxOwner: false },
    { name: 'slotWaits', slotWaits: true, capacity: false, linuxOwner: false },
    { name: 'capacity', slotWaits: false, capacity: true, linuxOwner: false },
    { name: 'linuxOwner', slotWaits: false, capacity: false, linuxOwner: true },
  ];

  for (const variant of fixtureSets) {
    const fixtures = fixturesMod.loadFixtures({ slotWaits: variant.slotWaits, capacity: variant.capacity });
    const shiftMs = Date.now() - Date.parse(fixtures.capturedAt);
    const assembleStatus = (): StatusPayload => {
      const shifted = payloadsMod.shiftTimestamps(fixtures.status, shiftMs);
      const payload: StatusPayload = {
        ...shifted,
        environments: shifted.environments.map((env) => withDerivedFacts({ ...env, recording: { enabled: true } })),
      };
      if (variant.linuxOwner) {
        Object.assign(payload, { simctlAvailable: false, deviceLeases: [], archived: [] });
      }
      const archived = payload.archived ?? [];
      payload.archivedUsage = {
        count: archived.length,
        bytes: archived.reduce((sum, archive) => sum + archive.bytes.total, 0),
        byKind: {
          logs: archived.reduce((sum, archive) => sum + archive.bytes.logs, 0),
          recordings: archived.reduce((sum, archive) => sum + archive.bytes.recordings, 0),
          agentActions: archived.reduce((sum, archive) => sum + archive.bytes.agentActions, 0),
          record: archived.reduce((sum, archive) => sum + archive.bytes.record, 0),
        },
      };
      if (!variant.linuxOwner) return payload;
      const environments = payload.environments.filter((env) => LINUX_OWNER_ROOT.test(env.path));
      const live = environments.filter((env) => env.live);
      return {
        ...payload,
        environments,
        unprovisionedWorktrees: payload.unprovisionedWorktrees.filter((facts) => LINUX_OWNER_ROOT.test(facts.path)),
        capacity: {
          ...payload.capacity,
          liveCount: live.length,
          committedMb: live.reduce((sum, env) => sum + env.memoryMb, 0),
        },
      };
    };

    const sent: unknown[] = [];
    const deferred: Array<() => void> = [];
    let nextSub = 1;
    const handlers = fakeMod.createFakeHandlers(
      {
        kind: 'mock',
        fixtures,
        statusViews,
        status: assembleStatus,
        shiftMs,
        logsFor: () => fixtures.logs,
        notifications: [],
        notificationLog: 'mock',
        readOnly: false,
        recordingEnabled: true,
        busy: new Set(),
        freeGb: () => 212,
        historyFreeGb: 212,
        changedFiles: () => [],
        diffPatches: () => [],
        hello: {
          server: { name: 'studio', version: '0.0.0-mock', stim: fixtures.stimVersion, home: fixtures.home },
          hostCapabilities: ['physical-ios', 'physical-android'],
          features: [],
          device: { id: 'abcd1234', name: 'Phone' },
        },
      },
      {
        send: (message) => sent.push(message),
        every: () => `s${nextSub++}`,
        later: (fn) => deferred.push(fn),
        active: () => true,
        stop: () => {},
      },
    );

    const environments = assembleStatus().environments;
    expect(environments.some((env) => env.path === '/Users/dev/Developer/hosted-ios')).toBe(!variant.linuxOwner);
    expect(environments.some((env) => env.path === '/Users/dev/Developer/hosted-android')).toBe(!variant.linuxOwner);
    expect(environments.some((env) => LINUX_OWNER_ROOT.test(env.path))).toBe(true);

    const workspacesSubscribe = handlers['workspaces.subscribe'];
    const workspaceSubscribe = handlers['workspace.subscribe'];
    assert(workspacesSubscribe && workspaceSubscribe, 'expected subscribe handlers');
    expect(workspacesSubscribe({}).result).toBeDefined();
    for (const env of environments) {
      expect(workspaceSubscribe({ workspace: env.path }).result).toBeDefined();
    }
    for (const run of deferred) run();

    const workspacesEvent = sent.find((message) => isJsonObject(message) && message.event === 'workspaces');
    const workspaceEvents = sent.filter((message) => isJsonObject(message) && message.event === 'workspace');
    assert(workspacesEvent, `expected workspaces event for mock fixture set ${variant.name}`);
    expect(workspaceEvents).toHaveLength(environments.length);
    for (const event of sent) {
      expect(validate(event), `invalid event for mock fixture set ${variant.name}`).toBe(true);
    }
  }
});

test('the generated overlays reject a hosted offer with neither choice nor decline', () => {
  const validator = new Ajv2020({ strict: false });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const validate = validator.getSchema('protocol#/$defs/HostedDeviceOffer');
  assert(validate, 'expected HostedDeviceOffer validator');

  const offer = {
    platform: 'ios',
    choice: {
      deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
      runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-26-0',
      deviceType: 'iPhone 17 Pro',
      runtime: 'iOS 26.0',
      architecture: 'arm64',
    },
    declined: null,
    resources: {
      cpus: 10,
      loadPerCore: 0.4,
      memoryFreeBytes: 8 * 1024 ** 3,
      memoryPressure: 'normal',
      workerDiskFreeBytes: 100 * 1024 ** 3,
    },
    capacity: {
      running: 0,
      max: 2,
      available: 2,
    },
  };

  expect(validate(offer)).toBe(true);
  expect(validate({ ...offer, choice: null, declined: 'at capacity' })).toBe(true);
  expect(validate({ ...offer, choice: null, declined: null })).toBe(false);
});

function compileDefWithDefaults(defName: string) {
  const validator = new Ajv2020({ strict: false, validateFormats: false, useDefaults: true });
  validator.addSchema(protocolJsonSchema(), 'protocol');
  const validate = validator.getSchema(`protocol#/$defs/${defName}`);
  assert(validate, `expected ${defName} validator`);
  return validate;
}

test('control.begin params fill defaults with Ajv useDefaults', () => {
  const validate = compileDefWithDefaults('ControlBeginParams');
  const params: Record<string, unknown> = { workspace: '/work/app', platform: 'ios' };
  expect(validate(params)).toBe(true);
  expect(params).toEqual({
    workspace: '/work/app',
    platform: 'ios',
    slot: 'default',
    physical: false,
    takeOver: false,
  });
});

test('log filter params fill defaults with Ajv useDefaults', () => {
  const validateWorkspace = compileDefWithDefaults('WorkspaceLogFilter');
  const workspaceParams: Record<string, unknown> = { workspace: '/work/app' };
  expect(validateWorkspace(workspaceParams)).toBe(true);
  expect(workspaceParams).toEqual({ workspace: '/work/app', tail: 5000 });

  const validateArchive = compileDefWithDefaults('ArchiveLogFilter');
  const archiveParams: Record<string, unknown> = { archive: 'app--123' };
  expect(validateArchive(archiveParams)).toBe(true);
  expect(archiveParams).toEqual({ archive: 'app--123', tail: 5000 });
});

test('frame target params fill defaults with Ajv useDefaults', () => {
  const expectedDefaults = {
    slot: 'default',
    physical: false,
    deviceFrame: false,
    duoFrame: false,
    fps: 5,
    maxEdge: 1280,
    presence: false,
  };

  const validateWorkspace = compileDefWithDefaults('WorkspaceFrameTarget');
  const workspaceParams: Record<string, unknown> = { workspace: '/work/app', platform: 'ios' };
  expect(validateWorkspace(workspaceParams)).toBe(true);
  expect(workspaceParams).toEqual({ workspace: '/work/app', platform: 'ios', ...expectedDefaults });

  const validateArchive = compileDefWithDefaults('ArchiveFrameTarget');
  const archiveParams: Record<string, unknown> = { archive: 'app--123', platform: 'ios', at: 1000 };
  expect(validateArchive(archiveParams)).toBe(true);
  expect(archiveParams).toEqual({ archive: 'app--123', platform: 'ios', at: 1000, ...expectedDefaults });
});

test('build.plan params fill defaults with Ajv useDefaults', () => {
  const validate = compileDefWithDefaults('BuildPlanParams');
  const params: Record<string, unknown> = { workspace: '/work/app', platform: 'ios' };
  expect(validate(params)).toBe(true);
  expect(params).toEqual({ workspace: '/work/app', platform: 'ios', slot: 'default' });
});

test('push.register params fill defaults with Ajv useDefaults', () => {
  const validate = compileDefWithDefaults('PushRegisterParams');
  const params: Record<string, unknown> = {
    token: 'ExponentPushToken[abc123]',
    events: ['started'],
    ref: 'machine-1',
  };
  expect(validate(params)).toBe(true);
  expect(params).toEqual({
    token: 'ExponentPushToken[abc123]',
    events: ['started'],
    ref: 'machine-1',
    agentOnly: false,
    stuckMinutes: 15,
  });
});

const EXPECTED_SCHEMA_DEFAULTS: ReadonlyArray<readonly [string, string, unknown]> = [
  ['WorkspaceLogFilter', 'tail', 5000],
  ['ArchiveLogFilter', 'tail', 5000],
  ['WorkspaceFrameTarget', 'slot', 'default'],
  ['WorkspaceFrameTarget', 'physical', false],
  ['WorkspaceFrameTarget', 'deviceFrame', false],
  ['WorkspaceFrameTarget', 'duoFrame', false],
  ['WorkspaceFrameTarget', 'fps', 5],
  ['WorkspaceFrameTarget', 'maxEdge', 1280],
  ['WorkspaceFrameTarget', 'presence', false],
  ['ArchiveFrameTarget', 'slot', 'default'],
  ['ArchiveFrameTarget', 'physical', false],
  ['ArchiveFrameTarget', 'deviceFrame', false],
  ['ArchiveFrameTarget', 'duoFrame', false],
  ['ArchiveFrameTarget', 'fps', 5],
  ['ArchiveFrameTarget', 'maxEdge', 1280],
  ['ArchiveFrameTarget', 'presence', false],
  ['ControlBeginParams', 'slot', 'default'],
  ['ControlBeginParams', 'physical', false],
  ['ControlBeginParams', 'takeOver', false],
  ['BuildPlanParams', 'slot', 'default'],
  ['PushRegisterParams', 'agentOnly', false],
  ['PushRegisterParams', 'stuckMinutes', 15],
];

test('the generated protocol schema declares every expected default keyword at its schema path', () => {
  const { $defs } = protocolJsonSchema();
  assert(isJsonObject($defs));
  for (const [defName, property, expected] of EXPECTED_SCHEMA_DEFAULTS) {
    const def: unknown = $defs[defName];
    assert(isJsonObject(def) && isJsonObject(def.properties), `expected $defs.${defName}.properties`);
    const prop: unknown = def.properties[property];
    assert(isJsonObject(prop), `expected $defs.${defName}.properties.${property}`);
    expect(prop.default, `$defs.${defName}.properties.${property}.default`).toStrictEqual(expected);
  }
});
