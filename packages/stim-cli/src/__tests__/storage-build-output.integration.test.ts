import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  checkStorage,
  prepareStorage,
  storedOutputsRoot,
  workspaceDerivedData,
  workspaceOutputDir,
} from '@stim-cli/core/state';
import {
  clearWorkspaceOutputs,
  collectOrphanedWorkspaces,
  collectWorkspaceOutputs,
  deleteOrphanedWorkspaces,
  isInsideWorkspaces,
  workspaceOutputPaths,
} from '../commands/gc/workspaces.ts';
import { createGcResults } from '../commands/gc/results.ts';
import { classifyStatusCachesAsync } from '../commands/gc/status-caches.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { listMountedVolumes } from '../fs-util.ts';
import { nativeXcodePackages } from '../integrations/native-xcode-inputs.ts';
import { macosBuildDir, macosDir } from '../macos/state.ts';
import { executeAction } from '../stimd/passes/act.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { saveConfig } from '../workspace/config.ts';
import { withIdleWorkspace } from '../workspace/in-use.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import { testContext } from './_context.ts';

let scratch: string;
let home: string;
let app: string;
let disk: string;
let root: string;
beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-storage-output-')));
  home = join(scratch, 'home');
  app = join(scratch, 'app');
  disk = join(scratch, 'disk');
  root = join(disk, 'stim-storage');
  for (const dir of [app, disk, home]) mkdirSync(dir);
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('HOME', home);
  await prepareStorage(disk);
  await use(disk);
});
afterEach(() => {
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
function built(name: string): string {
  const path = join(scratch, name);
  mkdirSync(path, { recursive: true });
  ensureWorkspaceStorage(path);
  output(workspaceDerivedData(path));
  return path;
}
const orphans = async () => (await collectOrphanedWorkspaces([], listMountedVolumes())).orphaned;
const quiet = { log: () => {}, error: () => {}, record: () => {}, fail: () => {} };

test('build output moves to a folder of this home, and stays in the workspace directory while unset', async () => {
  const stored = workspaceDerivedData(app);
  expect(relative(join(root, 'workspaces'), stored).split(/[\\/]/)).toHaveLength(3);
  expect(dirname(nativeXcodePackages(app))).toBe(dirname(stored));
  expect(macosBuildDir(app)).toBe(join(dirname(stored), 'macos', 'build'));
  expect(macosDir(app)).toBe(join(workspaceDir(app), 'macos'));
  expect(isInsideWorkspaces(output(stored))).toBe(true);

  vi.stubEnv('STIM_HOME', join(scratch, 'home-2'));
  await use(disk);
  expect(workspaceDerivedData(app).startsWith(join(root, 'workspaces'))).toBe(true);
  expect(workspaceDerivedData(app)).not.toBe(stored);

  await use(null);
  expect(workspaceDerivedData(app)).toBe(join(workspaceDir(app), 'derived-data'));
});

test.skipIf(process.platform === 'win32')('a home that is a link and later a real folder keeps its folder', () => {
  const before = storedOutputsRoot();
  const old = join(scratch, 'old');
  renameSync(home, old);
  symlinkSync(old, home);
  expect(storedOutputsRoot()).toBe(before);
  rmSync(home);
  cpSync(old, home, { recursive: true });
  expect(storedOutputsRoot()).toBe(before);
});

test('cleanup clears output in the directory and what an earlier build left in the home', async () => {
  const own = output(join(ensureWorkspaceStorage(app), 'gradle-build'));
  const stored = [output(workspaceDerivedData(app)), output(macosBuildDir(app))];
  expect(workspaceOutputPaths(workspaceDir(app))).toEqual([own, ...stored]);

  await unplug();
  expect(workspaceOutputPaths(workspaceDir(app))).toEqual([own]);
  await plug();

  const options = { olderThan: null, now: Date.now(), lighten: true };
  const report = await collectWorkspaceOutputs(options);
  expect(report.workspaces).toMatchObject([{ projectRoot: app, willClear: true, bytes: expect.any(Number) }]);
  expect(await clearWorkspaceOutputs(report, { ...options, throttleIo: false }, quiet)).toEqual({
    failures: 0,
    cleared: [app],
  });
  expect([own, ...stored].filter((path) => existsSync(path))).toEqual([]);
});

test('removing a workspace, or gc of one whose project is gone, removes its output in the directory', async () => {
  built('app');
  expect((await reclaimProject(app)).failedWorkspaceDirs).toEqual([]);
  expect([workspaceDir(app), workspaceOutputDir(app)].filter((path) => existsSync(path))).toEqual([]);

  const gone = built('gone');
  rmSync(gone, { recursive: true });
  expect(await deleteOrphanedWorkspaces(await orphans(), quiet)).toBe(0);
  expect([workspaceDir(gone), workspaceOutputDir(gone)].filter((path) => existsSync(path))).toEqual([]);
});

test('a removal while the directory is away succeeds, says that the output stays, and a later gc deletes it', async () => {
  const live = built('live');
  built('app');
  const said: string[] = [];
  const context = testContext({ env: process.env, output: (_stream, text) => said.push(String(text)) });
  await unplug();
  expect(await reclaimProject(app, { operation: context })).toMatchObject({
    failedWorkspaceDirs: [],
    keptEntry: false,
  });
  expect(said.join('')).toContain('its build output stays in the storage directory');
  expect(existsSync(workspaceDir(app))).toBe(false);
  expect(await orphans()).toEqual([]);
  await plug();

  const found = await orphans();
  expect(found).toMatchObject([{ dir: workspaceOutputDir(app), projectRoot: app, stored: true }]);
  expect(found[0]?.bytes).toBeGreaterThan(0);
  await withIdleWorkspace(
    app,
    async () => {
      expect(await deleteOrphanedWorkspaces(found, quiet)).toBe(0);
      expect(existsSync(workspaceDerivedData(app))).toBe(true);
    },
    { purpose: 'test' },
  );
  expect(await deleteOrphanedWorkspaces(found, quiet)).toBe(0);
  expect(existsSync(workspaceOutputDir(app))).toBe(false);
  expect(existsSync(workspaceDerivedData(live))).toBe(true);
  expect(readdirSync(join(home, 'removed-outputs'))).toEqual([]);
});

test('a workspace that is made again keeps its output, also when gc already listed it', async () => {
  built('app');
  await unplug();
  await reclaimProject(app);
  await plug();
  const found = await orphans();
  expect(found).toHaveLength(1);
  ensureWorkspaceStorage(app);
  expect(await orphans()).toEqual([]);
  expect(await deleteOrphanedWorkspaces(found, quiet)).toBe(0);
  expect(existsSync(workspaceDerivedData(app))).toBe(true);
  expect(readdirSync(join(home, 'removed-outputs'))).toEqual([]);
});

test('a record left beside a workspace, as when an older Stim made it again, deletes nothing', async () => {
  built('app');
  const records = join(home, 'removed-outputs');
  mkdirSync(records);
  const record = join(records, `${basename(workspaceDir(app))}.json`);
  writeFileSync(record, JSON.stringify({ version: 1, projectRoot: app }));
  expect(await orphans()).toEqual([]);
  rmSync(workspaceDir(app), { recursive: true });
  expect(await orphans()).toMatchObject([{ projectRoot: app, stored: true }]);
});

test.each([
  { name: 'missing', change: (dir: string) => rmSync(dir, { recursive: true }) },
  {
    name: 'empty',
    change: (dir: string) => {
      rmSync(dir, { recursive: true });
      mkdirSync(dir);
    },
  },
  { name: 'half copied', change: () => rmSync(workspaceDir(app), { recursive: true }) },
  ...(process.platform === 'win32' || process.getuid?.() === 0
    ? []
    : [{ name: 'unreadable', change: (dir: string) => chmodSync(dir, 0) }]),
])('gc deletes no output in the directory when the workspaces folder of the home is $name', async ({ change }) => {
  const stored = [built('app'), built('other')].map(workspaceDerivedData);
  const workspaces = join(home, 'workspaces');
  change(workspaces);
  try {
    const found = await orphans();
    expect(found).toEqual([]);
    expect(await deleteOrphanedWorkspaces(found, quiet)).toBe(0);
    expect(stored.filter((path) => !existsSync(path))).toEqual([]);
  } finally {
    if (existsSync(workspaces)) chmodSync(workspaces, 0o700);
  }
});

test.each([
  { name: 'missing', change: (dir: string) => rmSync(dir, { recursive: true }) },
  ...(process.platform === 'win32' || process.getuid?.() === 0
    ? []
    : [{ name: 'unreadable', change: (dir: string) => chmodSync(dir, 0) }]),
])('a record of a removal deletes nothing while the workspaces folder of the home is $name', async ({ change }) => {
  built('app');
  await unplug();
  await reclaimProject(app);
  await plug();
  expect(await orphans()).toHaveLength(1);
  const workspaces = join(home, 'workspaces');
  change(workspaces);
  try {
    expect(await orphans()).toEqual([]);
  } finally {
    if (existsSync(workspaces)) chmodSync(workspaces, 0o700);
  }
});

test('a record deletes only its own workspace folder of this home', async () => {
  const other = output(join(root, 'workspaces', 'another-home', 'app'));
  built('app');
  const records = join(home, 'removed-outputs');
  mkdirSync(records);
  writeFileSync(join(records, 'app.json'), JSON.stringify({ version: 1, projectRoot: app }));
  writeFileSync(join(records, 'up.json'), JSON.stringify({ version: 1, projectRoot: '../another-home/app' }));
  writeFileSync(join(records, 'torn.json'), '{');
  rmSync(workspaceDir(app), { recursive: true });
  expect(await orphans()).toEqual([]);
  expect(existsSync(other)).toBe(true);
});

test('gc of a leftover folder that records no removal keeps the output in the directory and does not count it', async () => {
  const gone = built('gone');
  rmSync(gone, { recursive: true });
  const own = workspaceDir(gone);
  rmSync(own, { recursive: true });
  mkdirSync(join(own, 'logs'), { recursive: true });
  writeFileSync(join(own, 'logs', 'maintenance.ndjson'), `${JSON.stringify({ workspace: gone })}\n`);
  const found = await orphans();
  expect(found).toMatchObject([{ projectRoot: gone, residue: true, storedBytes: 0 }]);
  expect(await deleteOrphanedWorkspaces(found, quiet)).toBe(0);
  expect(existsSync(own)).toBe(false);
  expect(existsSync(workspaceDerivedData(gone))).toBe(true);
  expect(readdirSync(home)).not.toContain('removed-outputs');
});

test('an orphan whose stored output stays is recorded with the reason and without the bytes that stay', async () => {
  const gone = built('gone');
  writeFileSync(join(workspaceDerivedData(gone), 'big'), Buffer.alloc(4 * 1024 * 1024));
  rmSync(gone, { recursive: true });
  const [orphan] = await orphans();
  assert(orphan);
  expect(orphan.bytes).toBeGreaterThan(4 * 1024 * 1024);
  const results = createGcResults();
  await unplug();
  expect(await deleteOrphanedWorkspaces([orphan], { ...quiet, record: results.record })).toBe(0);
  const [result] = results.take();
  expect(result).toMatchObject({ status: 'done', detail: expect.stringContaining('stays in the storage directory') });
  expect(result?.bytes).toBeLessThan(1024 * 1024);
});

test('maintenance reports the output that stays when it removes an orphan', async () => {
  const gone = built('gone');
  rmSync(gone, { recursive: true });
  await unplug();
  const action = { kind: 'would-remove-orphan', target: workspaceDir(gone), bytes: 0, reason: '' } as const;
  expect(await executeAction(action, { settings: resolveMaintenanceSettings(null), protectedRoot: app })).toMatchObject(
    {
      status: 'done',
      detail: expect.stringContaining('stays in the storage directory'),
    },
  );
});

test('gc does not read a measured folder in a directory that cannot be used', async () => {
  const path = join(built('app'), '..', 'disk', 'stim-storage', 'workspaces', 'home', 'gone');
  const entry = { kind: 'disk-usage' as const, file: join(home, 'entry.json'), path, bytes: 1 };
  expect((await classifyStatusCachesAsync([entry], listMountedVolumes())).stale).toHaveLength(1);
  await unplug();
  expect(await classifyStatusCachesAsync([entry], listMountedVolumes())).toMatchObject({
    stale: [],
    skipped: [{ reason: expect.stringContaining('cannot tell') }],
  });
});
