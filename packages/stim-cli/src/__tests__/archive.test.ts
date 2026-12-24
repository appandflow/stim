import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAgentActionReader,
  readArchives,
  archiveDir,
  pullRequestCacheFile,
  type ArchivedWorkspace,
} from '@stim-cli/core/state';
import { runGcItem } from '../stimd/gc-item.ts';
import { archiveWorkspace, enforceArchiveRetention, sweepArchiveStaging } from '../archive.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import { loadConfig, saveConfig, upsertProject } from '../workspace/config.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { goneClaimOwner, liveClaimOwner, plantClaim } from './_factories.ts';
import { testContext } from './_context.ts';
import * as git from '../workspace/git.ts';

const archiveIo = vi.hoisted(
  (): {
    afterRename?: (from: unknown, to: unknown) => void;
    afterRemove?: (path: unknown) => void;
    afterWrite?: (path: unknown) => Promise<void>;
  } => ({}),
);
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      const result = fs.renameSync(...args);
      archiveIo.afterRename?.(...args);
      return result;
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      const result = await fs.rename(...args);
      archiveIo.afterRename?.(...args);
      return result;
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      const result = await fs.rm(...args);
      archiveIo.afterRemove?.(args[0]);
      return result;
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await fs.writeFile(...args);
      await archiveIo.afterWrite?.(args[0]);
      return result;
    },
  };
});

const archiveClaimFault = vi.hoisted(() => ({ unavailable: false }));
vi.mock('@stim-cli/core/ownership-claim', async (importOriginal) => {
  const claims = await importOriginal<typeof import('@stim-cli/core/ownership-claim')>();
  return {
    ...claims,
    tryAcquireClaim: (options: Parameters<typeof claims.tryAcquireClaim>[0]) => {
      if (archiveClaimFault.unavailable && options.root.includes('.incoming-'))
        throw new claims.ClaimUnavailableError('identity unavailable');
      return claims.tryAcquireClaim(options);
    },
  };
});

let home: string;
let root: string;
const DAY = 86_400_000;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-archive-')));
  root = join(home, 'project');
  mkdirSync(root);
  process.env.STIM_HOME = home;
  process.env.STIM_ARCHIVE_ENABLED = 'true';
  setExecutor({ runFileQuiet: () => null, runFile: () => '' });
});
afterEach(() => {
  archiveIo.afterRename = undefined;
  archiveIo.afterRemove = undefined;
  archiveIo.afterWrite = undefined;
  archiveClaimFault.unavailable = false;
  vi.restoreAllMocks();
  resetExecutor();
  rmSync(home, { recursive: true, force: true });
  for (const key of Object.keys(process.env))
    if (key === 'STIM_HOME' || key.startsWith('STIM_ARCHIVE_') || key === 'STIM_RECORDING') delete process.env[key];
});

function live() {
  upsertProject(root, {});
  const dir = ensureWorkspaceStorage(root);
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      lastUsedAt: '2026-01-01T00:00:00Z',
      collectors: {},
      warm: {},
      launches: { ios: { pid: 4, bundleId: 'app' } },
    }),
  );
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'metro.ndjson'), 'saved logs');
  return dir;
}

function fixture(
  id: string,
  at: number,
  kinds: Partial<Record<'logs' | 'recordings' | 'agentActions', number>> = {},
): ArchivedWorkspace {
  const dir = archiveDir(id);
  mkdirSync(dir, { recursive: true });
  const bytes = { logs: 0, recordings: 0, agentActions: 0, record: 100, total: 100, ...kinds };
  for (const [kind, path] of [
    ['logs', 'logs/a.ndjson'],
    ['recordings', 'recordings/ios-default/1-2.seg'],
    ['agentActions', 'agent-device/sessions/a/requests/1.json'],
  ] as const) {
    if (!bytes[kind]) continue;
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), Buffer.alloc(bytes[kind]));
    bytes.total += bytes[kind];
  }
  writeFileSync(join(dir, 'state.json'), '{}');
  const archive: ArchivedWorkspace = {
    id,
    projectRoot: root,
    project: 'project',
    workspace: 'project',
    removedAt: new Date(at).toISOString(),
    removedBy: 'gc',
    lastUsedAt: null,
    worktree: { repository: null, branch: null, head: null, subject: null, merged: null, pullRequest: null },
    builds: { count: 0, last: null, lastErrorCount: 0 },
    agents: [],
    bytes,
    expires: { logs: null, recordings: null, agentActions: null, record: null },
    version: 1,
  };
  writeFileSync(join(dir, 'archive.json'), JSON.stringify(archive));
  return archive;
}

test('a cancelled archive request leaves live history untouched', async () => {
  const dir = live();
  const controller = new AbortController();
  const cancelled = new Error('cancel archive admission');
  controller.abort(cancelled);
  await expect(
    Promise.resolve().then(() => archiveWorkspace(root, 'gc', undefined, testContext({ signal: controller.signal }))),
  ).rejects.toBe(cancelled);
  expect(readFileSync(join(dir, 'logs', 'metro.ndjson'), 'utf8')).toBe('saved logs');
  expect(readArchives()).toEqual([]);
});

test('archive preserves unverified Git cleanup over cancellation', async () => {
  const dir = live();
  const controller = new AbortController();
  const failure = Object.assign(new Error('unverified cleanup'), {
    code: 'STIM_CLAIM_UNAVAILABLE',
    reportCleanup: true,
  });
  const probe = vi.spyOn(git, 'gitAsync').mockImplementation(async () => {
    controller.abort();
    throw failure;
  });
  try {
    await expect(
      archiveWorkspace(root, 'maintenance', undefined, testContext({ signal: controller.signal })),
    ).rejects.toBe(failure);
    expect(readFileSync(join(dir, 'logs', 'metro.ndjson'), 'utf8')).toBe('saved logs');
  } finally {
    probe.mockRestore();
  }
});

test('cancellation after history moves publishes it and skips retention', async () => {
  const dir = live();
  fixture('retained', Date.now() - DAY, { logs: 5 });
  process.env.STIM_ARCHIVE_MAX_COUNT = '1';
  const controller = new AbortController();
  const cancelled = new Error('cancel after moving history');
  archiveIo.afterRename = (from) => {
    if (String(from) === join(dir, 'logs')) controller.abort(cancelled);
  };
  await expect(
    Promise.resolve().then(() => archiveWorkspace(root, 'gc', undefined, testContext({ signal: controller.signal }))),
  ).rejects.toBe(cancelled);
  expect(controller.signal.aborted).toBe(true);
  const published = readArchives().find((entry) => entry.id !== 'retained');
  if (!published) throw new Error('The moved history was not published.');
  expect(readFileSync(join(archiveDir(published.id), 'logs', 'metro.ndjson'), 'utf8')).toBe('saved logs');
  expect(existsSync(archiveDir('retained'))).toBe(true);
  expect(readdirSync(join(home, 'archive')).filter((name) => name.startsWith('.incoming-'))).toEqual([]);
});

test('archive item cancellation keeps the completed deletion and releases its object locks', async () => {
  fixture('first', Date.now(), { logs: 5 });
  fixture('later', Date.now() - DAY, { logs: 5 });
  const controller = new AbortController();
  const moved: string[] = [];
  archiveIo.afterRename = (from) => {
    if (String(from) === archiveDir('first') || String(from) === archiveDir('later')) {
      moved.push(String(from));
      controller.abort();
    }
  };
  await expect(
    runGcItem(
      { kind: 'archive', id: 'first' },
      testContext({ projectRoot: root, cwd: root, home, signal: controller.signal }),
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(moved).toHaveLength(1);
  expect(readArchives().map((entry) => entry.id)).toEqual(['later']);
  expect(readFileSync(join(archiveDir('later'), 'logs', 'a.ndjson'))).toEqual(Buffer.alloc(5));
});

test('removal keeps history and closed footage while deleting open footage and outputs', async () => {
  const dir = live();
  writeFileSync(join(dir, 'ended-agents.json'), '{"sessions":[]}');
  writeFileSync(join(dir, 'log-error-index.json'), '{"files":{}}');
  mkdirSync(join(dir, 'recordings', 'ios-default'), { recursive: true });
  writeFileSync(join(dir, 'recordings', 'ios-default', '1-2.seg'), 'closed');
  writeFileSync(join(dir, 'recordings', 'ios-default', '3.part'), 'open');
  mkdirSync(join(dir, 'derived-data'));
  writeFileSync(join(dir, 'derived-data', 'app'), 'discard');
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  await reclaimProject(root, { archive: { removedBy: 'worktree-remove' } });
  const [archive] = readArchives();
  expect(archive?.id).toMatch(/^project--[\da-f]+--\d+$/);
  expect(archive?.removedBy).toBe('worktree-remove');
  const archived = archiveDir(archive!.id);
  expect(JSON.parse(readFileSync(join(archived, 'state.json'), 'utf8'))).toEqual({
    lastUsedAt: '2026-01-01T00:00:00Z',
    launches: { ios: { bundleId: 'app' } },
  });
  for (const name of [
    'ended-agents.json',
    'log-error-index.json',
    'logs/metro.ndjson',
    'recordings/ios-default/1-2.seg',
  ])
    expect(existsSync(join(archived, name))).toBe(true);
  expect(existsSync(join(archived, 'recordings/ios-default/3.part'))).toBe(false);
  expect(existsSync(dir)).toBe(false);
  expect(out).not.toHaveBeenCalled();
  expect(err).not.toHaveBeenCalled();
});

test.each([
  ['agent-device.noindex', { 'agent-device.noindex': ['a'] }, { a: 'agent-device.noindex' }],
  [
    'both names, a session name in both kept apart',
    { 'agent-device.noindex': ['a', 'b'], 'agent-device': ['a', 'c'] },
    { a: 'agent-device.noindex', b: 'agent-device.noindex', c: 'agent-device', 'a-2': 'agent-device' },
  ],
] as const)('removal archives the agent-action sessions under %s', async (_name, live_, archived_) => {
  const dir = live();
  for (const [stateDir, sessions] of Object.entries(live_))
    for (const session of sessions) {
      mkdirSync(join(dir, stateDir, 'sessions', session), { recursive: true });
      writeFileSync(join(dir, stateDir, 'sessions', session, 'events.ndjson'), stateDir);
    }
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await reclaimProject(root, { archive: { removedBy: 'worktree-remove' } });

  const [archive] = readArchives();
  expect(archive).toBeDefined();
  const sessions = join(archiveDir(archive?.id ?? ''), 'agent-device', 'sessions');
  expect(readdirSync(sessions).toSorted()).toEqual(Object.keys(archived_).toSorted());
  for (const [session, from] of Object.entries(archived_))
    expect(readFileSync(join(sessions, session, 'events.ndjson'), 'utf8')).toBe(from);
  expect(existsSync(dir)).toBe(false);
});

test('workspace removal retains both layouts even when the journal id collides with a session name', async () => {
  const dir = live();
  for (const [layout, version] of [
    ['sessions', '0.21.30'],
    ['session-journals', '0.22.5'],
  ] as const) {
    const path = join(dir, 'agent-device.noindex', layout, 'same');
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, 'events.ndjson'),
      readFileSync(join(import.meta.dirname, 'fixtures', `agent-device-${version}`, 'android.ndjson')),
    );
  }
  await reclaimProject(root, { archive: { removedBy: 'worktree-remove' } });
  const sessions = join(archiveDir(readArchives()[0]?.id ?? ''), 'agent-device', 'sessions');
  const records = createAgentActionReader({ sessionsDirs: [sessions] })();
  expect(records.map((r) => r.command)).toEqual(['open', 'close', 'open', 'press', 'type']);
});

function cachePullRequest(worktree: string, state: 'merged' | 'open') {
  const file = pullRequestCacheFile(worktree);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      path: worktree,
      branch: 'feat/12-gone',
      head: 'a'.repeat(40),
      checkedAt: '2026-01-01T00:00:00Z',
      pullRequest: {
        number: 12,
        url: 'https://example.test/pull/12',
        title: 'Gone',
        state,
        checkedAt: '2026-01-01T00:00:00Z',
      },
    }),
  );
}

test('a workspace whose worktree folder is gone keeps the branch and pull request the cache saw', async () => {
  const worktree = join(home, 'gone-worktree');
  root = join(worktree, 'apps', 'mobile');
  live();
  cachePullRequest(worktree, 'merged');
  await archiveWorkspace(root, 'gc');
  expect(readArchives()[0]?.worktree).toEqual({
    repository: null,
    branch: 'feat/12-gone',
    head: 'a'.repeat(40),
    subject: null,
    merged: true,
    pullRequest: { number: 12, state: 'merged', title: 'Gone', url: 'https://example.test/pull/12' },
  });
});

test('a deleted root whose repo layer could disable archives fails closed', async () => {
  live();
  saveConfig({ ...loadConfig(), repos: { '/elsewhere/.git': { settings: { archive: { enabled: false } } } } } as never);
  rmSync(root, { recursive: true, force: true });
  await archiveWorkspace(root, 'gc');
  expect(readArchives()).toEqual([]);
});

test.each([
  ['agent-device.noindex', []],
  ['agent-device', []],
  ['agent-device', ['agent-device.noindex']],
  ['agent-device.noindex', ['agent-device']],
] as const)(
  'a sessions link under %s (real sessions under %j) fails the archive, leaves the link target alone and does not block removal',
  async (linked, real) => {
    const dir = live();
    const outside = join(home, 'outside');
    mkdirSync(join(outside, 'theirs'), { recursive: true });
    writeFileSync(join(outside, 'theirs', 'keep'), 'not Stim');
    const sessions = join(dir, linked, 'sessions');
    mkdirSync(join(sessions, '..'), { recursive: true });
    symlinkSync(outside, sessions, process.platform === 'win32' ? 'junction' : 'dir');
    for (const stateDir of real) mkdirSync(join(dir, stateDir, 'sessions', 'ours'), { recursive: true });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await reclaimProject(root, { archive: { removedBy: 'gc' } });
    expect(result.keptEntry).toBe(false);
    expect(readArchives()).toEqual([]);
    expect(readdirSync(join(home, 'archive')).filter((name) => name.startsWith('.incoming-'))).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(outside)).toEqual(['theirs']);
    expect(readFileSync(join(outside, 'theirs', 'keep'), 'utf8')).toBe('not Stim');
    expect(out).not.toHaveBeenCalled();
    expect(err.mock.calls.map(([line]) => line)).toEqual([expect.stringMatching(/^could not archive: /)]);
  },
);

test('with agent-action archiving off, a linked sessions folder is neither read nor archived and the logs still are', async () => {
  process.env.STIM_ARCHIVE_AGENT_ACTIONS_MAX_AGE_DAYS = '0';
  const dir = live();
  const outside = join(home, 'outside');
  mkdirSync(join(outside, 'theirs'), { recursive: true });
  writeFileSync(join(outside, 'theirs', 'keep'), 'not Stim');
  mkdirSync(join(dir, 'agent-device.noindex'));
  symlinkSync(
    outside,
    join(dir, 'agent-device.noindex', 'sessions'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await reclaimProject(root, { archive: { removedBy: 'gc' } });

  const [archive] = readArchives();
  expect(archive).toBeDefined();
  const archived = archiveDir(archive?.id ?? '');
  expect(readFileSync(join(archived, 'logs', 'metro.ndjson'), 'utf8')).toBe('saved logs');
  expect(existsSync(join(archived, 'agent-device'))).toBe(false);
  expect(readFileSync(join(outside, 'theirs', 'keep'), 'utf8')).toBe('not Stim');
});

test.each(['agent-device.noindex', 'agent-device'])(
  'an agent-device state folder %s that is a link fails the archive and leaves its target alone',
  async (linked) => {
    const dir = live();
    const outside = join(home, 'outside');
    mkdirSync(join(outside, 'sessions', 'theirs'), { recursive: true });
    writeFileSync(join(outside, 'sessions', 'theirs', 'keep'), 'not Stim');
    symlinkSync(outside, join(dir, linked), process.platform === 'win32' ? 'junction' : 'dir');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    await reclaimProject(root, { archive: { removedBy: 'gc' } });

    expect(readArchives()).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(outside, 'sessions', 'theirs', 'keep'), 'utf8')).toBe('not Stim');
    expect(err.mock.calls.map(([line]) => line)).toEqual([
      expect.stringMatching(/^could not archive: refusing symlink /),
    ]);
  },
);

test('symlink workspace storage is not moved into an archive', async () => {
  const dir = workspaceDir(root);
  mkdirSync(join(dir, '..'), { recursive: true });
  writeFileSync(join(root, 'state.json'), '{}');
  symlinkSync(root, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await archiveWorkspace(root, 'gc');
  expect(readArchives()).toEqual([]);
  expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  expect(existsSync(join(root, 'state.json'))).toBe(true);
});

test('log caps remove oldest rotation then build logs before other files', async () => {
  fixture('logs', Date.now(), { logs: 50 });
  const dir = join(archiveDir('logs'), 'logs');
  rmSync(join(dir, 'a.ndjson'));
  for (const name of ['device.ndjson.2', 'device.ndjson.1', 'build-ios.ndjson', 'other-old.log', 'other-new.log']) {
    writeFileSync(join(dir, name), Buffer.alloc(10));
    utimesSync(join(dir, name), new Date(0), new Date(name === 'other-new.log' ? 1000 : 0));
  }
  process.env.STIM_ARCHIVE_LOGS_MAX_MB_PER_WORKSPACE = String(40 / 1024 ** 2);
  await enforceArchiveRetention();
  expect(readdirSync(dir)).not.toContain('device.ndjson.2');
  process.env.STIM_ARCHIVE_LOGS_MAX_MB_PER_WORKSPACE = String(20 / 1024 ** 2);
  await enforceArchiveRetention();
  expect(readdirSync(dir).toSorted()).toEqual(['other-new.log', 'other-old.log']);
  process.env.STIM_ARCHIVE_LOGS_MAX_MB_PER_WORKSPACE = String(10 / 1024 ** 2);
  await enforceArchiveRetention();
  expect(readdirSync(dir)).toEqual(['other-new.log']);
});

test('cancelling log trimming saves the byte count of completed removals', async () => {
  fixture('logs', Date.now(), { logs: 8 });
  const dir = join(archiveDir('logs'), 'logs');
  writeFileSync(join(dir, 'a.ndjson'), Buffer.alloc(4));
  writeFileSync(join(dir, 'b.ndjson'), Buffer.alloc(4));
  utimesSync(join(dir, 'a.ndjson'), new Date(0), new Date(0));
  process.env.STIM_ARCHIVE_LOGS_MAX_MB_PER_WORKSPACE = String(4 / 1024 ** 2);
  const controller = new AbortController();
  const cancelled = new Error('cancel log trimming');
  archiveIo.afterRemove = (path) => {
    if (String(path) === join(dir, 'a.ndjson')) controller.abort(cancelled);
  };
  await expect(enforceArchiveRetention(undefined, testContext({ signal: controller.signal }))).rejects.toBe(cancelled);
  expect(readdirSync(dir)).toEqual(['b.ndjson']);
  expect(readArchives()[0]?.bytes.logs).toBe(4);
});

test('staging sweep removes only dead claims and preserves live and unresolved holders', async () => {
  mkdirSync(join(home, 'archive'), { recursive: true });
  for (const id of ['dead', 'live', 'unknown', 'free']) mkdirSync(join(home, 'archive', `.incoming-${id}`));
  plantClaim(join(home, 'archive', '.incoming-dead.claims'), 'exclusive', goneClaimOwner());
  plantClaim(join(home, 'archive', '.incoming-live.claims'), 'exclusive', liveClaimOwner());
  plantClaim(join(home, 'archive', '.incoming-unknown.claims'), 'exclusive', {
    pid: process.pid,
    processToken: 'invalid',
  });
  const entries = await sweepArchiveStaging(true);
  expect(entries.map((entry) => entry.path)).toEqual([
    join(home, 'archive', '.incoming-live'),
    join(home, 'archive', '.incoming-unknown'),
  ]);
  expect(entries.find((entry) => entry.path.endsWith('unknown'))?.removeCommand).toContain('.incoming-unknown.claims');
  expect(existsSync(join(home, 'archive', '.incoming-dead'))).toBe(false);
});

test('zero total caps remove artifacts while preserving workspace history', async () => {
  fixture('record', Date.now(), { logs: 5, recordings: 6, agentActions: 7 });
  process.env.STIM_ARCHIVE_RECORDINGS_MAX_TOTAL_GB = '0';
  await enforceArchiveRetention();
  expect(readArchives()[0]?.bytes).toMatchObject({ logs: 5, recordings: 0, agentActions: 7 });
  process.env.STIM_ARCHIVE_MAX_TOTAL_GB = '0';
  await enforceArchiveRetention();
  expect(readArchives()[0]?.bytes).toMatchObject({ logs: 0, recordings: 0, agentActions: 0 });
  expect(existsSync(join(archiveDir('record'), 'state.json'))).toBe(true);
});
