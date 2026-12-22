import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApkSimStartup } from '../apksim/runtime.ts';
import { apkSimDirectory } from '../apksim/state.ts';
import { pruneDeadProjects } from '../commands/gc/records.ts';
import { createGcResults, GC_OUTPUT } from '../commands/gc/results.ts';
import { recordCreatedDevice, readCreatedDevices } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { getProject, upsertProject } from '../workspace/config.ts';

test('stop keeps the APKSim sandbox, GC requires both the creation ledger and the original directory', async ({
  onTestFinished,
}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-apksim-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const project = join(home, 'deleted');
  const name = 'stim-012345abcdef';
  const directory = apkSimDirectory(name);
  expect(directory.startsWith(home)).toBe(true);
  mkdirSync(directory, { recursive: true });
  upsertProject(project, {
    apksim: { name, directory, appId: 'dev.fixture', owned: true, inode: lstatSync(directory).ino },
  });
  await expect(teardownApkSim(project, true)).rejects.toThrow('ownership');
  recordCreatedDevice('apksim', directory);
  recordCreatedDevice('android', 'stim-other');
  await teardownApkSim(project, false);
  expect(existsSync(directory)).toBe(true);
  const original = join(home, 'original');
  renameSync(directory, original);
  mkdirSync(directory);
  await expect(teardownApkSim(project, true)).rejects.toThrow('ownership');
  expect(existsSync(directory)).toBe(true);
  expect(getProject(project)?.apksim).toBeDefined();
  rmSync(directory, { recursive: true });
  renameSync(original, directory);
  const results = createGcResults();
  expect(await pruneDeadProjects([project], { ...GC_OUTPUT, record: results.record })).toBe(0);
  expect(results.take()).toContainEqual(expect.objectContaining({ kind: 'project', status: 'done', label: project }));
  expect(existsSync(directory)).toBe(false);
  expect(getProject(project)?.apksim).toBeUndefined();
  expect(readCreatedDevices().apksim.size).toBe(0);
  expect(readCreatedDevices().android.has('stim-other')).toBe(true);
});

test('a missing instance can be forgotten only when the parent is present', async ({ onTestFinished }) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-apksim-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const name = 'stim-abcdef123456';
  const directory = apkSimDirectory(name);
  recordCreatedDevice('apksim', directory);
  upsertProject(home, { apksim: { owned: true, name, directory, appId: 'dev.test', inode: 1 } });
  await expect(teardownApkSim(home, false)).rejects.toThrow('ownership');
  expect(readCreatedDevices().apksim.has(directory)).toBe(true);
  mkdirSync(join(home, '.apksim', 'run'), { recursive: true });
  expect(await teardownApkSim(home, false)).toBe(false);
  expect(getProject(home)?.apksim).toBeUndefined();
  expect(readCreatedDevices().apksim.has(directory)).toBe(false);
});

test.each([
  ['native signal before bind', 'start', 11, 2],
  ['native signal during verification', 'verify', 11, 2],
  ['Java or JavaScript exception', 'verify', undefined, 1],
  ['stim stop', 'verify', 15, 1],
  ['killed', 'verify', 9, 1],
  ['cancelled', 'cancel', 11, 1],
  ['verified launch', 'done', 11, 1],
] as const)('APKSim retries at most once for %s', async (_, stage, engineSignal, attempts) => {
  const events: string[] = [];
  const controller = new AbortController();
  const run = runApkSimStartup({
    signal: controller.signal,
    start: async () => {
      events.push('start');
      if (stage === 'start') throw new Error('crash');
    },
    verify: async () => {
      if (stage === 'cancel') controller.abort();
      return { state: stage === 'done' };
    },
    exit: () => ({ code: 1, signal: null, engineSignal }),
    retry: () => {
      events.push('retry');
    },
    stop: async () => {
      events.push('stop');
      return false;
    },
  });
  const outcome = await run.catch((error: Error) => error.message);
  expect(outcome).toEqual(stage === 'start' ? 'crash' : { state: stage === 'done' });
  expect(events).toEqual(attempts === 2 ? ['start', 'stop', 'retry', 'start'] : ['start']);
});
