import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readDiscoveryCensusFile,
  readDiscoveryScanFile,
  readRescuedCopies,
  worktreeArchiveRoot,
} from '@stim-cli/core/state';
import { getExecutor, setExecutor } from '../exec.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import { collectWorktreeSweep, removeWorktrees } from '../commands/gc/worktrees.ts';
import { discoveredRemovalHold } from '../workspace/discovered-removal.ts';
import * as reads from '../workspace/discovered-reads.ts';
import { worktreeInScope } from '../workspace/discovery.ts';
import { runDiscoveryCensusIfDue } from '../workspace/discovery-census.ts';
import { discoveryLines, discoveryReport } from '../workspace/discovery-report.ts';
import { runDiscoveryScanIfDue } from '../workspace/discovery-scan.ts';
import { testContext } from './_context.ts';

vi.mock('../workspace/protected-locations.ts', () => ({
  isProtectedLocation: () => false,
}));

const day = 86_400_000;

describe('worktreeInScope', () => {
  const where = { main: '/dev/repo', folders: ['/dev'], roots: ['/roots'] };

  it('accepts the main checkout folder, a holding folder and a discover root, and refuses the rest and protected places', () => {
    expect(worktreeInScope('/dev/repo/.worktrees/a', where, () => false)).toBe(true);
    expect(worktreeInScope('/dev/other-wt', where, () => false)).toBe(true);
    expect(worktreeInScope('/roots/x/y', where, () => false)).toBe(true);
    expect(worktreeInScope('/other/pin', where, () => false)).toBe(false);
    expect(worktreeInScope('/dev/wt', where, () => true)).toBe(false);
  });
});

describe('a discovered worktree on the removal path', () => {
  let base: string;
  let main: string;
  const old = new Date(Date.now() - 3 * day);

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() },
    });

  const age = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '.git') age(path);
      utimesSync(path, old, old);
    }
    utimesSync(dir, old, old);
  };

  const worktree = (name: string, detached = false, parent = join(base, 'roots')) => {
    const path = join(parent, name);
    mkdirSync(parent, { recursive: true });
    git(main, 'worktree', 'add', '-q', ...(detached ? ['--detach', path] : ['-b', name, path]));
    const gitdir = git(path, 'rev-parse', '--absolute-git-dir').trim();
    age(path);
    for (const file of ['index', 'HEAD', join('logs', 'HEAD')]) utimesSync(join(gitdir, file), old, old);
    return path;
  };

  const sweep = async () => {
    const found = await collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), refresh: false });
    return Object.fromEntries(found.worktrees.map((entry) => [entry.path.split('/').at(-1), entry]));
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-discovered-wt-')));
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { managedFolders: [join(base, 'roots')] } });
    main = join(base, 'roots', 'main');
    mkdirSync(join(main, 'ios', 'App.xcodeproj'), { recursive: true });
    writeFileSync(join(main, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    writeFileSync(
      join(main, '.gitignore'),
      '.env\nlocal.db\nnotes/\nnode_modules/\ndist/\n.docusaurus/\nAGENTS.override.md\n*.prod.env\n',
    );
    writeFileSync(join(main, 'ios', 'App.xcodeproj', 'project.pbxproj'), 'original\n');
    mkdirSync(join(main, 'config', 'dist'), { recursive: true });
    writeFileSync(join(main, 'config', 'dist', 'keep.txt'), 'tracked');
    git(main, 'init', '-q', '-b', 'main');
    git(base, 'init', '-q', '--bare', '-b', 'main', join(base, 'remote.git'));
    git(main, 'remote', 'add', 'origin', join(base, 'remote.git'));
    git(main, 'add', '-A');
    git(main, 'add', '-f', 'config/dist/keep.txt');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'push', '-q', '-u', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('removes a finished worktree with a recent write to a git-ignored file', async () => {
    const busy = worktree('busy');
    writeFileSync(join(busy, 'local.db'), 'written now');
    expect((await sweep()).busy?.skipped).toBeNull();
  });

  it('treats a worktree whose reflog entry is old but whose logs/HEAD mtime is fresh, as after git gc, as idle', async () => {
    vi.spyOn(reads, 'discoveredReads').mockImplementation(() => ({
      processes: async () => ({ commands: [], cwds: [] }),
      sessions: async () => [],
    }));
    const wt = worktree('gc-touched');
    const reflog = join(git(wt, 'rev-parse', '--absolute-git-dir').trim(), 'logs', 'HEAD');
    writeFileSync(reflog, readFileSync(reflog, 'utf8').replace(/> \d+ /g, `> ${Math.floor(old.getTime() / 1000)} `));
    const now = new Date();
    utimesSync(reflog, now, now);
    expect((await sweep())['gc-touched']).toMatchObject({ skipped: null });
  });

  it('removes a worktree whose git-ignored files the main checkout lacks or holds differently', async () => {
    writeFileSync(join(main, 'AGENTS.override.md'), 'main notes');
    const wt = worktree('ignored');
    writeFileSync(join(wt, '.env'), 'SECRET=1');
    writeFileSync(join(wt, 'AGENTS.override.md'), 'local notes');
    writeFileSync(join(wt, 'config', 'dist', 'prod.prod.env'), 'secret');
    age(wt);
    expect((await sweep()).ignored?.skipped).toBeNull();
  });

  it('keeps a worktree with a tracked file hidden from status', async () => {
    const hidden = worktree('hidden');
    git(hidden, 'update-index', '--assume-unchanged', 'package.json');
    writeFileSync(join(hidden, 'package.json'), '{"dependencies":{"expo":"*"},"edited":true}');
    age(hidden);
    utimesSync(join(git(hidden, 'rev-parse', '--absolute-git-dir').trim(), 'index'), old, old);
    expect((await sweep()).hidden?.skipped).toContain('package.json');
  });

  it('does not hold a worktree another tool keeps in a dot-folder of the main checkout', async () => {
    const task = worktree('task', false, join(main, '.claude', 'worktrees'));
    const quiet = { processes: async () => ({ commands: [], cwds: [] }), sessions: async () => [] };
    expect(await discoveredRemovalHold(task, { main, reads: quiet })).toBeNull();
  });

  it('keeps a hand edit to a tracked project.pbxproj as dirty work', async () => {
    const wt = worktree('pbx');
    writeFileSync(join(wt, 'ios', 'App.xcodeproj', 'project.pbxproj'), 'edited by hand\n');
    expect((await sweep()).pbx).toMatchObject({ skipCode: 'dirty' });
  });

  it('archives and removes a dirty worktree only when its HEAD is in a merged pull request', async () => {
    vi.stubEnv('STIM_ARCHIVE_ENABLED', 'true');
    vi.spyOn(reads, 'discoveredReads').mockReturnValue({
      processes: async () => ({ commands: [], cwds: [] }),
      sessions: async () => [],
    });
    const head = (path: string) => git(path, 'rev-parse', 'HEAD').trim();
    const dirty = (name: string, { detached = false, commits = 1 } = {}) => {
      const path = worktree(name, detached);
      for (let i = 0; i < commits; i++) git(path, 'commit', '-q', '--allow-empty', '-m', `${name} ${i}`);
      writeFileSync(join(path, 'notes.txt'), `${name} notes`);
      return path;
    };
    const pull = (number: number, state: string, headRefOid: string) => ({
      number,
      state,
      headRefOid,
      url: `https://github.com/o/r/pull/${number}`,
      mergedAt: '2026-09-01T00:00:00Z',
      closedAt: '2026-09-01T00:00:00Z',
      baseRepository: { nameWithOwner: 'o/r' },
    });
    const renamed = dirty('renamed');
    const detached = dirty('detached', { detached: true });
    const later = dirty('later', { commits: 2 });
    const closed = dirty('closed');
    git(closed, 'push', '-q', 'origin', 'closed');
    const fresh = dirty('fresh', { detached: true, commits: 0 });
    const reopened = dirty('reopened');
    const byCommit = new Map([
      [head(renamed), pull(1, 'MERGED', head(renamed))],
      [head(detached), pull(2, 'MERGED', head(detached))],
      [head(later), pull(3, 'MERGED', git(later, 'rev-parse', 'HEAD~1').trim())],
      [head(fresh), pull(5, 'MERGED', head(fresh))],
      [head(reopened), pull(6, 'MERGED', head(reopened))],
    ]);
    const headNotFetched = 'f'.repeat(40);
    const byName = new Map([
      ['closed', pull(4, 'CLOSED', head(closed))],
      ['reopened', pull(7, 'OPEN', headNotFetched)],
    ]);

    let calls = 0;
    const real = getExecutor();
    setExecutor({
      ...real,
      findExecutable: (name) => (name === 'gh' ? '/usr/bin/gh' : real.findExecutable(name)),
      runFileAsync: async (file, args = [], opts) => {
        if (file !== 'gh') return real.runFileAsync(file, args, opts);
        calls++;
        const answers = args.flatMap((arg: string) => {
          const [, alias, value] = /^([bc]\d+)=(.*)$/.exec(arg) ?? [];
          if (!alias || !value) return [];
          const found = alias.startsWith('b') ? byName.get(value) : byCommit.get(value);
          const list = { nodes: found ? [found] : [] };
          return [[alias, alias.startsWith('b') ? list : { associatedPullRequests: list }]];
        });
        return JSON.stringify({ data: { repository: { nameWithOwner: 'o/r', ...Object.fromEntries(answers) } } });
      },
    });
    vi.setSystemTime(Date.now() + 60_000);
    const plan = () => collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), graceMs: 0 });
    try {
      git(main, 'remote', 'set-head', 'origin', '--delete');
      expect((await plan()).worktrees.filter((entry) => !entry.skipped)).toEqual([]);
      git(main, 'remote', 'set-head', 'origin', 'main');
      calls = 0;
      expect(await removeWorktrees(await plan())).toBe(0);
    } finally {
      setExecutor(real);
    }

    expect(calls).toBe(1);
    expect([renamed, detached].filter((path) => existsSync(path))).toEqual([]);
    expect([later, closed, fresh, reopened].filter((path) => !existsSync(path))).toEqual([]);
    const saved = join(worktreeArchiveRoot(), 'main');
    const archives = readdirSync(saved).filter((name) => !name.endsWith('.claims'));
    expect(archives.map((name) => name.split('-')[0]).toSorted()).toEqual(['detached', 'renamed']);
    const notes = archives.map((name) =>
      execFileSync('tar', ['-xOf', join(saved, name, 'untracked.tar'), 'notes.txt'], { encoding: 'utf8' }),
    );
    expect(notes.toSorted()).toEqual(['detached notes', 'renamed notes']);
  });

  it('keeps a worktree a process runs from or an agent session works in', async () => {
    worktree('held');
    vi.spyOn(reads, 'discoveredReads').mockImplementation(() => ({
      processes: async () => ({
        commands: [{ pid: 1, line: `node ${join(base, 'roots', 'held')}/server.js` }],
        cwds: [],
      }),
      sessions: async () => ['an agent session (claude:x) is working in it'],
    }));
    const held = (await sweep()).held;
    expect(held?.skipped).toContain('agent session');
    expect(held?.skipped).toContain('process 1 runs from it');
  });

  it.each(['directory', 'gitfile'])('keeps an ignored clone with local commits and a .git %s', async (metadata) => {
    const wt = worktree('task', false, join(main, '.claude', 'worktrees'));
    saveConfig({
      version: 2,
      projects: {},
      repos: {},
      maintenance: { managedFolders: [join(base, 'roots'), join(main, '.claude', 'worktrees')] },
    });
    const scratch = join(wt, 'notes');
    const gitDir = metadata === 'gitfile' ? ['--separate-git-dir', join(base, 'scratch.git')] : [];
    git(base, 'clone', '-q', '--no-local', ...gitDir, join(base, 'remote.git'), scratch);
    writeFileSync(join(scratch, 'local.txt'), 'work present only in the clone');
    git(scratch, 'add', 'local.txt');
    git(scratch, 'commit', '-qm', 'local only');
    expect(git(wt, '--no-optional-locks', 'status', '--porcelain')).toBe('');
    expect(git(scratch, 'rev-list', '--count', 'origin/main..HEAD').trim()).toBe('1');
    vi.spyOn(reads, 'discoveredReads').mockImplementation(() => ({
      processes: async () => ({ commands: [], cwds: [] }),
      sessions: async () => [],
    }));
    const planned = await collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), refresh: false });
    expect(planned.worktrees.find((entry) => entry.path === wt)).toMatchObject({ discovered: true, skipped: null });
    await removeWorktrees({ ...planned, worktrees: planned.worktrees.filter((entry) => entry.path === wt) });
    expect(git(scratch, 'log', '-1', '--format=%s').trim()).toBe('local only');
  });

  it('keeps a worktree when a build starts during lock-time agent discovery', async () => {
    const wt = worktree('task');
    const quiet = { processes: async () => ({ commands: [], cwds: [] }), sessions: async () => [] };
    const read = vi.spyOn(reads, 'discoveredReads').mockReturnValue(quiet);
    const planned = await collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), refresh: false });
    expect(planned.worktrees.find((entry) => entry.path === wt)).toMatchObject({ discovered: true, skipped: null });

    let building = false;
    read.mockReturnValue({
      processes: async () => ({
        commands: building ? [{ pid: 1, line: `node ${join(wt, 'notes', 'build.cjs')}` }] : [],
        cwds: [],
      }),
      sessions: async () => {
        await Promise.resolve();
        building = true;
        return [];
      },
    });

    const failures = await removeWorktrees({
      ...planned,
      worktrees: planned.worktrees.filter((entry) => entry.path === wt),
    });
    expect(failures).toBe(0);
    expect(building).toBe(true);
    expect(existsSync(wt)).toBe(true);
  });

  it('leaves a clean detached worktree outside the folders it manages alone', async () => {
    upsertProject(main, { metroPort: null });
    const pin = worktree('pin', true, join(base, 'elsewhere'));
    expect(pin).toBeTruthy();
    expect((await sweep()).pin).toMatchObject({ skipCode: 'not-registered' });
  });
});

describe('a worktree of a plain Node repository on the removal path', () => {
  let base: string;
  let main: string;
  const old = new Date(Date.now() - 3 * day);

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() },
    });

  const age = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '.git') age(path);
      utimesSync(path, old, old);
    }
    utimesSync(dir, old, old);
  };

  const worktree = (name: string) => {
    const path = join(base, 'roots', name);
    git(main, 'worktree', 'add', '-q', '-b', name, path);
    mkdirSync(join(path, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(path, 'node_modules', 'dep', 'index.js'), 'x');
    const gitdir = git(path, 'rev-parse', '--absolute-git-dir').trim();
    age(path);
    for (const file of ['index', 'HEAD', join('logs', 'HEAD')]) utimesSync(join(gitdir, file), old, old);
    return path;
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-node-wt-')));
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { managedFolders: [join(base, 'roots')] } });
    main = join(base, 'roots', 'cli');
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, 'package.json'), JSON.stringify({ name: 'cli', bin: './cli.js' }));
    writeFileSync(join(main, '.gitignore'), 'node_modules/\n');
    git(main, 'init', '-q', '-b', 'main');
    git(base, 'init', '-q', '--bare', '-b', 'main', join(base, 'remote.git'));
    git(main, 'remote', 'add', 'origin', join(base, 'remote.git'));
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'push', '-q', '-u', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('warns that a scan-reported nested Expo app can go with its managed Node worktree', async () => {
    vi.spyOn(reads, 'discoveredReads').mockImplementation(() => ({
      processes: async () => ({ commands: [], cwds: [] }),
      sessions: async () => [],
    }));
    const demo = 'tools/demo';
    mkdirSync(join(main, demo), { recursive: true });
    writeFileSync(join(main, demo, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    writeFileSync(join(main, '.gitignore'), 'node_modules/\n.env\n');
    git(main, 'add', '-A');
    git(main, 'commit', '-qm', 'add demo');
    git(main, 'push', '-q');
    const holder = worktree('done');
    const app = join(holder, demo);
    writeFileSync(join(app, '.env'), 'FIXTURE_ONLY=1');
    age(holder);
    vi.stubEnv('HOME', base);
    vi.stubEnv('USERPROFILE', base);
    vi.stubEnv('STIM_HOME', '');
    const managedFolders = [join(base, 'roots')];
    saveConfig({ version: 2, projects: {}, repos: {}, maintenance: { autoDiscover: false, managedFolders } });
    const operation = testContext({ env: {} });
    const now = Date.now();
    await runDiscoveryScanIfDue(
      { operation, measured: { measurement: { disk: [{ volume: '/', freeMb: 500_000 }] } } },
      { home: base, now, attempted: { at: 0 } },
    );
    await runDiscoveryCensusIfDue({ operation }, { now, attempted: { at: 0 } });
    const report = discoveryReport({
      scan: readDiscoveryScanFile(),
      census: readDiscoveryCensusFile(),
      setting: { value: managedFolders, error: null },
      autoDiscover: false,
      home: base,
      canonical: null,
    });
    expect(report.groups.find(({ members }) => members.some(({ path }) => path === app))?.kind).toBe('scan');
    expect(discoveryLines(report, base).join('\n')).toContain(
      'Cleanup can still remove them with an enclosing managed worktree.',
    );

    const planned = await collectWorktreeSweep({ idle: false, olderThan: null, now, refresh: false, operation });
    expect(planned.worktrees.find(({ path }) => path === holder)).toMatchObject({ discovered: true, skipped: null });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await removeWorktrees(planned, { now, operation });
    expect(existsSync(join(app, '.env'))).toBe(false);
  });

  it('removes a finished one with its node_modules, and one with an unfinished pnpm patch after copying it aside, and keeps a dirty one', async () => {
    const done = worktree('done');
    git(join(done, 'node_modules', 'dep'), 'init', '-q');
    const dirty = worktree('dirty');
    writeFileSync(join(dirty, 'notes.txt'), 'untracked');
    const patched = worktree('patched');
    mkdirSync(join(patched, 'node_modules', '.pnpm_patches', 'dep@1.0.0'), { recursive: true });
    writeFileSync(join(patched, 'node_modules', '.pnpm_patches', 'dep@1.0.0', 'index.js'), 'edited');
    age(patched);
    const planned = await collectWorktreeSweep({ idle: false, olderThan: null, now: Date.now(), refresh: false });
    const of = (path: string) => planned.worktrees.find((entry) => entry.path === path);
    expect(of(done)).toMatchObject({ discovered: true, skipped: null });
    expect(of(dirty)).toMatchObject({ skipCode: 'dirty' });
    expect(of(patched)).toMatchObject({ discovered: true, skipped: null });
    expect(of(main)).toBeUndefined();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await removeWorktrees(planned, { now: Date.now() });
    expect(existsSync(done)).toBe(false);
    expect(existsSync(join(dirty, 'notes.txt'))).toBe(true);
    expect(existsSync(patched)).toBe(false);
    const [copy] = readRescuedCopies();
    expect(readFileSync(join(copy?.dir ?? '', 'node_modules', '.pnpm_patches', 'dep@1.0.0', 'index.js'), 'utf8')).toBe(
      'edited',
    );
  });
});
