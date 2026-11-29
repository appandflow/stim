import { DesktopReports } from '../src/desktop-reports.ts';
import { GC_REPORT_STALE_MS, type GcReportPartial } from '@stim-cli/core/state';
import type { DetailsRead } from '../src/machine-details.ts';
import type { DesktopReportSnapshot, DesktopReportTarget } from '../src/protocol.ts';

const caches: DesktopReports[] = [];
afterEach(() => {
  for (const cache of caches.splice(0)) cache.close();
  vi.clearAllTimers();
});

function deferred<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve: (value: T) => resolve(value) };
}

const TARGET: DesktopReportTarget = { report: 'doctor', cwd: '/app' };
const GC: DesktopReportTarget = { report: 'gc' };

test('invalidation joins a fresh read and never publishes an obsolete completion', async () => {
  const old = deferred<DetailsRead>();
  const fresh = deferred<DetailsRead>();
  let reads = 0;
  const snapshots: DesktopReportSnapshot[] = [];
  const cache = new DesktopReports(() => (++reads === 1 ? old.promise : fresh.promise));
  caches.push(cache);
  const before = cache.get(TARGET);
  cache.subscribe(TARGET, (snapshot) => snapshots.push(snapshot));
  cache.invalidate();
  const after = cache.get(TARGET);
  old.resolve({ ok: true, report: { version: 1 } });
  fresh.resolve({ ok: true, report: { version: 2 } });
  const results = await Promise.all([before, after]);
  expect(results.map((result) => result.value)).toEqual([{ version: 2 }, { version: 2 }]);
  expect(reads).toBe(2);
  expect(snapshots.map((snapshot) => ({ pending: snapshot.pending, value: snapshot.value }))).toEqual([
    { pending: true, value: null },
    { pending: false, value: { version: 2 } },
  ]);
});

test('cancelling one reader leaves the shared report available to another', async () => {
  const reply = deferred<DetailsRead>();
  const controller = new AbortController();
  const cache = new DesktopReports(() => reply.promise);
  caches.push(cache);
  const first = cache.get(TARGET, controller.signal);
  const other = cache.get(TARGET);
  const reason = new Error('client left');
  controller.abort(reason);
  await expect(first).rejects.toBe(reason);
  reply.resolve({ ok: true, report: { version: 7 } });
  expect((await other).value).toEqual({ version: 7 });
});

test('only active subscribers refresh on expiry, and close stops scheduled reads', async () => {
  vi.useFakeTimers();
  let reads = 0;
  const snapshots: DesktopReportSnapshot[] = [];
  const cache = new DesktopReports(async () => ({ ok: true, report: { version: ++reads } }), 100);
  caches.push(cache);
  const stop = cache.subscribe(TARGET, (snapshot) => snapshots.push(snapshot));
  await cache.get(TARGET);
  await vi.advanceTimersByTimeAsync(100);
  expect(snapshots.at(-1)?.value).toEqual({ version: 2 });
  stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toBe(2);
  expect((await cache.get(TARGET)).value).toEqual({ version: 3 });
  cache.subscribe(TARGET, (snapshot) => snapshots.push(snapshot));
  cache.invalidate();
  cache.close();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toBe(3);
  expect((await cache.get(TARGET)).error).toBeDefined();
});

test('unsubscribing cannot free a probe slot before the shared work drains', async () => {
  const loads: ReturnType<typeof deferred<DetailsRead>>[] = [];
  const snapshots: DesktopReportSnapshot[] = [];
  const cache = new DesktopReports(() => {
    const load = deferred<DetailsRead>();
    loads.push(load);
    return load.promise;
  });
  caches.push(cache);
  for (let i = 0; i < 40; i++)
    cache.subscribe({ report: 'doctor', cwd: `/app-${i}` }, (snapshot) => snapshots.push(snapshot))();
  await Promise.resolve();
  expect(loads).toHaveLength(4);
  expect((await cache.get({ report: 'doctor', cwd: '/overflow' })).error).toContain('4 shared reports');
  loads[0]?.resolve({ ok: true, report: { version: 1 } });
  await cache.get({ report: 'doctor', cwd: '/app-0' });
  const next = cache.get({ report: 'doctor', cwd: '/available' });
  await Promise.resolve();
  expect(loads).toHaveLength(5);
  for (const load of loads) load.resolve({ ok: true, report: { version: 2 } });
  expect((await next).value).toEqual({ version: 2 });
});

test('reclaims abandoned first reads after invalidation and unsubscribe', async () => {
  const loads: ReturnType<typeof deferred<DetailsRead>>[] = [];
  const cache = new DesktopReports(() => {
    const load = deferred<DetailsRead>();
    loads.push(load);
    return load.promise;
  });
  caches.push(cache);
  for (let i = 0; i < 8; i++) {
    const stop = cache.subscribe({ report: 'doctor', cwd: `/abandoned-${i}` }, () => {});
    await Promise.resolve();
    cache.invalidate();
    stop();
    loads.at(-1)?.resolve({ ok: true, report: { version: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
  }
  const final = cache.get(TARGET);
  await Promise.resolve();
  loads.at(-1)?.resolve({ ok: true, report: { version: 2 } });
  await final;
  expect(cache).toHaveProperty('entries.size', 1);
});

test('invalidation aborts the stale load so a waiting get takes only the fresh one', async () => {
  const signals: AbortSignal[] = [];
  const fresh = deferred<DetailsRead>();
  const cache = new DesktopReports((_target, signal) => {
    signals.push(signal);
    if (signals.length > 1) return fresh.promise;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ ok: false, message: 'aborted' }), { once: true }),
    );
  });
  caches.push(cache);
  const waiting = cache.get(TARGET);
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  cache.invalidate();
  expect(signals[0]?.aborted).toBe(true);
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  fresh.resolve({ ok: true, report: { version: 2 } });
  expect((await waiting).value).toEqual({ version: 2 });
});

function gcLoads() {
  const loads: {
    load: ReturnType<typeof deferred<DetailsRead>>;
    signal: AbortSignal;
    part: (part: GcReportPartial) => void;
  }[] = [];
  const load = (_target: DesktopReportTarget, signal: AbortSignal, part: (part: GcReportPartial) => void) => {
    const next = deferred<DetailsRead>();
    loads.push({ load: next, signal, part });
    return next.promise;
  };
  return { loads, load };
}

test('the gc report answers from its cache at once and a fresh request during a sweep gets one more sweep', async () => {
  vi.useFakeTimers({ now: 10 * GC_REPORT_STALE_MS });
  const { loads, load } = gcLoads();
  const seededAt = Date.now() - 2 * GC_REPORT_STALE_MS;
  const cache = new DesktopReports(load, undefined, undefined, () => ({ value: { version: 1 }, at: seededAt }));
  caches.push(cache);
  expect(await cache.get(GC)).toEqual({
    pending: false,
    value: { version: 1 },
    measuredAt: new Date(seededAt).toISOString(),
  });
  expect(loads).toHaveLength(0);
  cache.invalidate(GC);
  const startedAt = Date.now();
  expect((await cache.get(GC)).refreshing).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  cache.invalidate(GC);
  expect(loads).toHaveLength(1);
  expect(loads[0]?.signal.aborted).toBe(false);
  loads[0]?.load.resolve({ ok: true, report: { version: 2 } });
  await vi.waitFor(async () => expect((await cache.get(GC)).value).toEqual({ version: 2 }));
  expect(await cache.get(GC)).toEqual({
    pending: false,
    value: { version: 2 },
    measuredAt: new Date(startedAt).toISOString(),
    refreshing: true,
  });
  await vi.waitFor(() => expect(loads).toHaveLength(2));
  loads[1]?.load.resolve({ ok: true, report: { version: 3 } });
  await vi.waitFor(async () => expect(await cache.get(GC)).not.toHaveProperty('refreshing'));
  cache.invalidate();
  await Promise.resolve();
  expect(loads).toHaveLength(2);
  expect((await cache.get(GC)).refreshing).toBe(true);
});

test('a failed gc refresh keeps the last good report, waits before retrying, and with none is not pending', async () => {
  vi.useFakeTimers({ now: 10 * GC_REPORT_STALE_MS });
  const replies: DetailsRead[] = [
    { ok: false, message: 'first failed' },
    { ok: true, report: { version: 1 } },
    { ok: false, message: 'later failed' },
  ];
  let reads = 0;
  const cache = new DesktopReports(async () => {
    reads++;
    return replies.shift() ?? { ok: false, message: 'no reply left' };
  });
  caches.push(cache);
  expect(await cache.get(GC)).toEqual({ pending: true, value: null, refreshing: true });
  await vi.waitFor(async () => expect((await cache.get(GC)).error).toBe('first failed'));
  expect(await cache.get(GC)).toEqual({ pending: false, value: null, error: 'first failed' });
  cache.invalidate(GC);
  await cache.get(GC);
  await vi.waitFor(async () => expect((await cache.get(GC)).value).toEqual({ version: 1 }));
  cache.subscribe(GC, () => {});
  cache.invalidate(GC);
  await vi.waitFor(async () => expect((await cache.get(GC)).error).toBe('later failed'));
  expect((await cache.get(GC)).value).toEqual({ version: 1 });
  await vi.advanceTimersByTimeAsync(GC_REPORT_STALE_MS);
  expect(reads).toBe(3);
});

test('a seeded gc report never sweeps on its age and takes a newer report another writer cached', async () => {
  vi.useFakeTimers({ now: 10 * GC_REPORT_STALE_MS });
  const { loads, load } = gcLoads();
  let seeded = { value: { version: 1 }, at: Date.now() };
  const cache = new DesktopReports(load, undefined, undefined, () => seeded);
  caches.push(cache);
  const pushed: DesktopReportSnapshot[] = [];
  cache.subscribe(GC, (snapshot) => pushed.push(snapshot));
  await vi.advanceTimersByTimeAsync(3 * GC_REPORT_STALE_MS);
  expect((await cache.get(GC)).value).toEqual({ version: 1 });
  seeded = { value: { version: 2 }, at: Date.now() };
  expect(await cache.get(GC)).toEqual({
    pending: false,
    value: { version: 2 },
    measuredAt: new Date(seeded.at).toISOString(),
  });
  expect(pushed.at(-1)?.value).toEqual({ version: 2 });
  seeded = { value: { version: 0 }, at: Date.now() - 1 };
  expect((await cache.get(GC)).value).toEqual({ version: 2 });
  expect(loads).toHaveLength(0);
});

test('a gc sweep publishes each part it has read beside the last report, and drops them once it settles', async () => {
  vi.useFakeTimers({ now: 10 * GC_REPORT_STALE_MS });
  const { loads, load } = gcLoads();
  const cache = new DesktopReports(load);
  caches.push(cache);
  const pushed: DesktopReportSnapshot[] = [];
  cache.subscribe(GC, (snapshot) => pushed.push(snapshot));
  await vi.waitFor(() => expect(loads).toHaveLength(1));
  const measuredAt = new Date(Date.now()).toISOString();
  const sectionsAt = new Date(Date.now() + 1000).toISOString();
  loads[0]?.part({ measuredAt, part: 'plan', at: measuredAt, value: { mode: 'dry-run' } });
  loads[0]?.part({ measuredAt, part: 'sections', at: sectionsAt, value: { sections: { caches: [] } } });
  expect(pushed.at(-1)).toEqual({
    pending: true,
    value: null,
    refreshing: true,
    partial: {
      measuredAt,
      parts: { plan: measuredAt, sections: sectionsAt },
      value: { mode: 'dry-run', sections: { caches: [] } },
    },
  });
  loads[0]?.load.resolve({ ok: true, report: { mode: 'dry-run', sections: {}, inventory: null } });
  await vi.waitFor(() => expect(pushed.at(-1)).not.toHaveProperty('partial'));
  expect(pushed.at(-1)).toMatchObject({ pending: false, value: { inventory: null } });
});

test("a gc snapshot leaves out the parts a sweep read when they would carry it past Desktop's message limit", async () => {
  vi.useFakeTimers({ now: 10 * GC_REPORT_STALE_MS });
  const { loads, load } = gcLoads();
  const big = 'x'.repeat(9 * 1024 * 1024);
  const cache = new DesktopReports(load, undefined, undefined, () => ({ value: { sections: big }, at: Date.now() }));
  caches.push(cache);
  cache.invalidate(GC);
  await cache.get(GC);
  const measuredAt = new Date().toISOString();
  loads[0]?.part({ measuredAt, part: 'plan', at: measuredAt, value: { mode: 'dry-run' } });
  expect((await cache.get(GC)).partial?.parts).toEqual({ plan: measuredAt });
  loads[0]?.part({ measuredAt, part: 'sections', at: measuredAt, value: { sections: big } });
  const snapshot = await cache.get(GC);
  expect(snapshot).toMatchObject({ value: { sections: big }, refreshing: true });
  expect(snapshot).not.toHaveProperty('partial');
});

test.each([GC, undefined])(
  'an invalidation before the first read makes a recent seeded gc report sweep',
  async (target) => {
    vi.useFakeTimers({ now: 10 * GC_REPORT_STALE_MS });
    const { loads, load } = gcLoads();
    const cache = new DesktopReports(load, undefined, undefined, () => ({ value: { version: 1 }, at: Date.now() }));
    caches.push(cache);
    cache.invalidate(target);
    expect(await cache.get(GC)).toMatchObject({ value: { version: 1 }, refreshing: true });
    await vi.waitFor(() => expect(loads).toHaveLength(1));
  },
);
