import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseClaim, tryAcquireClaim, type ClaimHandle } from '@stim-cli/core/ownership-claim';
import * as stimSelf from 'stim/internal/api-self';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ControlHub, type Controller, type InputCommand } from '../src/control.ts';
import { FramePool, type Device } from '../src/frames.ts';
import type { PresenceParticipant, ServerMessage } from '../src/protocol.ts';
import * as stimCommand from '../src/stim-command.ts';

const device: Device = { platform: 'ios', udid: 'SIM-UDID', foldable: false };

let home: string;
let claim: ClaimHandle;
let frames: FramePool;
let hub: ControlHub;
let sent: Record<string, unknown>[];
let attached: number;

function controller(id: string): Controller & { ended: ServerMessage[] } {
  const ended: ServerMessage[] = [];
  return { device: { id, name: id }, send: (message) => ended.push(message), ended };
}

async function begin(owner: Controller): Promise<string> {
  const begun = await hub.beginHosted(
    owner,
    { workspace: '/client/app', platform: 'ios' },
    home,
    device,
    frames,
    () => true,
    claim,
  );
  if ('code' in begun) throw new Error(begun.message);
  return begun.session;
}

const touch = (phase: 'down' | 'move' | 'up', x: number): InputCommand => ({ input: 'touch', phase, x, y: 0.5 });
const touches = () => sent.filter((command) => command.input === 'touch').map((command) => [command.phase, command.x]);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-control-shared-'));
  const acquired = tryAcquireClaim({ root: join(home, 'session.claims'), mode: 'exclusive' }).acquired;
  if (!acquired) throw new Error('no session claim');
  claim = acquired;
  sent = [];
  attached = 0;
  frames = new FramePool(process.env);
  vi.spyOn(frames, 'control').mockImplementation(() => {
    attached++;
    return {
      send: (command) => sent.push(command),
      keys: () => true,
      clipboard: async () => null,
      detach: () => attached--,
    };
  });
  vi.spyOn(frames, 'litDisplay').mockReturnValue(0);
  hub = new ControlHub({
    frameHelper: () => null,
    env: process.env,
    stimCli: join(home, 'unused-cli.mjs'),
    frames,
    subscribeStatus: () => () => {},
    audit: () => {},
    lockLimits: { timeoutMs: 1000, maxOutputBytes: 1024 },
    idleMs: 60_000,
    renewMs: 60_000,
    leaseFor: '1m',
    foldHelper: async () => join(home, 'sim-fold'),
    foldTimeoutMs: 5000,
    conflict: () => {},
  });
});

afterEach(async () => {
  await hub.close();
  await frames.close();
  vi.restoreAllMocks();
  releaseClaim(claim);
  rmSync(home, { recursive: true, force: true });
});

it('accepts two clients that begin controlling one device at once, and one ending leaves the other', async () => {
  const desktop = controller('desktop');
  const phone = controller('phone');
  const [first, second] = await Promise.all([begin(desktop), begin(phone)]);
  expect(first).not.toBe(second);
  expect(attached).toBe(1);

  expect(hub.endById(desktop, first)).toBe(true);
  expect(attached).toBe(1);
  expect(await hub.input(phone, second, { input: 'text', text: 'hi' })).toBeNull();
  expect(sent).toContainEqual({ input: 'text', text: 'hi' });
  expect(phone.ended).toEqual([]);

  hub.endById(phone, second);
  expect(attached).toBe(0);
});

it("keeps each client's touches to its own gesture on the device's one pointer", async () => {
  const desktop = controller('desktop');
  const phone = controller('phone');
  const mine = await begin(desktop);
  const theirs = await begin(phone);

  expect(await hub.input(desktop, mine, touch('down', 0.1))).toBeNull();
  expect(await hub.input(phone, theirs, touch('down', 0.9))).toMatchObject({ code: 'device-busy', busy: 'Host' });
  expect(await hub.input(phone, theirs, touch('up', 0.9))).toBeNull();
  expect(await hub.input(desktop, mine, touch('move', 0.2))).toBeNull();
  expect(touches()).toEqual([
    ['down', 0.1],
    ['move', 0.2],
  ]);

  hub.endById(desktop, mine);
  expect(touches().at(-1)).toEqual(['up', 0.2]);
  expect(await hub.input(phone, theirs, touch('down', 0.9))).toBeNull();
  expect(touches().at(-1)).toEqual(['down', 0.9]);
});

it("keeps one share viewer's up from lifting another client's finger", async () => {
  const share = controller('share-1');
  const desktop = controller('desktop');
  const viewers = await begin(share);
  const mine = await begin(desktop);
  const viewer: PresenceParticipant = { id: 'share-1-v1', kind: 'viewer', name: 'Ada', color: 2 };

  expect(await hub.input(desktop, mine, touch('down', 0.1))).toBeNull();
  expect(await hub.input(share, viewers, touch('up', 0.5), viewer)).toBeNull();
  expect(await hub.input(share, viewers, touch('down', 0.5), viewer)).toMatchObject({ busy: 'Host' });
  expect(await hub.input(desktop, mine, touch('up', 0.1))).toBeNull();
  expect(await hub.input(share, viewers, touch('down', 0.5), viewer)).toBeNull();
  expect(await hub.input(desktop, mine, touch('down', 0.3))).toMatchObject({ busy: 'Ada' });
  expect(touches()).toEqual([
    ['down', 0.1],
    ['up', 0.1],
    ['down', 0.5],
  ]);
});

it('turns the device keyboard off again when the session that turned it on ends, before the input closes', async () => {
  const desktop = controller('desktop');
  const id = await begin(desktop);
  hub.deviceKeyboard(desktop, id, true);
  expect(sent.at(-1)).toEqual({ input: 'deviceKeyboard', enabled: true });
  hub.endById(desktop, id);
  expect(sent.at(-1)).toEqual({ input: 'deviceKeyboard', enabled: false });
  expect(attached).toBe(0);

  const phone = controller('phone');
  const next = await begin(phone);
  const before = sent.length;
  hub.endById(phone, next);
  expect(sent).toHaveLength(before);
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function localControlHub(framesPool: FramePool): ControlHub {
  const status = {
    environments: [
      {
        path: '/client/app',
        ios: { udid: 'SIM-UDID', name: 'iPhone 16', owned: true, state: 'Booted' },
      },
    ],
  };
  return new ControlHub({
    frameHelper: () => null,
    env: process.env,
    stimCli: join(home, 'unused-cli.mjs'),
    frames: framesPool,
    subscribeStatus: (listener) => {
      listener.item(status, JSON.stringify(status));
      return () => {};
    },
    audit: () => {},
    lockLimits: { timeoutMs: 1000, maxOutputBytes: 1024 },
    idleMs: 300_000,
    renewMs: 60_000,
    leaseFor: '2m',
    foldHelper: async () => join(home, 'sim-fold'),
    foldTimeoutMs: 5000,
    conflict: () => {},
  });
}

function grantedLockOutcome(): stimCommand.CommandOutcome {
  return {
    ok: true,
    stdout: JSON.stringify({
      grantedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }),
  };
}

it('awaits a failed openDevice rollback unlock before a subsequent begin acquires a new lease', async () => {
  const localHub = localControlHub(frames);
  let leaseHeld = false;
  const events: string[] = [];
  const rollbackUnlock = deferred();
  let lockCount = 0;
  let unlockCount = 0;

  vi.spyOn(frames, 'control').mockImplementationOnce(() => null);
  vi.spyOn(stimCommand, 'runStim').mockImplementation(() => {
    const id = ++lockCount;
    events.push(`lock:${id}`);
    leaseHeld = true;
    return { outcome: Promise.resolve(grantedLockOutcome()), cancel: async () => {} };
  });
  const originalStim = stimSelf.createLocalStim;
  vi.spyOn(stimSelf, 'createLocalStim').mockImplementation((options) => ({
    ...originalStim(options),
    unlockDevice: async () => {
      const id = ++unlockCount;
      events.push(`unlock:${id}:start`);
      if (id === 1) await rollbackUnlock.promise;
      leaseHeld = false;
      events.push(`unlock:${id}:done`);
      return [];
    },
  }));

  try {
    const first = await localHub.begin(
      controller('desktop'),
      { workspace: '/client/app', platform: 'ios' },
      home,
      () => true,
    );
    expect(first).toMatchObject({ code: 'action-failed' });
    expect(events).toEqual(['lock:1', 'unlock:1:start']);

    const phone = controller('phone');
    const secondAttempt = localHub.begin(phone, { workspace: '/client/app', platform: 'ios' }, home, () => true);
    await flushMicrotasks();
    expect(lockCount).toBe(1);

    rollbackUnlock.resolve();
    const second = await secondAttempt;
    expect(second).not.toHaveProperty('code');
    if ('code' in second) throw new Error(second.message);
    expect(events).toEqual(['lock:1', 'unlock:1:start', 'unlock:1:done', 'lock:2']);
    expect(leaseHeld).toBe(true);

    localHub.endById(phone, second.session);
    await localHub.close();
    expect(leaseHeld).toBe(false);
  } finally {
    rollbackUnlock.resolve();
    await localHub.close();
  }
});

it('skips overlapping lease renewals so closeIfUnused waits for the in-flight renew before unlocking', async () => {
  const localHub = localControlHub(frames);
  let leaseHeld = false;
  const events: string[] = [];
  const renew1 = deferred<stimCommand.CommandOutcome>();
  const renew2 = deferred<stimCommand.CommandOutcome>();
  let lockCount = 0;

  vi.spyOn(stimCommand, 'runStim').mockImplementation(() => {
    const id = ++lockCount;
    events.push(`lock:${id}:start`);
    if (id === 1) {
      leaseHeld = true;
      events.push('lock:1:done');
      return { outcome: Promise.resolve(grantedLockOutcome()), cancel: async () => {} };
    }
    const gate = id === 2 ? renew1 : id === 3 ? renew2 : null;
    if (!gate) {
      leaseHeld = true;
      events.push(`lock:${id}:done`);
      return { outcome: Promise.resolve(grantedLockOutcome()), cancel: async () => {} };
    }
    return {
      outcome: gate.promise.then((result) => {
        leaseHeld = true;
        events.push(`lock:${id}:done`);
        return result;
      }),
      cancel: async () => {},
    };
  });
  const originalStim = stimSelf.createLocalStim;
  vi.spyOn(stimSelf, 'createLocalStim').mockImplementation((options) => ({
    ...originalStim(options),
    unlockDevice: async () => {
      events.push('unlock');
      leaseHeld = false;
      return [];
    },
  }));

  try {
    const desktop = controller('desktop');
    const begun = await localHub.begin(desktop, { workspace: '/client/app', platform: 'ios' }, home, () => true);
    expect(begun).not.toHaveProperty('code');
    if ('code' in begun) throw new Error(begun.message);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lockCount).toBe(2);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lockCount).toBe(2);

    renew1.resolve(grantedLockOutcome());
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lockCount).toBe(3);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lockCount).toBe(3);

    localHub.endById(desktop, begun.session);
    const closed = localHub.close();
    await flushMicrotasks();
    expect(events).not.toContain('unlock');

    renew2.resolve(grantedLockOutcome());
    await closed;
    expect(events).toEqual([
      'lock:1:start',
      'lock:1:done',
      'lock:2:start',
      'lock:2:done',
      'lock:3:start',
      'lock:3:done',
      'unlock',
    ]);
    expect(leaseHeld).toBe(false);
  } finally {
    renew1.resolve(grantedLockOutcome());
    renew2.resolve(grantedLockOutcome());
    await localHub.close();
  }
});

it('scopes default-slot unlock to default and serializes replacement simulator lock behind prior slot rollback', async () => {
  let currentUdid = 'SIM-OLD';
  const localHub = new ControlHub({
    frameHelper: () => null,
    env: process.env,
    stimCli: join(home, 'unused-cli.mjs'),
    frames,
    subscribeStatus: (listener) => {
      const status = {
        environments: [
          {
            path: '/client/app',
            ios: { udid: currentUdid, name: 'iPhone 16', owned: true, state: 'Booted' },
          },
        ],
      };
      listener.item(status, JSON.stringify(status));
      return () => {};
    },
    audit: () => {},
    lockLimits: { timeoutMs: 1000, maxOutputBytes: 1024 },
    idleMs: 300_000,
    renewMs: 60_000,
    leaseFor: '2m',
    foldHelper: async () => join(home, 'sim-fold'),
    foldTimeoutMs: 5000,
    conflict: () => {},
  });

  const events: string[] = [];
  const unlockOptions: Array<{ platform?: string; slot?: string }> = [];
  const rollbackUnlock = deferred();
  let lockCount = 0;
  let unlockCount = 0;

  vi.spyOn(frames, 'control').mockImplementationOnce(() => null);
  vi.spyOn(stimCommand, 'runStim').mockImplementation(() => {
    const id = ++lockCount;
    events.push(`lock:${id}`);
    return { outcome: Promise.resolve(grantedLockOutcome()), cancel: async () => {} };
  });
  const originalStim = stimSelf.createLocalStim;
  vi.spyOn(stimSelf, 'createLocalStim').mockImplementation((options) => ({
    ...originalStim(options),
    unlockDevice: async (unlock) => {
      const id = ++unlockCount;
      unlockOptions.push({ platform: unlock?.platform, slot: unlock?.slot });
      events.push(`unlock:${id}:start`);
      if (id === 1) await rollbackUnlock.promise;
      events.push(`unlock:${id}:done`);
      return [];
    },
  }));

  try {
    const first = await localHub.begin(
      controller('desktop'),
      { workspace: '/client/app', platform: 'ios' },
      home,
      () => true,
    );
    expect(first).toMatchObject({ code: 'action-failed' });
    expect(unlockOptions).toEqual([{ platform: 'ios', slot: 'default' }]);

    currentUdid = 'SIM-NEW';
    const phone = controller('phone');
    const secondAttempt = localHub.begin(phone, { workspace: '/client/app', platform: 'ios' }, home, () => true);
    await flushMicrotasks();
    expect(lockCount).toBe(1);

    rollbackUnlock.resolve();
    const second = await secondAttempt;
    expect(second).not.toHaveProperty('code');
    expect(events).toEqual(['lock:1', 'unlock:1:start', 'unlock:1:done', 'lock:2']);
  } finally {
    rollbackUnlock.resolve();
    await localHub.close();
  }
});

it('rolls back an acquired lease when frames.control throws synchronously', async () => {
  const localHub = localControlHub(frames);
  let leaseHeld = false;

  vi.spyOn(frames, 'control').mockImplementationOnce(() => {
    throw new Error('helper spawn failed');
  });
  vi.spyOn(stimCommand, 'runStim').mockImplementation(() => {
    leaseHeld = true;
    return { outcome: Promise.resolve(grantedLockOutcome()), cancel: async () => {} };
  });
  const originalStim = stimSelf.createLocalStim;
  vi.spyOn(stimSelf, 'createLocalStim').mockImplementation((options) => ({
    ...originalStim(options),
    unlockDevice: async () => {
      leaseHeld = false;
      return [];
    },
  }));

  try {
    await expect(
      localHub.begin(controller('desktop'), { workspace: '/client/app', platform: 'ios' }, home, () => true),
    ).rejects.toThrow('helper spawn failed');
    await localHub.close();
    expect(leaseHeld).toBe(false);
  } finally {
    await localHub.close();
  }
});

it('does not acquire a lease when status resolves after close()', async () => {
  let emitStatus!: (payload: Record<string, unknown>) => void;
  const localHub = new ControlHub({
    frameHelper: () => null,
    env: process.env,
    stimCli: join(home, 'unused-cli.mjs'),
    frames,
    subscribeStatus: (listener) => {
      emitStatus = (payload) => listener.item(payload, JSON.stringify(payload));
      return () => {};
    },
    audit: () => {},
    lockLimits: { timeoutMs: 1000, maxOutputBytes: 1024 },
    idleMs: 300_000,
    renewMs: 60_000,
    leaseFor: '2m',
    foldHelper: async () => join(home, 'sim-fold'),
    foldTimeoutMs: 5000,
    conflict: () => {},
  });

  const lockSpy = vi.spyOn(stimCommand, 'runStim').mockImplementation(() => ({
    outcome: Promise.resolve(grantedLockOutcome()),
    cancel: async () => {},
  }));

  try {
    const pending = localHub.begin(
      controller('desktop'),
      { workspace: '/client/app', platform: 'ios' },
      home,
      () => true,
    );
    await localHub.close();
    emitStatus({
      environments: [
        {
          path: '/client/app',
          ios: { udid: 'SIM-UDID', name: 'iPhone 16', owned: true, state: 'Booted' },
        },
      ],
    });
    const result = await pending;
    expect(result).toMatchObject({ code: 'action-failed', message: 'stim-server is stopping.' });
    expect(lockSpy).not.toHaveBeenCalled();
  } finally {
    await localHub.close();
  }
});

it('passes --slot default explicitly when acquiring and renewing a default-slot lease', async () => {
  const localHub = new ControlHub({
    frameHelper: () => null,
    env: process.env,
    stimCli: join(home, 'unused-cli.mjs'),
    frames,
    subscribeStatus: (listener) => {
      const payload = {
        environments: [
          {
            path: '/client/app',
            android: { serial: 'emulator-5554', name: 'Pixel_9', owned: true, state: 'detected' },
          },
        ],
      };
      listener.item(payload, JSON.stringify(payload));
      return () => {};
    },
    audit: () => {},
    lockLimits: { timeoutMs: 1000, maxOutputBytes: 1024 },
    idleMs: 300_000,
    renewMs: 60_000,
    leaseFor: '2m',
    foldHelper: async () => join(home, 'sim-fold'),
    foldTimeoutMs: 5000,
    conflict: () => {},
  });

  const lockArgs: string[][] = [];
  vi.spyOn(stimCommand, 'runStim').mockImplementation((_cli, _env, args) => {
    lockArgs.push([...args]);
    return { outcome: Promise.resolve(grantedLockOutcome()), cancel: async () => {} };
  });
  const originalStim = stimSelf.createLocalStim;
  vi.spyOn(stimSelf, 'createLocalStim').mockImplementation((options) => ({
    ...originalStim(options),
    unlockDevice: async () => [],
  }));

  try {
    const desktop = controller('desktop');
    const begun = await localHub.begin(desktop, { workspace: '/client/app', platform: 'android' }, home, () => true);
    expect(begun).not.toHaveProperty('code');
    if ('code' in begun) throw new Error(begun.message);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lockArgs).toHaveLength(2);
    for (const args of lockArgs) {
      const slotIndex = args.indexOf('--slot');
      expect(slotIndex).toBeGreaterThan(-1);
      expect(args[slotIndex + 1]).toBe('default');
    }
  } finally {
    await localHub.close();
  }
});
