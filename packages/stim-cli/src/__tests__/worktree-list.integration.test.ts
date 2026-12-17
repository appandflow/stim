import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  utimesSync,
  readFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { diskUsageCacheFile, gcMarkFile, GC_MARK_VERSION, loadConfig, getConfigPath } from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { formatBytes } from '../fs-util.ts';
import { linkedWorktreeFindings } from '../diagnostics/doctor-worktrees.ts';
import { listOp, measureWorktreeSizes, worktreeListPayload } from '../commands/worktree-list.ts';
import { upsertProject } from '../workspace/config.ts';
import { startWorktreeSizes } from '../commands/worktree-list-job.ts';

vi.mock('../commands/worktree-list-job.ts', () => ({ startWorktreeSizes: vi.fn<() => boolean>(() => true) }));

let home: string;
let repository: string;
let roots: [string, string, string];
const GIB = 1024 ** 3;
const savedAt = '2026-01-01T00:00:00.000Z';
const rest = (root: string) => `${root}${sep}.`;

function save(file: string, value: object) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-list-')));
  vi.stubEnv('STIM_HOME', join(home, 'state'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  repository = join(home, 'repo');
  mkdirSync(repository);
  const git = (args: string[]) => getExecutor().runFile('git', args, { cwd: repository, timeoutMs: 5000 });
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(repository, '.gitignore'), 'node_modules\n');
  git(['add', '.gitignore']);
  git([
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'initial',
  ]);
  roots = [
    join(repository, '.worktrees', 'dirty'),
    join(repository, '.worktrees', 'large'),
    join(repository, '.worktrees', 'unknown'),
  ];
  for (const [index, root] of roots.entries()) {
    git(['worktree', 'add', '-q', '-b', `branch-${index}`, root]);
    if (index !== 1) upsertProject(root, { metroPort: null });
    for (const path of [root, rest(root)])
      save(diskUsageCacheFile(path), {
        path,
        bytes: index === 1 ? 4 * GIB : index === 2 ? 3 * GIB : 100,
        ...(index === 2 ? {} : { privateBytes: index === 1 ? 2 * GIB : 100 }),
        measuredAt: new Date().toISOString(),
      });
  }
  writeFileSync(join(roots[0], 'dirty.txt'), 'changed');
  for (const index of [1, 2] as const) {
    const path = join(roots[index], 'node_modules');
    mkdirSync(path);
  }
  const measured = new Date(Date.now() - 60_000);
  for (const root of roots) utimesSync(root, measured, measured);
  const gitDir = readFileSync(join(roots[1], '.git'), 'utf8').trim().slice(8);
  const old = new Date(Date.now() - 31 * 86_400_000);
  for (const name of ['index', 'HEAD', 'logs/HEAD']) utimesSync(join(gitDir, name), old, old);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = 0;
  rmSync(home, { recursive: true, force: true });
});

async function run(options: { all?: true; json?: true }) {
  const output: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((value) => {
    output.push(String(value));
  });
  vi.spyOn(process, 'cwd').mockReturnValue(repository);
  if (!listOp.run) throw new Error('Missing list runner');
  await listOp.run({ options, args: [], parent: {}, version: 'test' });
  return output;
}

test('plain listing sorts real sizes, marks age and size, and reports unknown private bytes', async () => {
  const output = await run({});
  expect(output).toHaveLength(4);
  expect(output[0]).toContain('.worktrees/large');
  expect(output[0]).toContain(' | large');
  expect(output[0]).toContain(' | old');
  expect(output[0]).toContain('idle 31d');
  expect(output[0]).toContain('kept: not known to this Stim home:');
  expect(output.join('\n')).not.toContain('kept: kept:');
  expect(output[1]).toContain('kept: dirty:');
  expect(output[2]).toContain('real unknown');
  expect(output[3]).toContain('3 worktrees;');
  expect(output[3]).toContain('1 without a known real size');
  expect(output[3]).toContain(`${formatBytes(2 * GIB + 100)} real`);
  expect(output[3]).toContain(`dirty: 1, ${formatBytes(100)}`);
});

test('JSON is one payload and splits kept totals by gc reason', async () => {
  const output = await run({ json: true });
  expect(output).toHaveLength(1);
  const payload = JSON.parse(output[0] ?? '');
  expect(payload.scope).toBe('repository');
  expect(payload.repositories[0].checkedAt).toBe(payload.repositories[0].worktrees[0].checkedAt);
  expect(payload.repositories[0].oldestCheckedAt).toBe(payload.repositories[0].checkedAt);
  expect(payload.total).toMatchObject({ count: 3, realBytes: 2 * GIB + 100, unmeasured: 1, unchecked: 0 });
  expect(payload.total.kept).toContainEqual(expect.objectContaining({ reason: 'dirty', count: 1, realBytes: 100 }));
  expect(Object.keys(payload.repositories[0].worktrees[0]).toSorted()).toEqual(
    [
      'path',
      'branch',
      'idleDays',
      'realBytes',
      'apparentBytes',
      'measuredAt',
      'willRemove',
      'reason',
      'detail',
      'checkedAt',
      'old',
      'large',
      'measuring',
      'stale',
    ].toSorted(),
  );
  await measureWorktreeSizes([repository]);
  save(diskUsageCacheFile(rest(roots[1])), {
    path: rest(roots[1]),
    bytes: 4 * GIB,
    privateBytes: 2 * GIB,
    partial: true,
    measuredAt: new Date().toISOString(),
  });
  const partial = JSON.parse((await run({ json: true }))[0] ?? '');
  expect(partial.repositories[0].worktrees).toContainEqual(
    expect.objectContaining({ path: roots[1], realBytes: 2 * GIB, apparentBytes: 4 * GIB, partial: true, large: true }),
  );
  expect(partial.total).toMatchObject({
    realBytes: 2 * GIB + 100,
    realPartial: true,
    unmeasured: 1,
    keptPartial: true,
  });
  expect(partial.total.removePartial).toBeUndefined();
  expect(partial.total.kept).toContainEqual({ reason: 'dirty', count: 1, realBytes: 100 });
  expect(partial.total.kept).toContainEqual(expect.objectContaining({ realBytes: 2 * GIB, partial: true }));
  const plain = await run({});
  expect(plain[0]).toContain(`at least ${formatBytes(2 * GIB)} real, at least ${formatBytes(4 * GIB)} apparent`);
  expect(plain[3]).toContain(`; at least ${formatBytes(2 * GIB + 100)} real; 1 without a known real size;`);
  expect(plain[3]).toContain(`dirty: 1, ${formatBytes(100)}`);
  const [finding] = await linkedWorktreeFindings(repository);
  expect(finding?.title).toContain(`use at least ${formatBytes(2 * GIB + 100)} real`);
  expect(finding?.detail).toContain(`at least ${formatBytes(2 * GIB + 100)} real, `);
});

test('machine listing uses saved observations and leaves unobserved worktrees unchecked', async () => {
  const git = getExecutor();
  git.runFile('git', ['worktree', 'remove', '--force', roots[2]], { cwd: repository, timeoutMs: 5000 });
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubEnv('STIM_DAEMON', 'off');
  const checkedAt = new Date(now - 3 * 3_600_000).toISOString();
  const mark = {
    v: GC_MARK_VERSION,
    root: roots[0],
    device: 1,
    markedAt: savedAt,
    lastActivityAt: null,
    candidates: [],
    worktree: {
      markedAt: checkedAt,
      source: repository,
      head: null,
      keys: [],
      clean: false,
      pushed: null,
      finished: null,
      emptyBranch: null,
      activity: { at: new Date(now - 40 * 86_400_000).toISOString(), basis: 'git' },
      lastUsedAt: null,
      keep: { code: 'dirty', reason: 'kept: saved dirty verdict', eligibleAt: null },
    },
  };
  save(gcMarkFile(roots[0]), mark);
  save(diskUsageCacheFile(roots[0]), { path: roots[0], bytes: 2 * GIB, privateBytes: 2 * GIB, measuredAt: checkedAt });
  const findings = await linkedWorktreeFindings(repository, undefined, now);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({ code: 'linked-worktrees', level: 'note' });
  expect(findings[0]?.detail).toContain(`.worktrees/dirty (dirty, ${formatBytes(2 * GIB)}, idle 40d)`);
  expect(findings[0]?.detail).toContain('Verdicts checked 3h ago.');
  expect(findings[0]?.detail).toContain(
    'Here and in the repositories maintenance has checked on this machine: 2 linked worktrees in 1 repository',
  );
  expect(findings[0]?.detail).toContain('Automatic maintenance is off on this machine (daemon.mode)');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const output = await run({ all: true, json: true });
  const payload = JSON.parse(output[0] ?? '');
  expect(payload.scope).toBe('machine');
  expect(payload.daemonMode).toBe('off');
  expect(payload.repositories[0]).toMatchObject({ checkedAt, oldestCheckedAt: checkedAt });
  expect(error).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('Automatic maintenance is off on this machine'),
  );
  expect(payload.total.unchecked).toBe(1);
  expect(payload.repositories[0].worktrees).toContainEqual(
    expect.objectContaining({ path: roots[0], detail: 'saved dirty verdict', checkedAt, willRemove: false }),
  );
  expect(payload.repositories[0].worktrees).toContainEqual(
    expect.objectContaining({ path: roots[1], willRemove: null }),
  );
  const saved = await worktreeListPayload([repository]);
  expect(saved.total.unchecked).toBe(1);
  const plain = await run({ all: true });
  expect(plain[0]).toContain('checked 3h ago');
  expect(plain.join('\n')).toContain('kept: saved dirty verdict');
  expect(plain.join('\n')).not.toContain('kept: kept:');
  save(gcMarkFile(roots[1]), {
    ...mark,
    root: roots[1],
    worktree: { ...mark.worktree, markedAt: new Date(now - 4 * 86_400_000).toISOString() },
  });
  const mixed = await run({ all: true });
  expect(mixed[0]).toContain('checked 3h ago, oldest 96h ago');
  rmSync(gcMarkFile(roots[0]));
  rmSync(gcMarkFile(roots[1]));
  rmSync(diskUsageCacheFile(roots[1]));
  rmSync(diskUsageCacheFile(rest(roots[1])));
  const neverChecked = await linkedWorktreeFindings(repository);
  expect(neverChecked[0]?.detail).toContain('maintenance worktree check has not run');
  expect(neverChecked[0]?.detail).toContain('2 not checked');
  expect(neverChecked[0]?.detail).toContain('1 without a known real size');
  const unchecked = await run({ all: true });
  expect(unchecked[0]).toContain('maintenance worktree check has not run');
  expect(unchecked[0]).toContain('run stim worktree list in this repository for current verdicts');
  const unknown = JSON.parse((await run({ all: true, json: true }))[0] ?? '');
  expect(unknown.repositories[0]).toMatchObject({ checkedAt: null, oldestCheckedAt: null });
});

test('doctor omits repositories without linked worktrees or saved marks', async () => {
  for (const root of roots)
    getExecutor().runFile('git', ['worktree', 'remove', '--force', root], { cwd: repository, timeoutMs: 5000 });
  expect(await linkedWorktreeFindings(repository)).toEqual([]);
});

const merged = { reason: 'merged into origin/main', at: null };
test.each([
  { finished: merged, settings: { removeFinishedWorktrees: false }, off: 'removeFinishedWorktrees is off' },
  { finished: null, settings: { removeIdleWorktrees: false }, off: 'removeIdleWorktrees is off' },
  { finished: null, settings: { removeIdleWorktrees: true, olderThanDays: 0 }, off: 'olderThanDays is 0' },
  { finished: merged, settings: { removeIdleWorktrees: false }, off: null },
])('saved removal with settings $settings and finished $finished is off: $off', async ({ finished, settings, off }) => {
  save(getConfigPath(), { ...loadConfig(), maintenance: settings });
  save(gcMarkFile(roots[1]), {
    v: GC_MARK_VERSION,
    root: roots[1],
    device: 1,
    markedAt: savedAt,
    lastActivityAt: null,
    candidates: [],
    worktree: {
      markedAt: savedAt,
      source: repository,
      head: null,
      keys: [],
      clean: true,
      pushed: true,
      finished,
      emptyBranch: false,
      activity: null,
      lastUsedAt: null,
      keep: undefined,
    },
  });
  const payload = await worktreeListPayload([repository]);
  expect(payload.repositories[0]?.worktrees[0]).toMatchObject({
    willRemove: !off,
    reason: off ? 'removal-off' : null,
  });
  expect(payload.repositories[0]?.worktrees[0]?.detail?.endsWith(`but maintenance.${off}`)).toBe(Boolean(off));
  expect(payload.total.removeBytes).toBe(off ? 0 : 2 * GIB);
  expect(payload.total.keptBytes).toBe(off ? 2 * GIB : 0);
  expect((await linkedWorktreeFindings(repository))[0]?.detail.includes('removal-off')).toBe(Boolean(off));
});

test('live listing keeps a merged registered worktree when removal is off', async () => {
  save(getConfigPath(), {
    ...loadConfig(),
    maintenance: { removeFinishedWorktrees: false },
    gc: { worktreeGraceMinutes: 0 },
  });
  upsertProject(roots[1], { metroPort: null });
  getExecutor().runFile('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], {
    cwd: repository,
    timeoutMs: 5000,
  });
  getExecutor().runFile('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
    cwd: repository,
    timeoutMs: 5000,
  });
  const payload = JSON.parse((await run({ json: true }))[0] ?? '');
  expect(payload.repositories[0].worktrees).toContainEqual(
    expect.objectContaining({
      path: roots[1],
      willRemove: false,
      reason: 'removal-off',
      detail: expect.stringContaining('maintenance.removeFinishedWorktrees is off'),
    }),
  );
});

test('listing outside a repository prints one JSON refusal', async () => {
  repository = join(home, 'empty');
  mkdirSync(repository);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const output = await run({ json: true });
  expect(output).toHaveLength(1);
  expect(JSON.parse(output.join('\n'))).toEqual({
    code: 'STIM_BAD_ARG',
    message: 'No git repository was found from this directory.',
    remedy: 'Run stim worktree list inside a git repository, or pass --all.',
  });
  expect(process.exitCode).toBe(1);
});

test('listing a repository when git cannot run prints one JSON refusal', async () => {
  const emptyPath = join(home, 'empty-path');
  mkdirSync(emptyPath);
  vi.stubEnv('PATH', emptyPath);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const output = await run({ json: true });
  expect(output).toHaveLength(1);
  expect(JSON.parse(output.join('\n'))).toEqual({
    code: 'STIM_BAD_ARG',
    message: `git could not list the worktrees of the repository at ${repository}.`,
    remedy: 'Run git worktree list here to see why, fix it, then run stim worktree list again.',
  });
  expect(process.exitCode).toBe(1);
});

test('listing walks nothing and measures missing sizes after it returns', async () => {
  const cache = dirname(diskUsageCacheFile(roots[0]));
  const saved = readdirSync(cache).length;
  rmSync(diskUsageCacheFile(roots[2]));
  rmSync(diskUsageCacheFile(rest(roots[2])));
  const plain = await run({});
  expect(readdirSync(cache)).toHaveLength(saved - 2);
  expect(vi.mocked(startWorktreeSizes)).toHaveBeenCalledWith([repository], expect.anything());
  expect(plain.find((line) => line.startsWith(`.worktrees${sep}unknown`))).toContain(' | measuring | ');

  await measureWorktreeSizes([repository]);
  vi.mocked(startWorktreeSizes).mockClear();
  const payload = JSON.parse((await run({ json: true }))[0] ?? '');
  expect(vi.mocked(startWorktreeSizes)).not.toHaveBeenCalled();
  expect(payload.total.unmeasured).toBe(0);
  for (const entry of payload.repositories[0].worktrees) expect(entry.measuring).toBeUndefined();
});
