import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { checkStorage, probeStorage, workspaceDerivedData, workspaceOutputDir } from '@stim-cli/core/state';
import {
  clearWorkspaceOutputs,
  collectOrphanedWorkspaces,
  collectWorkspaceOutputs,
  deleteOrphanedWorkspaces,
  isInsideWorkspaces,
  workspaceOutputPaths,
} from '../commands/gc/workspaces.ts';
import { formatGcSummary } from '../commands/gc/summary.ts';
import * as daemonMeasure from '../daemon/measure.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { listMountedVolumes } from '../fs-util.ts';
import { nativeXcodePackages } from '../integrations/native-xcode-inputs.ts';
import { runMaintenanceAtLevel } from '../stimd/passes/level-run.ts';
import { saveConfig } from '../workspace/config.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import { testContext } from './_context.ts';

let scratch: string;
let app: string;
let disk: string;
let root: string;
beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-storage-output-')));
  app = join(scratch, 'app');
  disk = join(scratch, 'disk');
  root = join(disk, 'stim-storage');
  for (const dir of [app, disk, join(scratch, 'home')]) mkdirSync(dir);
  vi.stubEnv('STIM_HOME', join(scratch, 'home'));
  vi.stubEnv('HOME', join(scratch, 'home'));
  await probeStorage(disk, { create: true });
  await use(disk);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

async function use(dir: string | null) {
  saveConfig({ version: 2, projects: {}, repos: {}, ...(dir ? { storage: { dir } } : {}) });
  return checkStorage({ fresh: true });
}
const unplug = async () => {
  rmSync(join(root, 'stim-storage.json'));
  expect(await checkStorage({ fresh: true })).not.toBeNull();
};
const plug = async () => {
  writeFileSync(join(root, 'stim-storage.json'), '{}');
  expect(await checkStorage({ fresh: true })).toBeNull();
};
function output(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'file'), 'built');
  return dir;
}
const orphans = async () =>
  (await collectOrphanedWorkspaces([], listMountedVolumes())).orphaned.filter((entry) => entry.stored);

test('build output moves to a folder of this home, and stays in the workspace directory while unset', async () => {
  const stored = workspaceDerivedData(app);
  expect(relative(join(root, 'workspaces'), stored).split(/[\\/]/)).toHaveLength(3);
  expect(dirname(nativeXcodePackages(app))).toBe(dirname(stored));
  expect(isInsideWorkspaces(output(stored))).toBe(true);

  vi.stubEnv('STIM_HOME', join(scratch, 'home-2'));
  await use(disk);
  expect(workspaceDerivedData(app).startsWith(join(root, 'workspaces'))).toBe(true);
  expect(workspaceDerivedData(app)).not.toBe(stored);

  await use(null);
  expect(workspaceDerivedData(app)).toBe(join(workspaceDir(app), 'derived-data'));
});

test('cleanup clears output in the directory and what an earlier build left in the home', async () => {
  const home = output(join(ensureWorkspaceStorage(app), 'gradle-build'));
  const stored = output(workspaceDerivedData(app));
  expect(workspaceOutputPaths(workspaceDir(app))).toEqual([home, stored]);

  await unplug();
  expect(workspaceOutputPaths(workspaceDir(app))).toEqual([home]);
  await plug();

  const options = { olderThan: null, now: Date.now(), lighten: true };
  const report = await collectWorkspaceOutputs(options);
  expect(report.workspaces).toMatchObject([{ projectRoot: app, willClear: true }]);
  const silent = { log: () => {}, error: () => {}, record: () => {}, fail: () => {} };
  expect(await clearWorkspaceOutputs(report, { ...options, throttleIo: false }, silent)).toEqual({
    failures: 0,
    cleared: [app],
  });
  expect([home, stored].map((path) => existsSync(path))).toEqual([false, false]);
});

test('removing a workspace removes its output in the directory', async () => {
  ensureWorkspaceStorage(app);
  output(workspaceDerivedData(app));
  expect((await reclaimProject(app)).failedWorkspaceDirs).toEqual([]);
  expect(existsSync(workspaceDir(app))).toBe(false);
  expect(existsSync(workspaceOutputDir(app))).toBe(false);
});

test('output of a workspace removed while the directory was away goes with a later cleanup, and a live one stays', async () => {
  const live = join(scratch, 'live');
  mkdirSync(live);
  ensureWorkspaceStorage(live);
  output(workspaceDerivedData(live));
  ensureWorkspaceStorage(app);
  output(workspaceDerivedData(app));
  await unplug();
  expect((await reclaimProject(app)).failedWorkspaceDirs).toEqual([]);
  expect(existsSync(workspaceDir(app))).toBe(false);
  expect(await orphans()).toEqual([]);
  await plug();

  const found = await orphans();
  expect(found).toMatchObject([{ dir: workspaceOutputDir(app), projectRoot: null, stored: true }]);
  expect(found[0]?.bytes).toBeGreaterThan(0);
  const results: string[] = [];
  const recorder = {
    log: () => {},
    error: () => {},
    record: (_: unknown, status: string) => results.push(status),
    fail: () => {},
  };
  ensureWorkspaceStorage(app);
  expect(await deleteOrphanedWorkspaces(found, recorder)).toBe(0);
  expect(existsSync(workspaceDerivedData(app))).toBe(true);
  rmSync(workspaceDir(app), { recursive: true });
  expect(await deleteOrphanedWorkspaces(found, recorder)).toBe(0);
  expect(results).toEqual(['kept', 'done']);
  expect(existsSync(workspaceOutputDir(app))).toBe(false);
  expect(existsSync(workspaceDerivedData(live))).toBe(true);
});

test('output of a home whose workspaces folder cannot be read is never an orphan', async () => {
  output(workspaceDerivedData(app));
  expect(existsSync(dirname(workspaceDir(app)))).toBe(false);
  expect(await orphans()).toEqual([]);
});

test('gc says that it skipped the directory, and says nothing once it can use it', async () => {
  const memory = { level: 'normal' as const, availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 };
  vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue(memory);
  vi.stubEnv('STIM_DAEMON', 'report');
  const summary = async () => {
    const run = await runMaintenanceAtLevel({
      level: 'normal',
      act: false,
      operation: testContext({ env: { ...process.env, CI: undefined } }),
    });
    return formatGcSummary(run, { act: false, chosen: false, detail: '' }).filter((line) =>
      line.includes('Skipped the storage directory'),
    );
  };
  await unplug();
  const lines = await summary();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(disk);
  await plug();
  expect(await summary()).toEqual([]);
}, 60_000);
