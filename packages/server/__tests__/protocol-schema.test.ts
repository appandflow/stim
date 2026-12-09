import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { generateNoiseKeyPair } from '@stim-cli/core/noise';
import { isJsonObject } from '@stim-cli/core/state';
import { METHODS, protocolJsonSchema } from '../src/protocol.ts';

const generator = fileURLToPath(new URL('../../../scripts/generate-protocol-schema.mjs', import.meta.url));
const demoServerModule = fileURLToPath(new URL('../../../apps/demo-server/src/demo.ts', import.meta.url));
const demoFixturesModule = fileURLToPath(new URL('../../../apps/demo-server/test/load-fixtures.ts', import.meta.url));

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

test('demo-server initial workspaces snapshot matches ServerEvent in the generated schema', async () => {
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
  const fixturesMod: { loadFixtures: () => unknown } = await import(demoFixturesModule);
  const machine = new demoMod.DemoMachine(fixturesMod.loadFixtures(), 'Demo Mac', {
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
  } finally {
    connection.close();
  }
  const event = received.find((message) => isJsonObject(message) && message.event === 'workspaces');
  assert(event, 'expected an initial workspaces event from DemoMachine');
  expect(validate(event)).toBe(true);
});

test('the generated overlays reject a hosted offer with neither choice nor decline', () => {
  const validate = new Ajv2020({ strict: false }).compile({
    ...protocolJsonSchema(),
    $ref: '#/$defs/HostedDeviceOffer',
  });
  expect(validate({ choice: null, declined: null })).toBe(false);
});
