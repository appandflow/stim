import { execFileSync } from 'node:child_process';
import * as worktrees from '../workspace/worktree.ts';
import * as protectedLocations from '../workspace/protected-locations.ts';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gcMarkFile, GC_MARK_VERSION, type Config, type GcMark } from '@stim-cli/core/state';
import { outputMarkBatch, outputMarks } from '../daemon/marks.ts';
import { readMarkHealth } from '../daemon/mark-health.ts';
import { hungRead, pendingRead, Unanswered } from '../workspace/bounded-read.ts';
import { testContext } from './_context.ts';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn<typeof fs.readFile>(fs.readFile), readdir: vi.fn<typeof fs.readdir>(fs.readdir) };
});

let base: string;
let root: string;
let config: Config;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-mark-inventory-')));
  root = join(base, 'project');
  mkdirSync(root);
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  config = { projects: { [root]: {} }, repos: {} };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});
function record(): GcMark {
  const mark: GcMark = {
    v: GC_MARK_VERSION,
    root,
    device: 1,
    markedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    lastActivityAt: new Date().toISOString(),
    candidates: [],
  };
  mkdirSync(dirname(gcMarkFile(root)), { recursive: true });
  writeFileSync(gcMarkFile(root), JSON.stringify(mark));
  return mark;
}

test('shared batch reads each mark once and preserves the sweep subset around malformed legacy state', async () => {
  const valid = record();
  valid.candidates = [{ kind: 'outputs', path: join(root, 'build'), device: 1, bytes: 1, measuredAt: valid.markedAt }];
  writeFileSync(gcMarkFile(root), JSON.stringify(valid));
  const torn = join(dirname(gcMarkFile(root)), 'torn.json');
  writeFileSync(torn, '{');
  const legacy = gcMarkFile(join(base, 'legacy'));
  writeFileSync(legacy, JSON.stringify({ ...valid, root: join(base, 'legacy'), v: 1 }));
  const nullRecord = join(dirname(gcMarkFile(root)), 'null.json');
  writeFileSync(nullRecord, 'null');
  vi.mocked(readFile).mockClear();
  const batch = await outputMarkBatch(config, testContext());
  expect(batch).toEqual({ marks: [valid], complete: false, listed: true });
  for (const path of [gcMarkFile(root), torn, legacy, nullRecord])
    expect(vi.mocked(readFile).mock.calls.filter(([file]) => String(file) === path)).toHaveLength(1);
  expect(await outputMarks(config, testContext())).toEqual([valid]);
  const observed = await readMarkHealth(config, testContext());
  expect(observed.marks).toMatchObject({ state: 'partial', stale: [{ root }] });
  expect(observed.marks.candidates?.outputs).toEqual({
    state: 'partial',
    count: 1,
    knownBytes: 1,
    unknownSizeCount: 0,
    oldestMarkedAt: valid.markedAt,
  });
  expect(observed.roots).toEqual([{ root, device: 1 }]);
});

test('a missing mark directory reports unavailable instead of zero', async () => {
  const observed = await readMarkHealth(config, testContext());
  expect(observed.roots).toBeNull();
  expect(observed.marks).toEqual({
    at: Date.now(),
    state: 'unavailable',
    stale: [],
    candidates: {
      readState: 'unavailable',
      outputs: { state: 'unavailable' },
      dependencies: { state: 'unavailable' },
      worktrees: { state: 'unavailable' },
    },
  });
});

test('a blocked inventory times out without starting another read and remains unavailable', async () => {
  record();
  config.projects = {};
  let release: (files: never[]) => void = () => {};
  const lookup = vi.mocked(readdir).mockImplementationOnce(
    () =>
      new Promise<never[]>((resolve) => {
        release = resolve;
      }),
  );
  const work = readMarkHealth(config, testContext());
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(dirname(gcMarkFile(root))));
    await vi.advanceTimersByTimeAsync(3000);
    const observed = await work;
    expect(observed.marks).toMatchObject({ state: 'unavailable' });
    expect(observed.roots).toBeNull();
    expect(hungRead()).toBe(dirname(gcMarkFile(root)));
  } finally {
    release([]);
    await pendingRead();
  }
});

test('cancellation propagates from an inventory read and settles its bounded read slot', async () => {
  record();
  let release: (files: never[]) => void = () => {};
  const lookup = vi.mocked(readdir).mockImplementationOnce(
    () =>
      new Promise<never[]>((resolve) => {
        release = resolve;
      }),
  );
  const controller = new AbortController();
  const result = readMarkHealth(config, testContext({ signal: controller.signal })).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(dirname(gcMarkFile(root))));
    const reason = new Error('cancel inventory');
    controller.abort(reason);
    expect(await result).toBe(reason);
  } finally {
    release([]);
    await pendingRead();
  }
});

test('an unanswered inventory propagates through registered scope checks to the owning daemon', async () => {
  record();
  let release: (files: never[]) => void = () => {};
  const lookup = vi.mocked(readdir).mockImplementationOnce(
    () =>
      new Promise<never[]>((resolve) => {
        release = resolve;
      }),
  );
  const result = readMarkHealth(config, testContext()).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(dirname(gcMarkFile(root))));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBeInstanceOf(Unanswered);
    expect(hungRead()).toBe(dirname(gcMarkFile(root)));
  } finally {
    release([]);
    await pendingRead();
  }
});

test('explicitly disabled discovery excludes old unregistered marks without claiming incomplete coverage', async () => {
  const valid = record();
  const excluded = join(base, 'excluded');
  mkdirSync(excluded);
  writeFileSync(
    gcMarkFile(excluded),
    JSON.stringify({
      ...valid,
      root: excluded,
      candidates: [
        { kind: 'cargo-target', path: join(excluded, 'target'), device: 1, bytes: 4096, measuredAt: valid.markedAt },
      ],
    }),
  );
  config.maintenance = { autoDiscover: false, managedFolders: [] };
  expect(await outputMarkBatch(config, testContext())).toEqual({ marks: [valid], complete: true, listed: true });
});

test('failed nested registration holder proof omits zero totals and a real retry restores the inventory', async () => {
  execFileSync('git', ['init', '-q', root]);
  const app = join(root, 'apps', 'mobile');
  mkdirSync(app, { recursive: true });
  config.projects = { [app]: {} };
  config.maintenance = { autoDiscover: false, managedFolders: [] };
  const saved = record();
  saved.candidates = [
    { kind: 'cargo-target', path: join(root, 'target'), device: 1, bytes: 4096, measuredAt: saved.markedAt },
  ];
  writeFileSync(gcMarkFile(root), JSON.stringify(saved));
  const lookup = vi.spyOn(worktrees, 'resolveSourceCheckoutAsync');
  vi.mocked(readFile).mockClear();

  expect((await readMarkHealth(config, testContext())).marks.candidates?.outputs).toMatchObject({
    state: 'ready',
    count: 1,
    knownBytes: 4096,
  });
  lookup.mockResolvedValueOnce({ entries: [], refusal: 'Git read failed' });
  const unanswered = await readMarkHealth(config, testContext());
  expect(unanswered.roots).toEqual([]);
  expect(unanswered.marks.candidates).toMatchObject({ readState: 'partial', outputs: { state: 'unavailable' } });
  expect(unanswered.marks.candidates?.outputs.count).toBeUndefined();
  expect(unanswered.marks.candidates?.outputs.knownBytes).toBeUndefined();
  expect((await readMarkHealth(config, testContext())).marks.candidates?.outputs).toMatchObject({
    state: 'ready',
    count: 1,
    knownBytes: 4096,
  });
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => String(file) === gcMarkFile(root))).toHaveLength(3);
});

test('candidate coverage uses the same authorized file batch and cached subtype evidence without reading candidate trees', async () => {
  const saved = record();
  const dependencyAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const worktreeAt = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const observed: GcMark = {
    ...saved,
    candidates: [
      { kind: 'outputs', path: join(root, 'build'), device: 1, bytes: 0, measuredAt: saved.markedAt },
      { kind: 'cargo-target', path: join(root, 'target'), device: 1, bytes: null, measuredAt: null },
    ],
    worktree: {
      markedAt: worktreeAt,
      source: base,
      head: 'abc',
      keys: [root],
      clean: true,
      pushed: true,
      finished: null,
      emptyBranch: false,
      activity: null,
      lastUsedAt: null,
      keep: { code: 'active', reason: 'kept', eligibleAt: null },
    },
    dependencies: {
      markedAt: dependencyAt,
      role: 'linked',
      keys: [root],
      candidates: [
        {
          path: join(root, 'node_modules'),
          device: 1,
          bytes: 7,
          measuredAt: dependencyAt,
          keep: { reason: 'active', at: dependencyAt },
        },
      ],
    },
  };
  writeFileSync(gcMarkFile(root), JSON.stringify(observed));
  const excluded = join(base, 'excluded');
  mkdirSync(excluded);
  writeFileSync(
    gcMarkFile(excluded),
    JSON.stringify({
      ...observed,
      root: excluded,
      candidates: [
        { kind: 'outputs', path: join(excluded, 'build'), device: 1, bytes: 999, measuredAt: saved.markedAt },
      ],
    }),
  );
  config.maintenance = { autoDiscover: false, managedFolders: [] };
  vi.mocked(readFile).mockClear();
  vi.mocked(readdir).mockClear();
  const result = await readMarkHealth(config, testContext());
  expect(result.marks.candidates).toEqual({
    readState: 'ready',
    outputs: { state: 'ready', count: 2, knownBytes: 0, unknownSizeCount: 1, oldestMarkedAt: saved.markedAt },
    dependencies: { state: 'ready', count: 1, knownBytes: 7, unknownSizeCount: 0, oldestMarkedAt: dependencyAt },
    worktrees: { state: 'ready', count: 1, knownBytes: 0, unknownSizeCount: 1, oldestMarkedAt: worktreeAt },
  });
  expect(
    vi
      .mocked(readFile)
      .mock.calls.map(([path]) => String(path))
      .toSorted(),
  ).toEqual([gcMarkFile(root), gcMarkFile(excluded)].toSorted());
  expect(vi.mocked(readdir).mock.calls.map(([path]) => String(path))).toEqual([dirname(gcMarkFile(root))]);
});

test.each([
  { automatic: false, git: false, nested: false, complete: true },
  { automatic: false, git: false, nested: true, complete: true },
  { automatic: true, git: true, nested: false, complete: true },
  { automatic: true, git: false, nested: false, complete: false },
])(
  'retired scan mark coverage reflects discovery scope (autoDiscover=$automatic, git=$git, nested=$nested)',
  async ({ automatic, git, nested, complete }) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    if (git) execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    const valid = record();
    const managed = join(base, 'managed');
    const retired = join(nested ? managed : base, 'projects', 'scan-only');
    mkdirSync(retired, { recursive: true });
    if (!nested) mkdirSync(managed);
    writeFileSync(join(retired, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    const old: GcMark = {
      ...valid,
      root: retired,
      candidates: [
        {
          kind: 'outputs',
          path: join(retired, 'android', 'build'),
          device: 1,
          bytes: 4096,
          measuredAt: valid.markedAt,
        },
      ],
    };
    writeFileSync(gcMarkFile(retired), JSON.stringify(old));
    const alias = join(base, 'alias');
    symlinkSync(join(base, 'offline'), alias, 'junction');
    config.maintenance = { autoDiscover: automatic, managedFolders: [managed, alias] };
    expect(await outputMarkBatch(config, testContext({ env: {} }))).toEqual({
      marks: [valid],
      complete,
      listed: true,
    });
  },
);

test('an unreadable managed child keeps saved coverage partial', async () => {
  const valid = record();
  const managed = join(base, 'managed');
  const child = join(managed, 'child');
  mkdirSync(child, { recursive: true });
  writeFileSync(join(child, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
  writeFileSync(gcMarkFile(child), JSON.stringify({ ...valid, root: child }));
  config.maintenance = { autoDiscover: false, managedFolders: [managed] };
  const { readdir: read } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(readdir).mockImplementation((path, options) => {
    if (path === child) return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
    return read(path, options);
  });
  expect(await outputMarkBatch(config, testContext())).toEqual({ marks: [valid], complete: false, listed: true });
  vi.mocked(readdir).mockImplementation(read);
  const retried = await outputMarkBatch(config, testContext());
  expect(retried.complete).toBe(true);
  expect(retried.marks.map((mark) => mark.root)).toContain(child);
});

const offlineSavedMarkLayouts = [
  'direct',
  'mountpoint remains',
  'managed child mountpoint',
  'symlink',
  'symlink ancestor',
  'automatic sibling',
  'automatic sibling mountpoint',
];

test.each(offlineSavedMarkLayouts)(
  'saved coverage is unavailable while a volume with saved marks is offline (%s)',
  async (layout) => {
    const mark = record();
    rmSync(gcMarkFile(root));
    config.projects = {};
    const volume = join(base, 'external');
    const projects = join(volume, 'projects');
    const app = join(projects, 'demo');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    writeFileSync(gcMarkFile(app), JSON.stringify({ ...mark, root: app }));
    const childMountpoint = layout.endsWith(' mountpoint');
    if (layout.startsWith('automatic sibling')) {
      vi.spyOn(protectedLocations, 'isProtectedLocation').mockReturnValue(false);
      const known = join(projects, 'known');
      mkdirSync(known);
      writeFileSync(join(known, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: known });
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'],
        {
          cwd: known,
        },
      );
      config.projects[known] = {};
      config.maintenance = { autoDiscover: true };
    } else {
      const alias = join(base, 'alias');
      const direct = layout === 'direct' || layout === 'mountpoint remains' || childMountpoint;
      if (!direct) symlinkSync(layout === 'symlink' ? projects : volume, alias, 'junction');
      const managed = direct ? projects : layout === 'symlink' ? alias : join(alias, 'projects');
      config.maintenance = { autoDiscover: false, managedFolders: [managed] };
    }
    const read = () => readMarkHealth(config, testContext({ env: {} }));
    expect((await read()).marks).toMatchObject({ state: 'ready', checkedRoots: 1 });
    const disconnected = childMountpoint ? app : volume;
    const mountpoint = childMountpoint ? app : layout === 'mountpoint remains' ? projects : undefined;
    renameSync(disconnected, join(base, 'offline'));
    if (mountpoint) mkdirSync(mountpoint, { recursive: true });
    const offline = (await read()).marks;
    if (mountpoint) rmSync(mountpoint, { recursive: true });
    renameSync(join(base, 'offline'), disconnected);
    expect((await read()).marks).toMatchObject({ state: 'ready', checkedRoots: 1 });
    expect(offline).toMatchObject({
      state: 'unavailable',
      candidates: { readState: 'partial', outputs: { state: 'unavailable' } },
    });
  },
);

test('saved coverage stays partial at an empty mountpoint for a nested managed worktree', async () => {
  const valid = record();
  const managed = join(base, 'managed');
  const source = join(managed, 'source');
  const linked = join(managed, 'worktrees', 'linked');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: source });
  execFileSync('git', ['add', 'package.json'], { cwd: source });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: source });
  execFileSync('git', ['worktree', 'add', '-qb', 'linked', linked], { cwd: source });
  const linkedMark = { ...valid, root: linked };
  writeFileSync(gcMarkFile(linked), JSON.stringify(linkedMark));
  config.maintenance = { autoDiscover: false, managedFolders: [managed] };
  const read = () => outputMarkBatch(config, testContext({ env: {} }));
  expect(await read()).toEqual({ marks: expect.arrayContaining([valid, linkedMark]), complete: true, listed: true });

  const offline = join(base, 'offline-linked');
  renameSync(linked, offline);
  mkdirSync(linked);
  expect(worktrees.listWorktrees(source)).toContainEqual(expect.objectContaining({ path: linked, prunable: true }));
  expect(await read()).toEqual({ marks: [valid], complete: false, listed: true });
});

test('saved coverage is unavailable when the registered or nested linked worktree goes offline', async () => {
  const mark = record();
  rmSync(gcMarkFile(root));
  const registered = join(base, 'registered');
  const linked = join(root, 'worktrees', 'linked');
  vi.spyOn(protectedLocations, 'isProtectedLocation').mockReturnValue(false);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], {
    cwd: root,
  });
  execFileSync('git', ['worktree', 'add', '-qb', 'registered', registered], { cwd: root });
  execFileSync('git', ['worktree', 'add', '-qb', 'linked', linked], { cwd: root });
  writeFileSync(
    gcMarkFile(linked),
    JSON.stringify({
      ...mark,
      root: linked,
      candidates: [{ kind: 'outputs', path: join(linked, 'build'), device: 1, bytes: 4096, measuredAt: mark.markedAt }],
    }),
  );
  config.projects = { [registered]: {} };
  config.maintenance = { autoDiscover: true };
  const read = () => readMarkHealth(config, testContext({ env: {} }));
  const ready = { readState: 'ready', outputs: { state: 'ready', count: 1, knownBytes: 4096 } };
  expect((await read()).marks.candidates).toMatchObject(ready);

  const offlineLinked = join(base, 'offline-linked');
  renameSync(linked, offlineLinked);
  mkdirSync(linked);
  const entries = worktrees.listWorktrees(root);
  expect(entries).toContainEqual(expect.objectContaining({ path: linked, prunable: true }));
  const offlineLinkedCoverage = await read();
  expect(offlineLinkedCoverage.roots).toEqual([]);
  expect(offlineLinkedCoverage.marks.candidates).toMatchObject({
    readState: 'partial',
    outputs: { state: 'unavailable' },
  });
  rmSync(linked, { recursive: true });
  renameSync(offlineLinked, linked);
  expect((await read()).marks.candidates).toMatchObject(ready);

  const offline = join(base, 'offline');
  renameSync(registered, offline);
  for (const emptyMountpoint of [false, true]) {
    if (emptyMountpoint) mkdirSync(registered);
    const coverage = await read();
    expect(coverage.roots).toEqual([]);
    expect(coverage.marks.candidates).toMatchObject({ readState: 'partial', outputs: { state: 'unavailable' } });
  }
  rmSync(registered, { recursive: true });
  config.maintenance = { autoDiscover: false };
  expect((await read()).marks.candidates).toMatchObject({
    readState: 'ready',
    outputs: { state: 'ready', count: 0 },
  });

  renameSync(offline, registered);
  config.maintenance = { autoDiscover: true };
  expect((await read()).marks.candidates).toMatchObject(ready);
});

test('saved coverage stays partial when an online nested worktree loses its Git metadata', async () => {
  const mark = record();
  rmSync(gcMarkFile(root));
  config.projects = {};
  const managed = join(base, 'managed');
  const source = join(managed, 'external');
  const linked = join(managed, 'online', 'linked');
  const plain = join(base, 'outside', 'plain');
  mkdirSync(source, { recursive: true });
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: source });
  execFileSync('git', ['add', 'package.json'], { cwd: source });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: source });
  execFileSync('git', ['worktree', 'add', '-qb', 'linked', linked], { cwd: source });
  for (const path of [linked, plain]) writeFileSync(gcMarkFile(path), JSON.stringify({ ...mark, root: path }));
  config.maintenance = { autoDiscover: false, managedFolders: [managed] };
  const read = () => readMarkHealth(config, testContext({ env: {} }));
  expect((await read()).marks).toMatchObject({ state: 'ready', checkedRoots: 1 });
  renameSync(source, join(base, 'offline'));
  const offline = (await read()).marks;
  renameSync(join(base, 'offline'), source);
  expect((await read()).marks).toMatchObject({ state: 'ready', checkedRoots: 1 });
  expect(offline).toMatchObject({ state: 'unavailable', candidates: { readState: 'partial' } });
});
