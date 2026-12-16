import type { MessagePort } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import type { JsonObject } from '../src/feed.ts';
import { StatusFeed } from '../src/status-feed.ts';

it.each([
  { posted: 'nothing, so no child could have started, is a clean stop', messages: [], failure: null },
  {
    posted: 'started, is an unverified stop',
    messages: [{ started: true }],
    failure: 'The status worker ended before confirming that its adb and simctl children exited.',
  },
])('a status worker port that closes on stop after it posted $posted', async ({ messages, failure }) => {
  const feed = new StatusFeed({
    worker: 'unused',
    env: {},
    cwd: '/',
    spawn: ({ port }: { port: MessagePort }) => {
      for (const message of messages) port.postMessage(message);
      port.on('message', (message) => {
        if (message === 'stop') port.close();
      });
    },
  });
  feed.hold();
  const outcome = await feed.close().then(
    () => null,
    (error: Error) => error.message,
  );
  expect(outcome).toBe(failure);
});

it('closes a wedged spawned MessagePort after portStopGraceMs instead of hanging shutdown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let stoppedReceived = false;
  let closed = false;
  let resolveClosed!: () => void;
  const peerClosed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const feed = new StatusFeed({
    worker: 'unused',
    env: {},
    cwd: '/',
    portStopGraceMs: 5_000,
    spawn: ({ port }: { port: MessagePort }) => {
      port.postMessage({ started: true });
      port.on('message', (message) => {
        if (message === 'stop') stoppedReceived = true;
      });
      port.on('close', () => {
        closed = true;
        resolveClosed();
      });
    },
  });
  feed.hold();
  await new Promise((resolve) => setImmediate(resolve));
  const closePromise = feed.close().then(
    () => null,
    (error: Error) => error.message,
  );
  await vi.advanceTimersByTimeAsync(4_999);
  expect(stoppedReceived).toBe(true);
  expect(closed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await closePromise).toBe('The status worker ended before confirming that its adb and simctl children exited.');
  await peerClosed;
  expect(closed).toBe(true);
});

it('fails waiting subscribers and restarts a held worker that stalls before its first payload', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const ports: MessagePort[] = [];
    const feed = new StatusFeed({
      worker: 'unused',
      env: {},
      cwd: '/',
      startupTimeoutMs: 30_000,
      portStopGraceMs: 5_000,
      spawn: ({ port }: { port: MessagePort }) => {
        ports.push(port);
        port.postMessage({ started: true });
        if (ports.length === 1) {
          port.on('message', (message) => {
            if (message === 'stop') {
              port.postMessage({ stopped: true });
              port.close();
            }
          });
        } else {
          port.postMessage({ line: JSON.stringify({ environments: [] }) });
          port.on('message', (message) => {
            if (message === 'stop') {
              port.postMessage({ stopped: true });
              port.close();
            }
          });
        }
      },
    });
    const failed = vi.fn<(message: string) => void>();
    const item = vi.fn<(payload: JsonObject, text: string) => void>();
    feed.hold();
    feed.subscribe({ item, failed });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(failed).not.toHaveBeenCalled();
    expect(ports).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledWith('the status worker did not report in time');
    expect(item).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(ports).toHaveLength(2);
    const recovered = vi.fn<(payload: JsonObject, text: string) => void>();
    feed.subscribe({ item: recovered, failed });
    expect(recovered).toHaveBeenCalledWith({ environments: [] }, '{"environments":[]}');

    await feed.close();
  } finally {
    stderr.mockRestore();
  }
});

it('clears the startup watchdog once the first valid payload arrives', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const ports: MessagePort[] = [];
  const feed = new StatusFeed({
    worker: 'unused',
    env: {},
    cwd: '/',
    startupTimeoutMs: 30_000,
    spawn: ({ port }: { port: MessagePort }) => {
      ports.push(port);
      port.postMessage({ started: true });
      port.postMessage({ line: JSON.stringify({ environments: [] }) });
      port.on('message', (message) => {
        if (message === 'stop') {
          port.postMessage({ stopped: true });
          port.close();
        }
      });
    },
  });
  const failed = vi.fn<(message: string) => void>();
  const item = vi.fn<(payload: JsonObject, text: string) => void>();
  feed.hold();
  feed.subscribe({ item, failed });

  await vi.advanceTimersByTimeAsync(60_000);
  expect(item).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
  expect(ports).toHaveLength(1);

  await feed.close();
});
