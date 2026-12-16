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

it('fails waiting subscribers, stops the stalled worker, and restarts a held worker after verified stop', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const ports: MessagePort[] = [];
    let firstStopReceived = false;
    let firstClosed = false;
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
              firstStopReceived = true;
              port.postMessage({ stopped: true });
              port.close();
            }
          });
          port.on('close', () => {
            firstClosed = true;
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
    await new Promise((resolve) => setImmediate(resolve));
    expect(failed).toHaveBeenCalledWith('the status worker did not report in time');
    expect(item).not.toHaveBeenCalled();
    expect(firstStopReceived).toBe(true);
    expect(firstClosed).toBe(true);
    expect(ports).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ports).toHaveLength(2);
    const recovered = vi.fn<(payload: JsonObject, text: string) => void>();
    feed.subscribe({ item: recovered, failed });
    expect(recovered).toHaveBeenCalledWith({ environments: [] }, '{"environments":[]}');

    await feed.close();
  } finally {
    stderr.mockRestore();
  }
});

it.each([
  { label: 'after posting started', postsStarted: true },
  { label: 'before posting started (delayed worker startup)', postsStarted: false },
])(
  'does not accumulate replacement workers when a startup-stalled spawned worker never acknowledges stop $label',
  async ({ postsStarted }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const ports: MessagePort[] = [];
      let stopReceived = false;
      const feed = new StatusFeed({
        worker: 'unused',
        env: {},
        cwd: '/',
        startupTimeoutMs: 30_000,
        portStopGraceMs: 5_000,
        spawn: ({ port }: { port: MessagePort }) => {
          ports.push(port);
          if (postsStarted) port.postMessage({ started: true });
          port.on('message', (message) => {
            if (message === 'stop') stopReceived = true;
          });
        },
      });
      const failed = vi.fn<(message: string) => void>();
      const item = vi.fn<(payload: JsonObject, text: string) => void>();
      feed.hold();
      feed.subscribe({ item, failed });
      await new Promise((resolve) => setImmediate(resolve));

      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(failed).toHaveBeenCalledWith('the status worker did not report in time');
      expect(stopReceived).toBe(true);
      expect(ports).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(ports).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ports).toHaveLength(1);

      const laterFailed = vi.fn<(message: string) => void>();
      feed.subscribe({ item, failed: laterFailed });
      expect(laterFailed).not.toHaveBeenCalled();

      const cancelledFailed = vi.fn<(message: string) => void>();
      const cancelLater = feed.subscribe({ item, failed: cancelledFailed });
      cancelLater();

      await Promise.resolve();
      expect(laterFailed).toHaveBeenCalledWith(
        'The status worker ended before confirming that its adb and simctl children exited.',
      );
      expect(cancelledFailed).not.toHaveBeenCalled();
      expect(ports).toHaveLength(1);

      await expect(feed.close()).rejects.toThrow(
        'The status worker ended before confirming that its adb and simctl children exited.',
      );
    } finally {
      stderr.mockRestore();
    }
  },
);

it('waits for the timed-out worker stop when a failed listener calls close()', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const feed = new StatusFeed({
      worker: 'unused',
      env: {},
      cwd: '/',
      startupTimeoutMs: 30_000,
      portStopGraceMs: 5_000,
      spawn: ({ port }: { port: MessagePort }) => {
        port.postMessage({ started: true });
      },
    });
    let closeOutcome: Promise<string | null> | null = null;
    feed.subscribe({
      item: vi.fn<(payload: JsonObject, text: string) => void>(),
      failed: () => {
        closeOutcome = feed.close().then(
          () => null,
          (error: Error) => error.message,
        );
      },
    });
    await new Promise((resolve) => setImmediate(resolve));

    await vi.advanceTimersByTimeAsync(30_000);
    if (!closeOutcome) throw new Error('expected failed listener to call close()');
    const pendingClose: Promise<string | null> = closeOutcome;
    let settled = false;
    void pendingClose.then(() => {
      settled = true;
      return undefined;
    });

    await vi.advanceTimersByTimeAsync(4_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pendingClose).toBe(
      'The status worker ended before confirming that its adb and simctl children exited.',
    );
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

  await new Promise((resolve) => setImmediate(resolve));
  expect(item).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(item).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
  expect(ports).toHaveLength(1);

  await feed.close();
});
