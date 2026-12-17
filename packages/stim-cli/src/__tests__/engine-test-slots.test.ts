import { testSlotPath } from '@stim-cli/core/state';
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimFilesRemoveCommand, claimRemoveCommand } from '../ownership-claim.ts';
import { plantClaim } from './_factories.ts';
import { listBuildSlots } from '../engine/build-slots.ts';
import { acquireTestSlot, releaseTestSlot, testSlotUsage, tryAcquireTestSlot } from '../engine/test-slots.ts';
import { listTestWaiting, liveWaiters } from '../engine/wait-queue.ts';
import { slotUsageLines } from '../status.ts';
import { withIdleWorkspace, workspaceInUse } from '../workspace/in-use.ts';

let tmpHome: string;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'stim-test-slots-'));
  process.env.STIM_HOME = tmpHome;
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

test('two holders fill a two-slot cap and a third waits in arrival order, then takes the first freed slot', async () => {
  const first = tryAcquireTestSlot({ max: 2, root: '/w/first' });
  const second = tryAcquireTestSlot({ max: 2, root: '/w/second' });
  assert(first && second);
  expect([first.index, second.index]).toEqual([0, 1]);
  expect(tryAcquireTestSlot({ max: 2 })).toBeNull();

  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const third = acquireTestSlot({ max: 2, root: '/w/third', sleep: tick });
  await vi.waitFor(() => expect(liveWaiters('test')).toHaveLength(1));
  const fourth = acquireTestSlot({ max: 2, root: '/w/fourth', sleep: tick });
  await vi.waitFor(() => expect(liveWaiters('test')).toHaveLength(2));
  expect(listTestWaiting().map((waiter) => [waiter.position, waiter.workspace])).toEqual([
    [1, '/w/third'],
    [2, '/w/fourth'],
  ]);
  expect(testSlotUsage(2)).toMatchObject({ max: 2, inUse: 2 });

  releaseTestSlot(second);
  const thirdHandle = await third;
  expect(thirdHandle.slot?.projectRoot).toBe('/w/third');
  expect(thirdHandle.index).toBe(1);
  await vi.waitFor(() => expect(liveWaiters('test').map((holder) => holder.details.root)).toEqual(['/w/fourth']));

  releaseTestSlot(first);
  const fourthHandle = await fourth;
  expect(fourthHandle.slot?.projectRoot).toBe('/w/fourth');
  releaseTestSlot(thirdHandle);
  releaseTestSlot(fourthHandle);
  expect(liveWaiters('test')).toEqual([]);
  expect(listBuildSlots()).toEqual([]);
});

test('a slot whose holder cannot be identified refuses with the claim removal command, never a silent wait', async () => {
  const planted = plantClaim(
    testSlotPath(0),
    'exclusive',
    { pid: 4242, processToken: 'nonsense' },
    { details: { index: 0 } },
  );
  await expect(
    acquireTestSlot({
      max: 1,
      sleep: async () => {
        throw new Error('an unresolved slot must not make the run wait');
      },
    }),
  ).rejects.toMatchObject({
    code: 'STIM_CLAIM_REFUSED',
    message: expect.stringContaining(claimRemoveCommand(planted)),
  });
});

test('a waiting test run reads concurrency.maxTests again each round', async () => {
  writeFileSync(join(tmpHome, 'config.json'), JSON.stringify({ concurrency: { maxTests: 1 } }));
  const held = tryAcquireTestSlot({ max: 1 });
  assert(held);
  let slept = 0;
  const got = await acquireTestSlot({
    root: '/w/waiting',
    sleep: async () => {
      if (++slept === 1) writeFileSync(join(tmpHome, 'config.json'), JSON.stringify({ concurrency: { maxTests: 2 } }));
    },
  });
  expect(got.index).toBe(1);
  releaseTestSlot(got);
  releaseTestSlot(held);
});

test('a test run behind a live holder refuses with STIM_AT_CAPACITY naming the test setting', async () => {
  const held = tryAcquireTestSlot({ max: 1, root: '/w/held' });
  assert(held);
  let clock = 0;
  try {
    await expect(
      acquireTestSlot({
        max: 1,
        now: () => clock,
        sleep: async () => {
          clock += 60_000;
        },
      }),
    ).rejects.toMatchObject({
      code: 'STIM_AT_CAPACITY',
      remedy: expect.stringContaining('concurrency.maxTests'),
    });
    expect(liveWaiters('test')).toEqual([]);
  } finally {
    releaseTestSlot(held);
  }
});

test('a staged engine switch ends a queued test run with STIM_ENGINE_SWITCHED', async () => {
  const root = join(tmpHome, 'engine');
  const engine = { root, build: 'aaaaaaaaaaaa' };
  mkdirSync(root);
  const write = (name: string, record: Record<string, unknown>) =>
    writeFileSync(join(root, name), JSON.stringify({ format: 1, ...record }));
  write('current.json', { dir: engine.build, version: '1.50.0' });
  write('staged.json', { dir: 'bbbbbbbbbbbb', version: '1.51.0', stagedAt: new Date(0).toISOString() });
  let clock = 0;
  await expect(
    acquireTestSlot({
      max: 1,
      engine,
      now: () => clock,
      sleep: async () => {
        clock += 60_000;
        if (clock < 3 * 60_000) return;
        rmSync(join(root, 'staged.json'));
        write('current.json', { dir: 'bbbbbbbbbbbb', version: '1.51.0' });
      },
    }),
  ).rejects.toMatchObject({ code: 'STIM_ENGINE_SWITCHED' });
});

test('status names an unresolved test slot with its claim, owner and the command that removes it', () => {
  const path = plantClaim(
    testSlotPath(0),
    'exclusive',
    { pid: 4242, processToken: 'nonsense' },
    { details: { index: 0 } },
  );
  const usage = testSlotUsage(1);
  const removeCommand = claimFilesRemoveCommand(path);
  expect(usage.holders).toMatchObject([
    { slot: 0, unresolved: true, claim: { unresolved: expect.stringContaining('its owner pid 4242'), removeCommand } },
  ]);
  const lines = slotUsageLines({ tests: usage });
  expect(lines[0]).toBe('tests 1/1 (concurrency.maxTests): slot 0 unresolved');
  expect(lines[1]).toMatch(/^test slot 0 is unresolved: .*its owner pid 4242.*\. If nothing is using it, run: /);
  expect(lines[1]?.endsWith(removeCommand)).toBe(true);
  expect(lines[1]).toContain(path);
});

test('a live test slot keeps the workspace it runs in, above or below it in the same checkout, until released', () => {
  const repo = join(tmpHome, 'repo');
  const apple = join(repo, 'apps', 'apple');
  const sibling = join(tmpHome, 'repo-2');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(apple, { recursive: true });
  mkdirSync(sibling);
  const inUse = (root: string) => workspaceInUse(root, { supervisor: false, managedLocks: false, nativeRun: false });

  const fromRepo = tryAcquireTestSlot({ max: 2, root: repo });
  const fromApple = tryAcquireTestSlot({ max: 2, root: apple });
  assert(fromRepo && fromApple);
  releaseTestSlot(fromApple);
  expect(inUse(apple).join('\n')).toMatch(/live test slot .* runs from .*repo$/);
  expect(inUse(sibling)).toEqual([]);
  releaseTestSlot(fromRepo);
  expect(inUse(apple)).toEqual([]);

  const again = tryAcquireTestSlot({ max: 1, root: apple });
  assert(again);
  expect(inUse(repo).join('\n')).toMatch(/live test slot .* runs from .*apple$/);
  releaseTestSlot(again);
  expect(inUse(repo)).toEqual([]);
});

test('a test run in the main checkout does not keep a linked worktree nested in it from removal', async () => {
  const repo = join(tmpHome, 'repo');
  const feature = join(repo, '.worktrees', 'feature');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(feature, 'apps', 'apple'), { recursive: true });
  writeFileSync(join(feature, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'feature')}\n`);
  const removal = { purpose: 'workspace removal', hosted: false, supervisor: false, managedLocks: false };

  const inMain = tryAcquireTestSlot({ max: 1, root: repo });
  assert(inMain);
  await expect(withIdleWorkspace(feature, () => 'removed', removal)).resolves.toEqual({ ran: true, value: 'removed' });
  releaseTestSlot(inMain);

  const inFeature = tryAcquireTestSlot({ max: 1, root: join(feature, 'apps', 'apple') });
  assert(inFeature);
  await expect(withIdleWorkspace(feature, () => 'removed', removal)).resolves.toMatchObject({ ran: false });
  await expect(withIdleWorkspace(repo, () => 'removed', removal)).resolves.toEqual({ ran: true, value: 'removed' });
  releaseTestSlot(inFeature);
});
