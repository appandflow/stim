import { setImmediate } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { startKitWorker } from '../kit-host.ts';

const href = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

const ios = `{
  cacheIneligible: 'owned by the fixture',
  configurationProblem() { return null },
  bundleId() { return this.cacheIneligible },
  simulator() { return null },
  incremental() {},
  build() {},
  result() {},
  doctor() {},
}`;

const start = (source: string, options: Partial<Parameters<typeof startKitWorker>[0]> = {}) =>
  startKitWorker({
    href: href(source),
    factory: 'createProjectPlugin',
    env: {},
    project: { id: 'fixture', root: '/fixture' },
    ...options,
  });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function opened(result: ReturnType<typeof start>) {
  const worker = await result;
  if ('unavailable' in worker) throw new Error(worker.unavailable);
  onTestFinished(() => worker.terminate());
  return worker;
}

test('a project factory receives its host, keeps the iOS receiver and round-trips undefined', async () => {
  const worker = await opened(
    start(
      `
    export async function createProjectPlugin(host) {
      if (host.root !== '/fixture' || !(host.signal instanceof AbortSignal) || host.signal.aborted)
        throw new Error('missing project scope');
      if (await host.exec() !== undefined) throw new Error('undefined host result lost');
      return { ios: ${ios} };
    }
  `,
      { host: { exec: () => undefined } },
    ),
  );

  expect(worker.id).toBe('fixture');
  expect(worker.project).toEqual({ cacheIneligible: 'owned by the fixture' });
  expect(await worker.call('bundleId')).toBe('owned by the fixture');
  expect(await worker.call('incremental')).toBeUndefined();
  expect(await worker.call('simulator')).toBeNull();
});

test('legacy kits receive input.host and still normalize undefined to null', async () => {
  const worker = await opened(
    start(
      `
    export function createLegacy(input) {
      if (input.marker !== 'legacy') throw new Error('missing legacy input');
      return { id: 'legacy', read: () => input.host.read(), empty() {} };
    }
  `,
      {
        project: undefined,
        factory: 'createLegacy',
        input: { marker: 'legacy' },
        host: { read: () => undefined },
        capabilities: ['read', 'empty'],
      },
    ),
  );
  expect(worker.id).toBe('legacy');
  expect(await worker.call('read')).toBeNull();
  expect(await worker.call('empty')).toBeNull();
});

test.each([
  ['delete checked.build', /ios has no build\(\) function/],
  [
    "Object.defineProperty(checked, 'cacheIneligible', { get() { throw new Error('metadata getter') } })",
    /metadata getter/,
  ],
  ['checked.cacheIneligible = false', /ios.cacheIneligible is not a string/],
])('project startup refuses invalid iOS shape and awaits disposal (%s)', async (change, error) => {
  let disposed = false;
  const result = await start(
    `
    export function createProjectPlugin() {
      const checked = ${ios};
      ${change};
      return { ios: checked };
    }
  `,
    {
      async disposeHost() {
        await setImmediate();
        disposed = true;
      },
    },
  );
  expect(result).toEqual({ unavailable: expect.stringMatching(error) });
  expect(disposed).toBe(true);
});

test('startup timeout stops a synchronous worker loop and drains the host before returning', async () => {
  let disposed = false;
  const result = await start('while (true) {}', {
    timeoutMs: 1_000,
    async disposeHost() {
      await setImmediate();
      disposed = true;
    },
  });
  expect(disposed).toBe(true);
  expect(result).toEqual({ unavailable: 'the module did not load within 1000ms' });
});

test.each(['timeout', 'exit', 'cancel'] as const)('member %s waits for parent host work to drain', async (ending) => {
  const controller = new AbortController();
  const started = deferred();
  const disposing = deferred();
  const drain = deferred();
  onTestFinished(() => drain.resolve());
  let disposals = 0;
  const worker = await opened(
    start(
      `
    export function createProjectPlugin(host) {
      return { ios: { ...${ios}, async build() {
        await host.exec();
        ${ending === 'exit' ? 'process.exit(7);' : 'await new Promise(() => {});'}
      } } };
    }
  `,
      {
        project: { id: 'fixture', root: '/fixture', signal: controller.signal, memberTimeoutMs: 1_000 },
        host: {
          exec() {
            started.resolve();
            return ending === 'exit' ? undefined : drain.promise;
          },
        },
        async disposeHost() {
          disposals++;
          disposing.resolve();
          await drain.promise;
        },
      },
    ),
  );

  let settled = false;
  const result = worker.call('build').catch((error: unknown) => {
    settled = true;
    return error;
  });
  try {
    await started.promise;
    if (ending === 'cancel') controller.abort();
    await disposing.promise;
    await setImmediate();
    expect(settled).toBe(false);
  } finally {
    drain.resolve();
  }
  expect(await result).toEqual(
    new Error(
      {
        timeout: 'the call did not finish within 1000ms',
        exit: 'the worker exited with code 7',
        cancel: 'the project operation was aborted',
      }[ending],
    ),
  );
  await worker.terminate();
  expect(disposals).toBe(1);
});

test('worker stdout is forwarded to parent stderr', async () => {
  const stdout = vi.spyOn(process.stdout, 'write');
  const stderr = vi.spyOn(process.stderr, 'write');
  onTestFinished(() => {
    stdout.mockRestore();
    stderr.mockRestore();
  });
  const marker = 'project plugin fixture output';
  const containsMarker = ([chunk]: [unknown, ...unknown[]]) => String(chunk).includes(marker);
  await opened(
    start(`
    console.log('${marker}');
    export function createProjectPlugin() { return { ios: ${ios} }; }
  `),
  );
  await vi.waitFor(() => expect(stderr.mock.calls.some(containsMarker)).toBe(true));
  expect(stdout.mock.calls.some(containsMarker)).toBe(false);
});
