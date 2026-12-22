import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
