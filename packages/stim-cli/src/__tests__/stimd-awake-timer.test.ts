import { awakeTimeout, watchSleep } from '../stimd/awake-timer.ts';

const MINUTE_MS = 60_000;

test('ten awake minutes fire the timer, and not one step earlier', async () => {
  const fire = vi.fn<() => void>();
  awakeTimeout(10 * MINUTE_MS, fire);

  await vi.advanceTimersByTimeAsync(10 * MINUTE_MS - 5000);
  expect(fire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fire).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
  expect(fire).toHaveBeenCalledTimes(1);
});

test('an overnight sleep after nine awake minutes does not fire the timer; one more awake minute does', async () => {
  let asleep = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + asleep);
  const fire = vi.fn<() => void>();
  awakeTimeout(10 * MINUTE_MS, fire);

  await vi.advanceTimersByTimeAsync(9 * MINUTE_MS);
  asleep += 8 * 60 * MINUTE_MS;
  await vi.advanceTimersByTimeAsync(5000);
  expect(fire).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(MINUTE_MS - 5000);
  expect(fire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fire).toHaveBeenCalledTimes(1);
});

test('watchSleep fires on monotonic sleep gaps and wall clock steps, not on ordinary awake ticks', async () => {
  let monoOffset = 0;
  let wallOffset = 0;
  const monoNow = performance.now.bind(performance);
  const wallNow = Date.now.bind(Date);
  vi.spyOn(performance, 'now').mockImplementation(() => monoNow() + monoOffset);
  vi.spyOn(Date, 'now').mockImplementation(() => wallNow() + wallOffset);
  const wakes: number[] = [];
  const watch = watchSleep((at) => wakes.push(at));
  try {
    await vi.advanceTimersByTimeAsync(3 * MINUTE_MS);
    expect(wakes).toEqual([]);

    monoOffset += 2 * MINUTE_MS;
    wallOffset += 2 * MINUTE_MS;
    watch.check();
    expect(wakes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(wakes).toHaveLength(1);

    // Linux suspend advances wall time while CLOCK_MONOTONIC pauses.
    wallOffset += 2 * MINUTE_MS;
    await vi.advanceTimersByTimeAsync(5000);
    expect(wakes).toHaveLength(2);

    wallOffset -= 2 * MINUTE_MS;
    watch.check();
    expect(wakes).toHaveLength(3);
  } finally {
    watch.stop();
  }
  monoOffset += 5 * MINUTE_MS;
  await vi.advanceTimersByTimeAsync(5000);
  expect(wakes).toHaveLength(3);
});
